import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import dotenv from 'dotenv';
import { compareAnswers, matchesAnswerFormat } from './answerUtils.js';
import { insertImageUpload } from './storageLimits.js';

const [manifestFile, reviewer] = process.argv.slice(2);
assert(manifestFile && reviewer, 'Usage: node import-reviewed-catalog.js <manifest.json> <local admin username>');
dotenv.config();

const target = new URL(process.env.DATABASE_URL);
assert(process.env.NODE_ENV === 'development' && process.env.DEMO_MODE !== 'true'
  && ['postgres:', 'postgresql:'].includes(target.protocol)
  && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname),
'This import requires the local development database.');

const { rightsReference, problems: manifestProblems } = JSON.parse(await readFile(manifestFile, 'utf8'));
assert(typeof rightsReference === 'string' && rightsReference.trim() && rightsReference.length <= 500,
  'The reviewed catalog needs a written permission reference.');
assert(Array.isArray(manifestProblems), 'The manifest must contain reviewed problems.');
const problems = manifestProblems.filter(problem => problem.round !== 'Countdown');
assert(problems.length, 'The manifest must contain reviewed Sprint, Target, or Team problems.');
const assets = dirname(resolve(manifestFile));
const sources = new Set();
const counts = { Sprint: 30, Target: 8, Team: 10 };
const formats = new Set(['equivalent', 'exact_value', 'integer', 'reduced_fraction', 'mixed_number', 'fixed_decimal', 'scientific', 'exact_text', 'one_of']);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

for (const problem of problems) {
  const { year, level, round, number, question, answer, format, decimals, unit, image, imageAlt, sha256, textCorrection } = problem;
  assert([2024, 2025].includes(year) && ['Chapter', 'State', 'Nationals'].includes(level)
    && Object.hasOwn(counts, round) && Number.isInteger(number) && number >= 1 && number <= counts[round],
  'The manifest has invalid competition metadata.');
  const source = `${year} MATHCOUNTS ${level === 'Nationals' ? 'National' : level} Competition, ${round} Round, Problem ${number}`;
  assert(!sources.has(source), `Duplicate entry for ${source}`);
  assert(typeof question === 'string' && question.trim() && typeof answer === 'string' && answer.trim()
    && formats.has(format) && matchesAnswerFormat(answer, format, decimals)
    && (format === 'one_of' ? answer.split(' or ').length > 1 : compareAnswers(answer, answer, undefined, format, decimals)),
  `Invalid statement or answer for ${source}`);
  assert(format === 'fixed_decimal' ? Number.isInteger(decimals) && decimals >= 0 && decimals <= 12 : decimals == null,
    `Invalid decimal precision for ${source}`);
  assert(unit == null || (typeof unit === 'string' && unit.trim() && unit.length <= 50), `Invalid answer unit for ${source}`);
  assert(/^[a-z0-9-]+\.png$/.test(image) && typeof imageAlt === 'string' && imageAlt.trim() && imageAlt.length <= 1000,
    `Missing reviewed image description for ${source}`);
  if (textCorrection != null) {
    assert(typeof textCorrection.previousQuestion === 'string' && textCorrection.previousQuestion.trim()
      && typeof textCorrection.previousImageAlt === 'string' && textCorrection.previousImageAlt.trim(),
    `Provide the previously reviewed text and description for ${source}.`);
  }
  const data = await readFile(join(assets, 'images', image));
  assert(data.length <= 5 * 1024 * 1024 && data.subarray(0, 8).equals(pngSignature)
    && createHash('sha256').update(data).digest('hex') === sha256, `Invalid image for ${source}`);
  Object.assign(problem, { source, data: data.toString('base64') });
  sources.add(source);
}

const { default: pool } = await import('./db.js');
let client;
try {
  client = await pool.connect();
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(202425)');
  const admin = await client.query(
    "SELECT id FROM users WHERE username = $1 AND role = 'admin' AND is_active = true FOR SHARE", [reviewer]
  );
  assert.equal(admin.rowCount, 1, 'An active local administrator must be identified in the rights record.');
  let inserted = 0;
  let corrected = 0;
  for (const problem of problems) {
    const { year, level, round, number, question, answer, format, decimals, unit, image, imageAlt, source, data, textCorrection } = problem;
    const existing = await client.query(
      `SELECT p.id, p.image_url, p.source, p.question, p.answer, p.answer_format, p.answer_decimals, p.answer_unit, p.image_alt, p.image_is_statement,
              p.rights_reference, u.data
       FROM problems p LEFT JOIN uploads u ON p.image_url = '/uploads/db/' || u.id::text
       WHERE p.created_by IS NULL AND (p.source = $1 OR (p.year = $2 AND p.level = $3 AND p.round = $4 AND p.problem_number = $5))
       FOR UPDATE OF p`,
      [source, year, level, round, number]
    );
    if (existing.rowCount) {
      assert.equal(existing.rowCount, 1, `Multiple local records match ${source}`);
      const [current] = existing.rows;
      const matchesPrevious = textCorrection && current.question === textCorrection.previousQuestion
        && current.image_alt === textCorrection.previousImageAlt
        && (current.question !== question || current.image_alt !== imageAlt);
      const expected = { source, question: matchesPrevious ? textCorrection.previousQuestion : question,
        answer, answer_format: format, answer_decimals: decimals ?? null, answer_unit: unit ?? null,
        image_alt: matchesPrevious ? textCorrection.previousImageAlt : imageAlt,
        image_is_statement: true, rights_reference: rightsReference, data };
      for (const field of Object.keys(expected)) {
        assert(current[field] === expected[field], `Existing local content for ${source} differs in ${field}`);
      }
      if (matchesPrevious) {
        await client.query(
          `UPDATE problems SET question = $2, image_alt = $3, rights_reviewed_by = $4, rights_reviewed_at = clock_timestamp()
           WHERE id = $1`,
          [current.id, question, imageAlt, admin.rows[0].id]
        );
        // Correct the text version only where the saved image and statement are exactly the same.
        await client.query(
          `UPDATE test_problem_snapshots SET question = $2, image_alt = $3
           WHERE problem_id = $1 AND question = $4 AND image_alt = $5 AND image_url = $6
             AND source = $7 AND answer = $8 AND image_is_statement`,
          [current.id, question, imageAlt, current.question, current.image_alt, current.image_url, source, answer]
        );
        corrected++;
      }
      continue;
    }
    const upload = await insertImageUpload(client, { data, filename: image, contentType: 'image/png', createdBy: null });
    await client.query(
      `INSERT INTO problems
       (question, answer, source, image_url, image_alt, image_is_statement, year, level, round, problem_number,
        answer_format, answer_decimals, answer_unit, rights_basis, rights_reference, rights_reviewed_by, rights_reviewed_at)
       VALUES ($1, $2, $3, $4, $5, true, $6, $7, $8, $9, $10, $11, $12, 'written_permission', $13, $14, clock_timestamp())`,
      [question, answer, source, `/uploads/db/${upload.rows[0].id}`, imageAlt, year, level, round, number,
        format, decimals, unit, rightsReference, admin.rows[0].id]
    );
    inserted++;
  }
  await client.query('COMMIT');
  console.log(`Imported ${inserted} problems, corrected ${corrected} text versions. ${problems.length - inserted - corrected} matching problems already exist.`);
} catch (error) {
  await client?.query('ROLLBACK');
  throw error;
} finally {
  client?.release();
  await pool.end();
}
