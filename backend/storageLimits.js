export const TEACHER_UPLOAD_QUOTA_BYTES = 50 * 1024 * 1024;
export const GLOBAL_UPLOAD_QUOTA_BYTES = 200 * 1024 * 1024;
const ORPHAN_UPLOAD_GRACE = "24 hours";
const UPLOAD_QUOTA_LOCK_NAMESPACE = 734221;
const imageIsReferenced = `(
  EXISTS (SELECT 1 FROM problems p WHERE p.image_url = '/uploads/db/' || u.id::text)
  OR EXISTS (SELECT 1 FROM test_problem_snapshots s WHERE s.image_url = '/uploads/db/' || u.id::text)
)`;

// Commit stale-row collection independently so a later quota rejection cannot
// roll the cleanup back with the upload/import transaction.
export async function cleanupStaleUnreferencedUploads(pool) {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [UPLOAD_QUOTA_LOCK_NAMESPACE, 0]);
    await client.query(
      `DELETE FROM uploads u
       WHERE u.created_at < NOW() - INTERVAL '${ORPHAN_UPLOAD_GRACE}'
         AND NOT ${imageIsReferenced}`
    );
    await client.query('COMMIT');
  } catch (cause) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    const error = new Error('Image storage cleanup is temporarily unavailable');
    error.status = 503;
    error.cause = cause;
    throw error;
  } finally {
    client?.release();
  }
}

function imageUploadIdFromUrl(url) {
  const match = typeof url === 'string' && url.match(/^\/uploads\/db\/(\d+)$/);
  return match ? Number(match[1]) : null;
}

export async function canAttachImageUpload(client, url) {
  const id = imageUploadIdFromUrl(url);
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) return false;
  await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [UPLOAD_QUOTA_LOCK_NAMESPACE, 0]);
  const result = await client.query('SELECT 1 FROM uploads WHERE id = $1', [id]);
  return result.rowCount > 0;
}

// Delete only uploads no saved problem or test references. Call inside a transaction;
// quota inserts take the same per-teacher advisory lock.
export async function deleteUnreferencedImageUploads(client, imageUrls, createdBy = null) {
  const ids = [...new Set((imageUrls || []).map(imageUploadIdFromUrl).filter(Number.isSafeInteger))];
  if (!ids.length) return 0;
  await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [UPLOAD_QUOTA_LOCK_NAMESPACE, 0]);
  if (createdBy != null) {
    await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [UPLOAD_QUOTA_LOCK_NAMESPACE, createdBy]);
  }
  const result = await client.query(
    `DELETE FROM uploads u
     WHERE u.id = ANY($1::integer[])
       AND ($2::integer IS NULL OR u.created_by = $2)
       AND NOT ${imageIsReferenced}`,
    [ids, createdBy]
  );
  return result.rowCount;
}

// Hold the shared lock until commit so regular uploads and official solution images share the cap.
export async function enforcePlatformImageStorageLimit(client, incomingBytes = 0) {
  await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [UPLOAD_QUOTA_LOCK_NAMESPACE, 0]);
  const { rows: [stored] } = await client.query(
    `SELECT COALESCE((
       SELECT SUM(octet_length(u.data)) FROM uploads u
       WHERE u.created_at >= NOW() - INTERVAL '${ORPHAN_UPLOAD_GRACE}' OR ${imageIsReferenced}
     ), 0) + COALESCE((
       SELECT SUM(octet_length(i.data)) FROM problem_solution_images i
     ), 0) AS bytes`
  );
  if (BigInt(stored.bytes) + BigInt(incomingBytes) > BigInt(GLOBAL_UPLOAD_QUOTA_BYTES)) {
    const error = new Error('Platform image storage limit reached (200 MB)');
    error.status = 413;
    throw error;
  }
}

// Call inside a transaction. The advisory lock serializes concurrent quota
// checks for the same teacher until the upload transaction commits or rolls back.
export async function insertImageUpload(client, { data, filename, contentType, createdBy }) {
  const incomingBytes = Buffer.byteLength(data, 'utf8');
  await enforcePlatformImageStorageLimit(client, incomingBytes);
  if (createdBy != null) {
    await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [UPLOAD_QUOTA_LOCK_NAMESPACE, createdBy]);
  }

  if (createdBy != null) {
    const stored = await client.query(
      `SELECT COALESCE(SUM(octet_length(u.data)), 0)::bigint AS bytes
       FROM uploads u
       WHERE u.created_by = $1
         AND (u.created_at >= NOW() - INTERVAL '${ORPHAN_UPLOAD_GRACE}'
              OR ${imageIsReferenced})`,
      [createdBy]
    );
    const usedBytes = BigInt(stored.rows[0].bytes);
    if (usedBytes + BigInt(incomingBytes) > BigInt(TEACHER_UPLOAD_QUOTA_BYTES)) {
      const error = new Error('Teacher image storage limit reached (50 MB)');
      error.status = 413;
      throw error;
    }
  }

  return client.query(
    'INSERT INTO uploads (data, filename, content_type, created_by) VALUES ($1, $2, $3, $4) RETURNING id',
    [data, filename, contentType, createdBy]
  );
}
