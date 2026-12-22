import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import dotenv from 'dotenv';
import { httpsUrl } from './publicAppLinks.js';
import { enforcePlatformImageStorageLimit } from './storageLimits.js';

const [manifestFile, reviewer] = process.argv.slice(2);
assert(manifestFile && reviewer, 'Usage: node import-reviewed-solutions.js <manifest.json> <local admin username>');
dotenv.config();

const target = new URL(process.env.DATABASE_URL);
assert(process.env.NODE_ENV === 'development' && process.env.DEMO_MODE !== 'true'
  && ['postgres:', 'postgresql:'].includes(target.protocol)
  && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname),
'This import requires the local development database.');

const manifestDirectory = dirname(await realpath(resolve(manifestFile)));
const { rightsReference, solutions } = JSON.parse(await readFile(manifestFile, 'utf8'));
const validText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
assert(validText(rightsReference, 500), 'Provide a written permission or authorship record for the worked solutions.');
assert(Array.isArray(solutions) && solutions.length, 'The manifest must contain reviewed worked solutions.');
const sources = new Set();
const origins = new Set(['project', 'official', 'ai_written']);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
for (const entry of solutions) {
  const { source, question, answer, imageAlt, imageSha256, solution, origin = 'project',
    sourceUrl = null, sourcePages = null, editorialNote = null, assets = [] } = entry;
  assert(validText(source, 500) && !sources.has(source), 'Each solution needs a unique catalog source label.');
  assert(validText(question, 12000) && validText(answer, 300), `Provide the reviewed question and answer for ${source}.`);
  assert(origins.has(origin) && (sourceUrl === null || (validText(sourceUrl, 1000) && httpsUrl(sourceUrl))),
    `Invalid solution origin or source URL for ${source}.`);
  assert(Array.isArray(assets) && assets.length <= 6 && (origin === 'official' || assets.length === 0),
    `Invalid solution images for ${source}.`);
  assert((solution == null || validText(solution, 12000)) && (validText(solution, 12000) || assets.length > 0),
    `Provide reviewed solution text or images for ${source}.`);
  assert(editorialNote === null || (origin === 'official' && validText(editorialNote, 600)),
    `Invalid note on the official solution for ${source}.`);
  if (origin === 'official') {
    const publicSource = sourceUrl && new URL(sourceUrl);
    assert(publicSource && /^(www\.)?mathcounts\.org$/.test(publicSource.hostname)
      && Array.isArray(sourcePages) && sourcePages.length > 0 && sourcePages.length <= 6
      && sourcePages.every((page, index) => Number.isInteger(page) && page >= 1 && page <= 300
        && (index === 0 || page > sourcePages[index - 1])), `Provide the official MATHCOUNTS document and page numbers for ${source}.`);
  } else {
    assert(sourcePages === null, `Source pages are reserved for official worked solutions for ${source}.`);
  }
  assert(
    (imageSha256 == null && imageAlt == null)
      || (typeof imageSha256 === 'string' && /^[a-f0-9]{64}$/.test(imageSha256) && validText(imageAlt, 1000)),
    `Supply both the reviewed image description and SHA-256 for ${source}.`
  );
  const images = [];
  for (const asset of assets) {
    assert(typeof asset.file === 'string' && /^official-assets\/[a-z0-9][a-z0-9_.-]{0,119}\.png$/i.test(asset.file)
      && /^[a-f0-9]{64}$/.test(asset.sha256) && validText(asset.alt, 4000), `Invalid solution image manifest for ${source}.`);
    const path = join(manifestDirectory, asset.file);
    assert.equal(await realpath(path), path, 'Solution images must be files in the private manifest directory.');
    const data = await readFile(path);
    assert(data.length >= 24 && data.length <= 2 * 1024 * 1024
      && data.subarray(0, 8).equals(pngSignature) && data.toString('ascii', 12, 16) === 'IHDR'
      && data.readUInt32BE(16) > 0 && data.readUInt32BE(16) <= 4000
      && data.readUInt32BE(20) > 0 && data.readUInt32BE(20) <= 6000
      && createHash('sha256').update(data).digest('hex') === asset.sha256, `Invalid solution image for ${source}.`);
    images.push({ data, alt: asset.alt.trim() });
  }
  Object.assign(entry, { origin, sourceUrl, sourcePages, assets, images, solution: solution?.trim() ?? null,
    editorialNote: editorialNote?.trim() ?? null });
  sources.add(source);
}

const { default: pool, addReviewedSolution } = await import('./db.js');
let client;
try {
  client = await pool.connect();
  await client.query('BEGIN');
  const { rows: [admin] } = await client.query(
    "SELECT id FROM users WHERE username = $1 AND role = 'admin' AND is_active FOR SHARE", [reviewer]
  );
  assert(admin, 'An active local administrator must be identified in the rights record.');
  let inserted = 0;
  let noted = 0;
  let addedImages = false;
  for (const entry of solutions) {
    const { rows } = await client.query(
      `SELECT id, source, question, answer, image_url, image_alt FROM problems
       WHERE created_by IS NULL AND archived_at IS NULL AND source = $1 FOR SHARE`,
      [entry.source]
    );
    assert.equal(rows.length, 1, `Expected one shared catalog problem for ${entry.source}.`);
    const [problem] = rows;
    assert(problem.question === entry.question && problem.answer === entry.answer
      && problem.image_alt === (entry.imageAlt ?? null), `The catalog version differs for ${entry.source}.`);
    if (problem.image_url) {
      const match = /^\/uploads\/db\/(\d+)$/.exec(problem.image_url);
      assert(match && entry.imageSha256, `A reviewed catalog image is required for ${entry.source}.`);
      const { rows: [image] } = await client.query('SELECT data FROM uploads WHERE id = $1', [match[1]]);
      assert(image && createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex') === entry.imageSha256,
        `The catalog image differs for ${entry.source}.`);
    } else {
      assert(entry.imageSha256 == null, `The catalog has no image for ${entry.source}.`);
    }
    if (await addReviewedSolution(client, problem, { ...entry, rightsReference: rightsReference.trim(), reviewerId: admin.id })) {
      inserted++;
      if (entry.images.length > 0) addedImages = true;
    } else {
      const { rows: [existing] } = await client.query(
        `SELECT worked.solution, worked.origin, worked.rights_reference, worked.source_url, worked.source_pages,
                worked.editorial_note, worked.problem_version,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('sha256', encode(sha256(i.data), 'hex'), 'alt', i.alt)
                                          ORDER BY i.position)
                          FROM problem_solution_images i
                          WHERE i.problem_id = worked.problem_id AND i.problem_version = worked.problem_version), '[]') AS images
         FROM problem_solutions worked
         WHERE worked.problem_id = $1 AND worked.problem_version = problem_solution_version($2, $3, $4, $5, $6)`,
        [problem.id, problem.question, problem.answer, problem.image_url, problem.source, problem.image_alt]
      );
      assert(existing, `An existing reviewed solution differs for ${entry.source}.`);
      const { editorial_note: existingNote, problem_version: version, ...existingContent } = existing;
      assert.deepEqual(existingContent, {
        solution: entry.solution, origin: entry.origin, rights_reference: rightsReference.trim(),
        source_url: entry.sourceUrl, source_pages: entry.sourcePages,
        images: entry.assets.map(asset => ({ sha256: asset.sha256, alt: asset.alt.trim() })),
      }, `An existing reviewed solution differs for ${entry.source}.`);
      if (existingNote === null && entry.editorialNote) {
        const result = await client.query(
          `UPDATE problem_solutions SET editorial_note = $3, reviewed_at = CURRENT_TIMESTAMP, reviewed_by = $4
           WHERE problem_id = $1 AND problem_version = $2 AND editorial_note IS NULL`,
          [problem.id, version, entry.editorialNote, admin.id]
        );
        assert.equal(result.rowCount, 1, `The note for ${entry.source} was changed by another import.`);
        noted++;
      } else {
        assert.equal(existingNote, entry.editorialNote, `An existing source note differs for ${entry.source}.`);
      }
    }
  }
  if (addedImages) await enforcePlatformImageStorageLimit(client);
  await client.query('COMMIT');
  console.log(`Imported ${inserted} worked solutions and added ${noted} source notes. ${solutions.length - inserted - noted} matching solutions already exist.`);
} catch (error) {
  await client?.query('ROLLBACK').catch(() => {});
  throw error;
} finally {
  client?.release();
  await pool.end();
}
