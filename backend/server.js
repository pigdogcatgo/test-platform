import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { isIP } from 'net';
import { createHash, randomBytes, randomUUID } from 'crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import { PDFDocument, PDFName } from 'pdf-lib';
import pool, { initDatabase, seedDatabase, snapshotTestProblems } from './db.js';
import { canAttachImageUpload, cleanupStaleUnreferencedUploads, deleteUnreferencedImageUploads, insertImageUpload } from './storageLimits.js';
import { parseAndValidateAnswer, parseAnswerToNumber, compareAnswers, matchesAnswerFormat } from './answerUtils.js';
import { inferCatalogMetadata } from './catalogMetadata.js';
import { publicAppLinks } from './publicAppLinks.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;
const DEMO_MODE = process.env.DEMO_MODE === 'true';
const TEST_SUBMIT_GRACE = "INTERVAL '30 seconds'";
const frontendDistDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../frontend/dist');
const requireFrontendDependency = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../frontend/package.json'));
let katex = null;
try {
  katex = requireFrontendDependency('katex');
} catch {
  // The app can still show plain problem text if frontend dependencies are not installed.
}
if (process.env.TRUST_PROXY != null && process.env.TRUST_PROXY.trim() !== '') {
  const proxyHops = Number(process.env.TRUST_PROXY);
  if (!Number.isSafeInteger(proxyHops) || proxyHops < 0 || proxyHops > 10) {
    throw new Error('TRUST_PROXY must be an integer hop count from 0 to 10');
  }
  app.set('trust proxy', proxyHops);
}

function fixedWindowRateLimit({ limit, windowMs, keyForRequest }) {
  const buckets = new Map();
  const maxBuckets = 10000;
  return (req, res, next) => {
    const now = Date.now();
    for (const [key, bucket] of buckets) {
      if (now - bucket.startedAt >= windowMs) buckets.delete(key);
    }
    const key = keyForRequest(req);
    let bucket = buckets.get(key);
    if (!bucket) {
      if (buckets.size >= maxBuckets) {
        res.setHeader('Retry-After', String(Math.ceil(windowMs / 1000)));
        return res.status(429).json({ error: 'Rate limit temporarily unavailable; retry later' });
      }
      bucket = { startedAt: now, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count++;
    if (bucket.count > limit) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.startedAt + windowMs - now) / 1000))));
      return res.status(429).json({ error: 'Too many requests; try again later' });
    }
    next();
  };
}

const clientIpHeader = process.env.CLIENT_IP_HEADER?.trim().toLowerCase();
const ipForRequest = (req) => {
  if (clientIpHeader === 'cf-connecting-ip') {
    const forwardedIp = req.get('cf-connecting-ip')?.trim();
    if (forwardedIp && isIP(forwardedIp)) return forwardedIp;
    return 'invalid-cloudflare-connecting-ip';
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
};
const loginFailureWindowMs = 15 * 60 * 1000;
const loginFailuresByNetwork = new Map();
const loginFailuresByAccount = new Map();
const loginChecksByAccount = new Map();
const loginChecksByNetwork = new Map();
const dummyPasswordHash = '$2b$10$R6e3nDJZLiABP0sIaKmbB.KPh6ufxrf25ScocSH1XGfg2myvGEhHa';

function recentLoginFailures(buckets, key, now) {
  const bucket = buckets.get(key);
  if (bucket && now < bucket.expiresAt) return bucket;
  buckets.delete(key);
  return null;
}

function recordLoginFailure(buckets, key, now) {
  const bucket = recentLoginFailures(buckets, key, now);
  if (bucket) {
    bucket.count++;
    return;
  }
  if (buckets.size >= 10000) {
    for (const [entry, failure] of buckets) {
      if (failure.expiresAt <= now) buckets.delete(entry);
    }
    if (buckets.size >= 10000) buckets.delete(buckets.keys().next().value);
  }
  buckets.set(key, { count: 1, expiresAt: now + loginFailureWindowMs });
}

function finishLoginCheck(counts, key) {
  const remaining = counts.get(key) - 1;
  if (remaining > 0) counts.set(key, remaining);
  else counts.delete(key);
}
const PDF_IMPORT_GLOBAL_LIMIT = 12;
const PDF_IMPORT_GLOBAL_WINDOW_MS = 60 * 60 * 1000;
async function pdfImportGlobalLimiter(req, res, next) {
  try {
    const result = await pool.query(
      `WITH observed AS (SELECT clock_timestamp() AS at)
       INSERT INTO api_rate_limit_buckets AS bucket (bucket_key, window_started_at, request_count)
       SELECT 'pdf-import-global', observed.at, 1 FROM observed
       ON CONFLICT (bucket_key) DO UPDATE SET
         window_started_at = CASE
           WHEN bucket.window_started_at <= EXCLUDED.window_started_at - INTERVAL '1 hour'
           THEN EXCLUDED.window_started_at ELSE bucket.window_started_at END,
         request_count = CASE
           WHEN bucket.window_started_at <= EXCLUDED.window_started_at - INTERVAL '1 hour'
           THEN 1 ELSE LEAST(bucket.request_count + 1, $1 + 1) END
       RETURNING request_count, window_started_at`,
      [PDF_IMPORT_GLOBAL_LIMIT]
    );
    if (result.rowCount !== 1) throw new Error('Global PDF request counter did not return its shared bucket');
    const bucket = result.rows[0];
    if (Number(bucket.request_count) > PDF_IMPORT_GLOBAL_LIMIT) {
      const retryMs = new Date(bucket.window_started_at).getTime() + PDF_IMPORT_GLOBAL_WINDOW_MS - Date.now();
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryMs / 1000))));
      return res.status(429).json({ error: 'Global PDF import limit reached; try again later' });
    }
    next();
  } catch (error) {
    console.error('Global PDF request counter failed:', error);
    return res.status(503).json({ error: 'PDF import is temporarily unavailable' });
  }
}
const pdfImportLimiter = fixedWindowRateLimit({
  limit: 3,
  windowMs: 60 * 60 * 1000,
  keyForRequest: (req) => `user:${req.user.id}`,
});

let activePdfRequests = 0;
const MAX_CONCURRENT_PDF_REQUESTS = 2;
function pdfImportConcurrencyLimit(req, res, next) {
  if (activePdfRequests >= MAX_CONCURRENT_PDF_REQUESTS) {
    res.setHeader('Retry-After', '30');
    return res.status(429).json({ error: 'PDF import is busy; try again shortly' });
  }
  activePdfRequests++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activePdfRequests = Math.max(0, activePdfRequests - 1);
  };
  res.once('finish', release);
  res.once('close', release);
  next();
}

function validateJwtSecret() {
  const secret = process.env.JWT_SECRET;
  const normalizedSecret = secret?.trim().toLowerCase() || '';
  const isPlaceholder = ['secret', 'changeme', 'change-me', 'your-secret', 'your_jwt_secret', 'dev-secret', 'replace-with', 'placeholder', 'example']
    .some((marker) => normalizedSecret === marker || normalizedSecret.includes(marker));
  if (!secret || secret.length < 32 || isPlaceholder) {
    throw new Error('JWT_SECRET must be a non-placeholder secret of at least 32 characters. Generate one with: openssl rand -base64 48');
  }
}

// Uploads directory: use UPLOADS_DIR for persistent storage (e.g. Render disk at /var/data/uploads)
const uploadsDir = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.join(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Multer: memory storage so we can save to DB (free persistence on Render)
const memoryStorage = multer.memoryStorage();
const upload = multer({
  storage: memoryStorage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const allowed = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
    if (allowed.has(file.mimetype)) cb(null, true);
    else cb(new Error('Only images (JPEG, PNG, GIF, WebP) are allowed'));
  }
});

const uploadPdf = multer({
  storage: memoryStorage,
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB for PDFs
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('Only PDF files are allowed'));
  }
});

// Middleware
const defaultDevOrigins = ['http://localhost:5173', 'http://127.0.0.1:5173'];
const configuredOrigins = (process.env.CORS_ORIGINS || (process.env.NODE_ENV === 'production' ? '' : defaultDevOrigins.join(',')))
  .split(',').map((origin) => origin.trim()).filter(Boolean);
app.use(cors({
  origin(origin, callback) {
    if (!origin || configuredOrigins.includes(origin)) return callback(null, true);
    return callback(null, false);
  }
}));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});
app.use(['/api/auth', '/api/login', '/api/signup'], (_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});
app.use(express.json());

function demoFeatureDisabled(_req, res, next) {
  if (DEMO_MODE) return res.status(403).json({ error: 'This feature is disabled on the fictional demo preview.' });
  next();
}

// The demo preview is intentionally a read-only catalog plus test-taking
// sandbox. Disable all ingestion and catalog/roster mutations server-side.
app.use(['/api/import-pdf', '/api/upload', '/api/uploads'], demoFeatureDisabled);
// PDF imports and shared-PDF tests are retired. Keep legacy storage and
// handlers below for existing database compatibility, but refuse new requests
// before multipart bodies are parsed or private source files are delivered.
app.use('/api/import-pdf', (_req, res) => res.status(410).json({ error: 'PDF imports are no longer available. Use the problem bank.' }));
app.use('/api/tags', (_req, res) => res.status(410).json({ error: 'Problem tags are no longer available.' }));
app.use('/api/tests', (req, res, next) => {
  if (/^\/\d+\/pdf\/?$/.test(req.path)) {
    return res.status(410).json({ error: 'Shared PDF tests are no longer available. Use the problem bank.' });
  }
  next();
});
app.use(['/api/problems', '/api/folders', '/api/tags'], (req, res, next) => {
  if (DEMO_MODE && req.method !== 'GET') {
    return res.status(403).json({ error: 'Catalog editing is disabled on the fictional demo preview.' });
  }
  next();
});
app.use('/api/students', (req, res, next) => {
  const isRosterList = /^\/api\/students\/?(?:\?.*)?$/.test(req.originalUrl);
  if (DEMO_MODE && (req.method !== 'GET' || !isRosterList)) {
    return res.status(403).json({ error: 'Student roster editing and individual profiles are disabled on the fictional demo preview.' });
  }
  next();
});

function hasValidImageSignature(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer)) return false;
  switch (mimeType) {
    case 'image/jpeg':
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'image/png':
      return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/gif':
      return buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6));
    case 'image/webp':
      return buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
    default:
      return false;
  }
}

function hasValidPdfSignature(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 5 && buffer.toString('ascii', 0, 5) === '%PDF-';
}

function requireValidPdfUpload(req, res, next) {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ error: 'No PDF file provided' });
  }
  if (!hasValidPdfSignature(req.file.buffer)) {
    return res.status(400).json({ error: 'PDF content does not match its declared file type' });
  }
  next();
}

// Auth middleware
const authenticateToken = (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const authHeader = req.headers['authorization'];
  const token = typeof authHeader === 'string' ? /^Bearer (\S+)$/i.exec(authHeader)?.[1] : null;
  
  if (!token) return res.status(401).json({ error: 'Access denied' });
  
  jwt.verify(token, process.env.JWT_SECRET, async (err, claims) => {
    if (err) return res.status(401).json({ error: 'Invalid or expired token' });
    try {
      const tokenHash = createHash('sha256').update(token).digest('hex');
      const result = await pool.query(
        `SELECT id, username, role, teacher_id, is_active, token_version,
                temporary_password_expires_at IS NOT NULL AS must_change_password
         FROM users WHERE id = $1
           AND NOT EXISTS (SELECT 1 FROM revoked_auth_sessions WHERE token_hash = $2)`,
        [claims.id, tokenHash]
      );
      const currentUser = result.rows[0];
      if (!currentUser) return res.status(401).json({ error: 'Session expired. Sign in again.' });
      if (!currentUser.is_active) return res.status(401).json({ error: 'Account is no longer active' });
      if ((claims.tokenVersion ?? 0) !== currentUser.token_version) {
        return res.status(401).json({ error: 'Session expired. Sign in again.' });
      }
      if (DEMO_MODE && !['teacher', 'student'].includes(currentUser.role)) {
        return res.status(403).json({ error: 'Administrator access is disabled on the fictional demo preview.' });
      }
      if (currentUser.must_change_password && !['/api/me', '/api/logout'].includes(req.path)) {
        return res.status(403).json({ code: 'PASSWORD_CHANGE_REQUIRED', error: 'Choose a new password to continue.' });
      }
      req.user = currentUser;
      req.authSession = { tokenHash, expiresAt: new Date(claims.exp * 1000) };
      next();
    } catch (queryError) {
      console.error('Authentication account lookup failed:', queryError.message);
      res.status(503).json({ error: 'Authentication service unavailable' });
    }
  });
};

function requireContentManager(req, res, next) {
  if (req.user?.role !== 'admin' && req.user?.role !== 'teacher') {
    return res.status(403).json({ error: 'Access denied' });
  }
  next();
}

async function attachFolder(problem, db = pool) {
  const folderRow = problem.folder_id
    ? await db.query('SELECT name FROM folders WHERE id = $1', [problem.folder_id])
    : { rows: [] };
  return { ...problem, folder_name: folderRow.rows[0]?.name || null };
}

// ELO calculation
function calculateELO(playerRating, opponentRating, outcome, kFactor = 32) {
  const expectedScore = 1 / (1 + Math.pow(10, (opponentRating - playerRating) / 400));
  return Math.round(playerRating + kFactor * (outcome - expectedScore));
}

// Dynamic K: higher when less data (more volatility), lower when more data (less volatility)
function getKFactor(baseK, attempts) {
  return baseK / Math.sqrt(1 + (attempts || 0));
}

// Routes

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  } catch (_error) {
    res.status(503).json({ status: 'unavailable' });
  }
});

app.get('/api/auth/options', (_req, res) => {
  res.json(publicAppLinks());
});

function sendAccountSession(res, user, status = 200) {
  const mustChangePassword = user.temporary_password_expires_at != null;
  const token = jwt.sign(
    { id: user.id, tokenVersion: user.token_version ?? 0 },
    process.env.JWT_SECRET,
    { jwtid: randomUUID(), expiresIn: mustChangePassword ? '30m' : '8h' }
  );
  return res.status(status).json({
    token,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      must_change_password: mustChangePassword,
      ...(user.role !== 'student' && { elo: user.elo })
    }
  });
}

// Give older clients the same guidance when they call the retired route.
app.post('/api/signup', (_req, res) => {
  res.status(403).json({ error: 'A platform administrator must create your teacher account.' });
});

// Login
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  const normalizedUsername = typeof username === 'string' && username.length <= 100 && !username.includes('\u0000') ? username.trim() : '';
  const network = ipForRequest(req);
  const account = `${network}\u0000${normalizedUsername}`;
  const now = Date.now();
  const networkFailures = recentLoginFailures(loginFailuresByNetwork, network, now);
  const accountFailures = recentLoginFailures(loginFailuresByAccount, account, now);
  const blocked = [networkFailures?.count >= 120 && networkFailures, accountFailures?.count >= 8 && accountFailures]
    .filter(Boolean);
  if (blocked.length) {
    const retryAt = Math.max(...blocked.map(bucket => bucket.expiresAt));
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((retryAt - now) / 1000))));
    return res.status(429).json({ error: 'Too many failed sign-in attempts. Try again later.' });
  }
  const networkChecks = loginChecksByNetwork.get(network) ?? 0;
  const accountChecks = loginChecksByAccount.get(account) ?? 0;
  if (accountChecks + (accountFailures?.count ?? 0) >= 8 || networkChecks >= 256 || loginChecksByAccount.size >= 10000) {
    res.setHeader('Retry-After', '1');
    return res.status(429).json({ error: 'Sign-in is busy. Try again in a moment.' });
  }
  loginChecksByNetwork.set(network, networkChecks + 1);
  loginChecksByAccount.set(account, accountChecks + 1);
  const invalidCredentials = () => {
    const failedAt = Date.now();
    recordLoginFailure(loginFailuresByNetwork, network, failedAt);
    recordLoginFailure(loginFailuresByAccount, account, failedAt);
    return res.status(401).json({ error: 'Invalid credentials' });
  };
  try {
    if (!normalizedUsername || typeof password !== 'string' || Buffer.byteLength(password, 'utf8') > 72) {
      return invalidCredentials();
    }
    const { rows: [user] } = await pool.query('SELECT * FROM users WHERE username = $1', [normalizedUsername]);
    const demoAccountAllowed = !DEMO_MODE || [process.env.DEMO_TEACHER_USERNAME, process.env.DEMO_STUDENT_USERNAME].includes(normalizedUsername);
    const validPassword = await bcrypt.compare(password, user?.password_hash ?? dummyPasswordHash);
    const expiredTemporaryPassword = user?.temporary_password_expires_at != null && user.temporary_password_expires_at <= new Date();
    if (!user?.is_active || !demoAccountAllowed || !validPassword || expiredTemporaryPassword) return invalidCredentials();
    loginFailuresByAccount.delete(account);
    return sendAccountSession(res, user);
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Server error' });
  } finally {
    finishLoginCheck(loginChecksByNetwork, network);
    finishLoginCheck(loginChecksByAccount, account);
  }
});

app.post('/api/logout', authenticateToken, async (req, res) => {
  try {
    await pool.query(
      `WITH pruned AS (DELETE FROM revoked_auth_sessions WHERE expires_at <= CURRENT_TIMESTAMP)
       INSERT INTO revoked_auth_sessions (token_hash, expires_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [req.authSession.tokenHash, req.authSession.expiresAt]
    );
    return res.status(204).end();
  } catch (error) {
    console.error('Logout error:', error);
    return res.status(503).json({ error: 'Could not close the server session. Please try again.' });
  }
});

async function studentCanViewOwnElo(client, teacherId) {
  if (teacherId == null) return false;
  const result = await client.query('SELECT student_personal_elo_visible FROM teacher_settings WHERE teacher_id = $1', [teacherId]);
  return result.rows[0]?.student_personal_elo_visible === true;
}

function studentAttemptSummary(attempt, showElo) {
  const { id, test_id, student_id, score, total, completed_at, elo_before, elo_after } = attempt;
  return { id, test_id, student_id, score, total, completed_at, ...(showElo && { elo_before, elo_after }) };
}

function csvCell(value) {
  const text = String(value ?? '');
  const safe = /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/u.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

// Get current user and student progress.
app.get('/api/me', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, username, role, elo, teacher_id,
              temporary_password_expires_at IS NOT NULL AS must_change_password
       FROM users WHERE id = $1`,
      [req.user.id]
    );
    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: 'Account no longer exists' });
    if (user.must_change_password) return res.json({ id: user.id, username: user.username, role: user.role, must_change_password: true });
    if (user.role === 'student') {
      if (!(await studentCanViewOwnElo(pool, user.teacher_id))) delete user.elo;
      const mathcounts = await pool.query(
        `SELECT t.test_type, ta.score FROM test_attempts ta
         JOIN tests t ON t.id = ta.test_id WHERE ta.student_id = $1`,
        [req.user.id]
      );
      let sprint = 0, target = 0;
      for (const r of mathcounts.rows) {
        if (r.test_type === 'target') target += r.score;
        else sprint += r.score;
      }
      user.cumulative_score = sprint + 2 * target;
    }
    res.json(user);
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

const accountUpdateLimiter = fixedWindowRateLimit({
  limit: 8,
  windowMs: 60 * 60 * 1000,
  keyForRequest: (req) => `account:${req.user.id}`,
});

app.put('/api/me', authenticateToken, accountUpdateLimiter, async (req, res) => {
  if (DEMO_MODE) return res.status(403).json({ error: 'Account changes are disabled for shared demo accounts.' });
  const { currentPassword, newPassword, username } = req.body || {};
  if (typeof currentPassword !== 'string' || !currentPassword || Buffer.byteLength(currentPassword, 'utf8') > 72) {
    return res.status(400).json({ error: 'Enter your current password to update account settings.' });
  }
  const normalizedUsername = username == null || username === '' ? null : (typeof username === 'string' ? username.trim() : null);
  if (username != null && username !== '' && (!normalizedUsername || normalizedUsername.length < 3 || normalizedUsername.length > 50 || normalizedUsername.includes('\u0000'))) {
    return res.status(400).json({ error: 'Username must be between 3 and 50 characters.' });
  }
  const passwordRequested = newPassword != null && newPassword !== '';
  if (req.user.must_change_password && (!passwordRequested || normalizedUsername)) {
    return res.status(400).json({ error: 'Set your new password first.' });
  }
  if (newPassword != null && typeof newPassword !== 'string') {
    return res.status(400).json({ error: 'New password must be text.' });
  }
  if (passwordRequested && Array.from(newPassword).length < 12) {
    return res.status(400).json({ error: 'New password must be at least 12 characters.' });
  }
  if (passwordRequested && Buffer.byteLength(newPassword, 'utf8') > 72) {
    return res.status(400).json({ error: 'New password must be at most 72 UTF-8 bytes.' });
  }
  if (!passwordRequested && (!normalizedUsername || normalizedUsername === req.user.username)) {
    return res.status(400).json({ error: 'Enter a new username or a new password.' });
  }
  try {
    const current = await pool.query('SELECT password_hash FROM users WHERE id = $1 AND is_active = true', [req.user.id]);
    if (!current.rows[0] || !(await bcrypt.compare(currentPassword, current.rows[0].password_hash))) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
    if (req.user.must_change_password && newPassword === currentPassword) {
      return res.status(400).json({ error: 'Choose a password different from the temporary password.' });
    }
    const passwordHash = passwordRequested ? await bcrypt.hash(newPassword, 10) : null;
    const updated = await pool.query(
      `WITH updated AS (
         UPDATE users
         SET username = COALESCE($1, username),
             password_hash = COALESCE($2, password_hash),
             temporary_password_expires_at = NULL,
             token_version = token_version + 1
         WHERE id = $3 AND is_active = true AND token_version = $4
           AND (temporary_password_expires_at IS NULL OR temporary_password_expires_at > clock_timestamp())
         RETURNING id, username, role, elo, token_version, temporary_password_expires_at
       ), logged AS (
         INSERT INTO account_audit_events (actor_id, subject_id, action)
         SELECT id, id, $5 FROM updated
       ) SELECT * FROM updated`,
      [normalizedUsername, passwordHash, req.user.id, req.user.token_version, passwordRequested ? 'password_changed' : 'username_changed']
    );
    const account = updated.rows[0];
    if (!account) return res.status(401).json({ error: 'Session expired. Sign in again.' });
    return sendAccountSession(res, account);
  } catch (error) {
    if (error.code === '23505') return res.status(400).json({ error: 'That username is already in use.' });
    console.error('Account settings update error:', error);
    res.status(500).json({ error: 'Could not update account settings.' });
  }
});

const managedAccountLimiter = fixedWindowRateLimit({
  limit: 60,
  windowMs: 60 * 60 * 1000,
  keyForRequest: (req) => `managed-account:${req.user.id}`,
});

function requireAccountAdministrator(req, res, next) {
  if (DEMO_MODE || req.user.role !== 'admin') return res.status(403).json({ error: 'Administrator access required' });
  next();
}

app.get('/api/admin/teachers', authenticateToken, requireAccountAdministrator, async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, username, is_active, temporary_password_expires_at IS NOT NULL AS must_change_password
       FROM users WHERE role = 'teacher' ORDER BY username`
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Teacher account list error:', error);
    res.status(500).json({ error: 'Could not load teacher accounts.' });
  }
});

app.post('/api/admin/teachers', authenticateToken, requireAccountAdministrator, managedAccountLimiter, async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  if (username.length < 3 || username.length > 50 || username.includes('\u0000')) {
    return res.status(400).json({ error: 'Username must be between 3 and 50 characters.' });
  }
  try {
    const temporaryPassword = randomBytes(18).toString('base64url');
    const passwordHash = await bcrypt.hash(temporaryPassword, 10);
    const { rows: [teacher] } = await pool.query(
      `WITH created AS (
         INSERT INTO users (username, password_hash, role, temporary_password_expires_at)
         VALUES ($1, $2, 'teacher', clock_timestamp() + INTERVAL '24 hours')
         RETURNING id, username, temporary_password_expires_at
       ), logged AS (
         INSERT INTO account_audit_events (actor_id, subject_id, action)
         SELECT $3, id, 'teacher_provisioned' FROM created
       ) SELECT * FROM created`,
      [username, passwordHash, req.user.id]
    );
    return res.status(201).json({ id: teacher.id, username: teacher.username, temporaryPassword, expiresAt: teacher.temporary_password_expires_at });
  } catch (error) {
    if (error.code === '23505') return res.status(400).json({ error: 'Username already taken.' });
    console.error('Teacher account provisioning error:', error);
    return res.status(500).json({ error: 'Could not create the teacher account.' });
  }
});

async function resetManagedPassword(req, res, role, reactivate = false) {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) return res.status(400).json({ error: 'Invalid account ID.' });
  try {
    const temporaryPassword = randomBytes(18).toString('base64url');
    const passwordHash = await bcrypt.hash(temporaryPassword, 10);
    const teacherId = role === 'student' ? req.user.id : null;
    const { rows: [account] } = await pool.query(
      `WITH updated AS (
         UPDATE users
         SET password_hash = $1, token_version = token_version + 1,
             is_active = true,
             temporary_password_expires_at = clock_timestamp() + INTERVAL '24 hours'
         WHERE id = $2 AND role = $3 AND is_active = $6 AND ($4::integer IS NULL OR teacher_id = $4)
         RETURNING id, username, temporary_password_expires_at
       ), logged AS (
         INSERT INTO account_audit_events (actor_id, subject_id, action)
         SELECT $5, id, $7 FROM updated
       ) SELECT * FROM updated`,
      [passwordHash, id, role, teacherId, req.user.id, !reactivate, reactivate ? 'teacher_reactivated' : 'password_reset']
    );
    if (!account) return res.status(404).json({ error: reactivate ? 'Inactive teacher account not found.' : 'Active account not found.' });
    return res.json({ id: account.id, username: account.username, temporaryPassword, expiresAt: account.temporary_password_expires_at });
  } catch (error) {
    console.error('Managed password reset error:', error);
    return res.status(500).json({ error: 'Could not reset the password.' });
  }
}

app.post('/api/admin/teachers/:id/reset-password', authenticateToken, requireAccountAdministrator, managedAccountLimiter, (req, res) => {
  return resetManagedPassword(req, res, 'teacher');
});

app.post('/api/admin/teachers/:id/reactivate', authenticateToken, requireAccountAdministrator, managedAccountLimiter, (req, res) => {
  return resetManagedPassword(req, res, 'teacher', true);
});

app.post('/api/admin/teachers/:id/deactivate', authenticateToken, requireAccountAdministrator, managedAccountLimiter, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) return res.status(400).json({ error: 'Invalid teacher ID.' });
  try {
    const { rowCount } = await pool.query(
      `WITH disabled AS (
         UPDATE users SET is_active = false, token_version = token_version + 1
         WHERE id = $1 AND role = 'teacher' AND is_active = true
         RETURNING id
       ) INSERT INTO account_audit_events (actor_id, subject_id, action)
         SELECT $2, id, 'teacher_deactivated' FROM disabled`,
      [id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Active teacher account not found.' });
    return res.status(204).end();
  } catch (error) {
    console.error('Teacher account deactivation error:', error);
    return res.status(500).json({ error: 'Could not deactivate the teacher account.' });
  }
});

app.post('/api/students/:id/reset-password', authenticateToken, (req, res, next) => {
  if (DEMO_MODE || req.user.role !== 'teacher') return res.status(403).json({ error: 'Teacher access required' });
  next();
}, managedAccountLimiter, (req, res) => resetManagedPassword(req, res, 'student'));

function formatTeacherSettings(settings) {
  return {
    studentClassEloVisible: settings?.student_class_elo_visible === true,
    studentPersonalEloVisible: settings?.student_personal_elo_visible === true
  };
}

app.get('/api/teacher/settings', authenticateToken, async (req, res) => {
  if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Teacher access required' });
  try {
    const result = await pool.query(
      'SELECT student_class_elo_visible, student_personal_elo_visible FROM teacher_settings WHERE teacher_id = $1',
      [req.user.id]
    );
    res.json(formatTeacherSettings(result.rows[0]));
  } catch (error) {
    console.error('Teacher settings read failed:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/teacher/settings', authenticateToken, async (req, res) => {
  if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Teacher access required' });
  const { studentClassEloVisible, studentPersonalEloVisible } = req.body ?? {};
  if (studentClassEloVisible === undefined && studentPersonalEloVisible === undefined) {
    return res.status(400).json({ error: 'Provide a rating visibility setting.' });
  }
  if (studentClassEloVisible !== undefined && typeof studentClassEloVisible !== 'boolean') {
    return res.status(400).json({ error: 'studentClassEloVisible must be a boolean' });
  }
  if (studentPersonalEloVisible !== undefined && typeof studentPersonalEloVisible !== 'boolean') {
    return res.status(400).json({ error: 'studentPersonalEloVisible must be a boolean' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO teacher_settings (teacher_id, student_class_elo_visible, student_personal_elo_visible)
       VALUES ($1, COALESCE($2, false), COALESCE($3, false))
       ON CONFLICT (teacher_id) DO UPDATE
         SET student_class_elo_visible = COALESCE($2, teacher_settings.student_class_elo_visible),
             student_personal_elo_visible = COALESCE($3, teacher_settings.student_personal_elo_visible),
             updated_at = CURRENT_TIMESTAMP
       RETURNING student_class_elo_visible, student_personal_elo_visible`,
      [req.user.id, studentClassEloVisible ?? null, studentPersonalEloVisible ?? null]
    );
    res.json(formatTeacherSettings(result.rows[0]));
  } catch (error) {
    console.error('Teacher settings update failed:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Students receive only a rounded average, and only for cohorts large enough
// to make the aggregate meaningfully anonymous. No member rows are returned.
app.get('/api/class/elo', authenticateToken, async (req, res) => {
  if (req.user.role !== 'student') return res.status(403).json({ error: 'Student access required' });
  try {
    const student = await pool.query('SELECT teacher_id FROM users WHERE id = $1 AND role = $2', [req.user.id, 'student']);
    const teacherId = student.rows[0]?.teacher_id;
    if (teacherId == null) return res.status(403).json({ error: 'No assigned class' });
    const setting = await pool.query(
      `SELECT COALESCE(
         (SELECT student_class_elo_visible FROM teacher_settings WHERE teacher_id = $1),
         false
       ) AS visible`,
      [teacherId]
    );
    if (setting.rows[0]?.visible !== true) {
      return res.status(403).json({ error: 'Class ELO visibility is disabled by your teacher' });
    }
    const aggregate = await pool.query(
      `SELECT COUNT(*)::int AS cohort_size, ROUND(AVG(elo))::int AS class_elo
       FROM users WHERE role = 'student' AND teacher_id = $1 AND is_active = true`,
      [teacherId]
    );
    if (aggregate.rows[0].cohort_size < 5) {
      return res.json({ available: false, minimumCohort: 5 });
    }
    return res.json({
      available: true,
      classElo: aggregate.rows[0].class_elo,
      cohortSize: aggregate.rows[0].cohort_size
    });
  } catch (error) {
    console.error('Class ELO read failed:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Folders are read-only catalog groupings for teachers; only administrators can edit them.
function folderReadWhere(user) {
  if (user.role === 'admin') return { sql: '1=1', params: [] };
  if (user.role === 'teacher') return { sql: DEMO_MODE ? 'created_by = $1' : '(created_by IS NULL OR created_by = $1)', params: [user.id] };
  return { sql: '1=0', params: [] };
}
function folderWriteWhere(user) {
  if (user.role === 'admin') return { sql: '1=1', params: [] };
  if (user.role === 'teacher') return { sql: 'created_by = $1', params: [user.id] };
  return { sql: '1=0', params: [] };
}

// Folder data remains available for legacy/import compatibility. Teacher views group by contest metadata.
app.get('/api/folders', authenticateToken, async (req, res) => {
  try {
    const { sql, params } = folderReadWhere(req.user);
    const result = await pool.query(`SELECT * FROM folders WHERE ${sql} ORDER BY name`, params);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/folders', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Only administrators can create catalog folders' });
  const { name } = req.body;
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Folder name is required' });
  }
  try {
    const createdBy = req.user.role === 'admin' ? null : req.user.id;
    const result = await pool.query(
      'INSERT INTO folders (name, created_by) VALUES ($1, $2) RETURNING *',
      [name.trim(), createdBy]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Server error' });
  }
});

app.put('/api/folders/:id', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Only administrators can edit catalog folders' });
  const { name } = req.body;
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Folder name is required' });
  }
  const id = parseInt(req.params.id, 10);
  if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid folder id' });
  try {
    const { sql, params } = folderWriteWhere(req.user);
    const sqlBump = params.length ? sql.replace(/\$1/g, '$3') : sql;
    const result = await pool.query(
      `UPDATE folders SET name = $1 WHERE id = $2 AND ${sqlBump} RETURNING *`,
      [name.trim(), id, ...params]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Folder not found' });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Server error' });
  }
});

app.delete('/api/folders/:id', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Only administrators can delete catalog folders' });
  const id = parseInt(req.params.id, 10);
  if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid folder id' });
  try {
    const { sql, params } = folderWriteWhere(req.user);
    const sqlBump = params.length ? sql.replace(/\$1/g, '$2') : sql;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const authorized = await client.query(`SELECT id FROM folders WHERE id = $1 AND ${sqlBump} FOR UPDATE`, [id, ...params]);
      if (authorized.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Folder not found' });
      }
      if (req.user.role === 'admin') {
        await client.query('UPDATE problems SET folder_id = NULL WHERE folder_id = $1', [id]);
      } else {
        await client.query('UPDATE problems SET folder_id = NULL WHERE folder_id = $1 AND created_by = $2', [id, req.user.id]);
        const remaining = await client.query('SELECT 1 FROM problems WHERE folder_id = $1 LIMIT 1', [id]);
        if (remaining.rowCount > 0) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'Folder is still used by problems you cannot modify' });
        }
      }
      await client.query(`DELETE FROM folders WHERE id = $1 AND ${sqlBump}`, [id, ...params]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Server error' });
  }
});

// Import session storage for image-mode review flow (TTL 20 min)
const importSessions = new Map();
const IMPORT_SESSION_TTL = 20 * 60 * 1000;
const MAX_IMPORT_SESSIONS = 5;
const MAX_GEMINI_RETRIES_PER_SESSION = 3;
let importStartReservations = 0;
const PDF_STORAGE_GLOBAL_LIMIT = 200 * 1024 * 1024;
const PDF_STORAGE_TEACHER_LIMIT = 50 * 1024 * 1024;

function validatePdfRights(req, res) {
  const sourceTitle = typeof req.body.sourceTitle === 'string' ? req.body.sourceTitle.trim() : '';
  const sourceUrl = typeof req.body.sourceUrl === 'string' ? req.body.sourceUrl.trim() : '';
  const licenseBasis = typeof req.body.licenseBasis === 'string' ? req.body.licenseBasis.trim() : '';
  const licenseName = typeof req.body.licenseName === 'string' ? req.body.licenseName.trim() : '';
  const permissionReference = typeof req.body.permissionReference === 'string' ? req.body.permissionReference.trim() : '';
  if (req.body.rightsConfirmed !== 'true' || req.body.studentSafePagesConfirmed !== 'true') {
    res.status(400).json({ error: 'Confirm you may upload, store, and share this PDF with assigned students, and that approved question pages contain no answers or solutions.' });
    return null;
  }
  if (!sourceTitle || sourceTitle.length > 200 || !['teacher_created', 'open_license', 'written_permission'].includes(licenseBasis)) {
    res.status(400).json({ error: 'Provide a source title and a valid rights basis (teacher-created, open-license, or written permission).' });
    return null;
  }
  if (licenseBasis === 'open_license' && !licenseName) {
    res.status(400).json({ error: 'Enter the name of the open license that permits this use.' });
    return null;
  }
  if (licenseName.length > 200) {
    res.status(400).json({ error: 'License name must be under 200 characters.' });
    return null;
  }
  if (sourceUrl && (!/^https?:\/\//i.test(sourceUrl) || sourceUrl.length > 2000)) {
    res.status(400).json({ error: 'Source URL must be a valid HTTP or HTTPS URL under 2000 characters.' });
    return null;
  }
  if (licenseBasis === 'written_permission' && !permissionReference) {
    res.status(400).json({ error: 'Add a reference for the written permission.' });
    return null;
  }
  if (permissionReference.length > 2000) {
    res.status(400).json({ error: 'Permission reference must be under 2000 characters.' });
    return null;
  }
  const mathcountsMaterial = /mathcounts/i.test(`${sourceTitle} ${sourceUrl} ${req.file?.originalname || ''}`);
  if (mathcountsMaterial && (licenseBasis !== 'written_permission' || !permissionReference)) {
    res.status(403).json({ error: 'MATHCOUNTS material requires documented written permission before it can be uploaded for student viewing.' });
    return null;
  }
  const useAI = req.body.useAI === 'true';
  if (useAI && (req.body.allowGeminiProcessing !== 'true' || req.body.aiRightsConfirmed !== 'true')) {
    res.status(400).json({ error: 'Gemini processing is optional. To use it, explicitly consent and confirm that the PDF rights allow external AI processing.' });
    return null;
  }
  return { sourceTitle, sourceUrl: sourceUrl || null, licenseBasis, licenseName: licenseName || null, permissionReference: permissionReference || null, rightsConfirmed: true, geminiAllowed: useAI };
}

async function enforceMathcountsPermissionGate(req, rights) {
  const declaredSource = `${rights.sourceTitle} ${rights.sourceUrl || ''} ${req.file?.originalname || ''}`;
  const declaredMathcounts = /math\s*counts|mathcounts\.org/i.test(declaredSource);
  const { inspectPdfForMathcountsMarkers } = await import('./pdfImport.js');
  const inspection = await inspectPdfForMathcountsMarkers(req.file.buffer);
  const digest = createHash('sha256').update(req.file.buffer).digest('hex');
  if (inspection.scanLike || !inspection.hasMeaningfulTextLayer) {
    const approvedScans = (process.env.PDF_APPROVED_SCANNED_SHA256 || '')
      .split(',').map(value => value.trim().toLowerCase()).filter(value => /^[a-f0-9]{64}$/.test(value));
    if (!approvedScans.includes(digest)) {
      const error = new Error(`This PDF contains embedded images or has too little searchable text. Ask the platform administrator to add its exact SHA-256 (${digest}) to the Render PDF_APPROVED_SCANNED_SHA256 environment variable, then retry. If OCR uses Gemini, teacher consent and source rights are also required.`);
      error.status = 403;
      throw error;
    }
  }
  const detectedMathcounts = inspection.detectedMathcounts;
  if (!declaredMathcounts && !detectedMathcounts) return;
  if (rights.licenseBasis !== 'written_permission' || !rights.permissionReference) {
    const error = new Error('This PDF appears to contain MATHCOUNTS material. A server-approved written permission is required before import.');
    error.status = 403;
    throw error;
  }
  const approvedDigests = (process.env.MATHCOUNTS_APPROVED_PDF_SHA256 || '')
    .split(',').map(value => value.trim().toLowerCase()).filter(value => /^[a-f0-9]{64}$/.test(value));
  if (!approvedDigests.includes(digest)) {
    const error = new Error('MATHCOUNTS PDFs are blocked unless this exact file has been approved by the platform administrator.');
    error.status = 403;
    throw error;
  }
}

async function assertPdfStorageQuota(client, teacherId, addingBytes) {
  const globalResult = await client.query(
    'SELECT COALESCE(SUM(original_size + student_size), 0)::bigint AS used FROM source_documents'
  );
  if (Number(globalResult.rows[0].used) + addingBytes > PDF_STORAGE_GLOBAL_LIMIT) {
    const error = new Error('Private PDF storage is temporarily full. Contact the platform administrator before importing another PDF.');
    error.status = 413;
    throw error;
  }
  const teacherResult = await client.query(
    'SELECT COALESCE(SUM(original_size + student_size), 0)::bigint AS used FROM source_documents WHERE created_by = $1',
    [teacherId]
  );
  if (Number(teacherResult.rows[0].used) + addingBytes > PDF_STORAGE_TEACHER_LIMIT) {
    const error = new Error('Your private PDF storage limit is full. Contact the platform administrator before importing another PDF.');
    error.status = 413;
    throw error;
  }
}

async function makeStudentPdf(pdfBuffer, sourcePages) {
  const source = await PDFDocument.load(pdfBuffer, { updateMetadata: false });
  const pageCount = source.getPageCount();
  const selected = [...new Set(sourcePages)].sort((a, b) => a - b);
  if (!selected.length || selected.some(page => !Number.isSafeInteger(page) || page < 1 || page > pageCount)) {
    const error = new Error('The reviewed questions do not have valid PDF page locations.');
    error.status = 400;
    throw error;
  }
  const safeDocument = await PDFDocument.create();
  const copiedPages = await safeDocument.copyPages(source, selected.map(page => page - 1));
  for (const page of copiedPages) {
    // Do not carry source links, annotations, or additional actions into the
    // student copy. The in-app viewer displays page content only.
    page.node.delete(PDFName.of('Annots'));
    page.node.delete(PDFName.of('AA'));
    safeDocument.addPage(page);
  }
  for (const key of ['OpenAction', 'AA', 'Names', 'AcroForm']) {
    safeDocument.catalog.delete(PDFName.of(key));
  }
  const studentPageBySourcePage = Object.fromEntries(selected.map((sourcePage, index) => [sourcePage, index + 1]));
  const safeBuffer = Buffer.from(await safeDocument.save({ useObjectStreams: true }));
  return { safeBuffer, studentPageBySourcePage, studentPageCount: selected.length, originalPageCount: pageCount };
}

async function getPdfPageCount(pdfBuffer) {
  const document = await PDFDocument.load(pdfBuffer, { updateMetadata: false });
  return document.getPageCount();
}

async function persistReviewedPdfImport(importId, session) {
  const { pdfBuffer, processedList, folderName, tagMap, allowedTagNames, defaultTag, createdBy, rights, useAI } = session;
  const safeBuffer = session.studentPdfPreview;
  const studentPageBySourcePage = session.studentPageBySourcePage;
  const studentPageCount = session.studentPageCount;
  const originalPageCount = session.sourcePageCount;
  if (!Buffer.isBuffer(safeBuffer) || !studentPageBySourcePage || !studentPageCount) {
    const error = new Error('The student PDF preview expired. Restart the import and review it again.');
    error.status = 409;
    throw error;
  }
  const sourcePages = [...new Set(processedList.flatMap(problem => problem.sourcePages || [problem.problemPage]))].sort((a, b) => a - b);
  const originalSize = pdfBuffer.length;
  const studentSize = safeBuffer.length;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertPdfStorageQuota(client, createdBy, originalSize + studentSize);
    const sourceDocument = await client.query(
      `INSERT INTO source_documents
         (created_by, source_title, source_url, license_basis, license_name, permission_reference,
          rights_confirmed, gemini_allowed, original_data, student_data, original_sha256,
          original_size, student_size, original_pages, student_pages)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id`,
      [createdBy, rights.sourceTitle, rights.sourceUrl, rights.licenseBasis, rights.licenseName, rights.permissionReference,
        rights.rightsConfirmed, useAI, pdfBuffer, safeBuffer, createHash('sha256').update(pdfBuffer).digest('hex'),
        originalSize, studentSize, originalPageCount, studentPageCount]
    );
    const sourceDocumentId = sourceDocument.rows[0].id;
    let folderRow = await client.query('SELECT id FROM folders WHERE name = $1 AND (created_by IS NOT DISTINCT FROM $2)', [folderName, createdBy]);
    if (folderRow.rows.length === 0) {
      folderRow = await client.query('INSERT INTO folders (name, created_by) VALUES ($1, $2) RETURNING id', [folderName, createdBy]);
    }
    const folderId = folderRow.rows[0].id;
    let imported = 0;
    for (const problem of processedList) {
      const tagName = (problem.topics?.[0] || defaultTag).trim();
      const validTag = allowedTagNames.includes(tagName) ? tagName : defaultTag;
      const imageUrl = problem.confirmedImageUrl || null;
      const sourceProblemPages = [...new Set(problem.sourcePages || [problem.problemPage])].sort((a, b) => a - b);
      const studentProblemPages = sourceProblemPages.map(page => studentPageBySourcePage[page]).filter(Number.isSafeInteger);
      if (!studentProblemPages.length || studentProblemPages.length !== sourceProblemPages.length) {
        const error = new Error(`The sanitized PDF is missing one or more reviewed pages for problem ${problem.number}.`);
        error.status = 400;
        throw error;
      }
      const ins = await client.query(
        `INSERT INTO problems
           (question, answer, topic, image_url, source, folder_id, created_by, problem_number, pdf_document_id,
            source_page, student_pdf_page, source_pages, student_pdf_pages)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
        [problem.question, String(problem.answer), validTag, imageUrl, problem.source, folderId, createdBy, problem.number, sourceDocumentId,
          problem.problemPage, studentPageBySourcePage[problem.problemPage], sourceProblemPages, studentProblemPages]
      );
      const tagId = tagMap[validTag];
      if (tagId) await client.query('INSERT INTO problem_tags (problem_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [ins.rows[0].id, tagId]);
      imported++;
    }
    await client.query('COMMIT');
    importSessions.delete(importId);
    return { success: true, done: true, imported, folderId, folderName, sourceDocumentId, errors: session.errors };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
async function cleanupImportSessionImages(session) {
  const imageUrls = session?.processedList?.map((problem) => problem.confirmedImageUrl).filter(Boolean) || [];
  if (!imageUrls.length) return;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await deleteUnreferencedImageUploads(client, imageUrls, session.createdBy);
    await client.query('COMMIT');
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.warn('Could not clean up abandoned PDF review images:', error.message);
  } finally {
    client?.release();
  }
}
function pruneImportSessions() {
  const now = Date.now();
  for (const [id, s] of importSessions) {
    if (!s.busy && now - (s.lastActivityAt || s.createdAt) > IMPORT_SESSION_TTL) {
      importSessions.delete(id);
      void cleanupImportSessionImages(s);
    }
  }
}
setInterval(pruneImportSessions, 60000);

// Import problems from PDF (admin + teacher)
app.get('/api/import-pdf', (_req, res) => {
  res.status(405).json({ error: 'Use POST to import a PDF', ok: true });
});
app.post('/api/import-pdf', authenticateToken, requireContentManager, pdfImportConcurrencyLimit, pdfImportLimiter, uploadPdf.single('pdf'), requireValidPdfUpload, pdfImportGlobalLimiter, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Access denied' });
  }
  return res.status(409).json({ error: 'PDF imports must use the reviewed upload flow at /api/import-pdf/start.' });
});

app.get('/api/import-pdf/:importId/preview', authenticateToken, async (req, res) => {
  if (req.user.role !== 'teacher') return res.status(403).send('Teacher access required');
  const session = importSessions.get(req.params.importId);
  if (!session) return res.status(404).send('Import session expired or not found');
  if (session.ownerUserId !== req.user.id) return res.status(403).send('This import session belongs to another teacher');
  if (!session.awaitingStudentPdfApproval || !Buffer.isBuffer(session.studentPdfPreview)) {
    return res.status(409).send('Review all questions before previewing the student PDF');
  }
  session.lastActivityAt = Date.now();
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="student-pdf-preview.pdf"');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Length', String(session.studentPdfPreview.length));
  return res.status(200).send(session.studentPdfPreview);
});

app.post('/api/import-pdf/start', authenticateToken, requireContentManager, pdfImportConcurrencyLimit, pdfImportLimiter, uploadPdf.single('pdf'), requireValidPdfUpload, pdfImportGlobalLimiter, async (req, res) => {
  if (req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Teacher access required for private student PDF imports.' });
  }
  const rights = validatePdfRights(req, res);
  if (!rights) return;
  const answerKey = typeof req.body.answerKey === 'string' ? req.body.answerKey.trim() : '';
  if (!answerKey.trim()) {
    return res.status(400).json({ error: 'Answer key is required for PDF import.' });
  }
  const useAI = rights.geminiAllowed;
  const useImageMode = req.body.useImageMode === 'true';
  const runVerification = req.body.runVerification === 'true';
  const createdBy = req.user.id;
  pruneImportSessions();
  if (importSessions.size + importStartReservations >= MAX_IMPORT_SESSIONS) {
    return res.status(429).json({ error: 'Too many active PDF review sessions; try again later' });
  }
  importStartReservations++;
  let importId;
  try {
    const { processPdfForReview, renderProblemScreenshot, parseAnswerKey, ensureTags } = await import('./pdfImport.js');
    await enforceMathcountsPermissionGate(req, rights);
    const answerMap = parseAnswerKey(answerKey);
    if (Object.keys(answerMap).length === 0) return res.status(400).json({ error: 'Enter a numbered answer key before importing.' });
    const sourcePageCount = await getPdfPageCount(req.file.buffer);
    const SYSTEM_TAG_NAMES = ['Algebra', 'Arithmetic', 'Counting', 'Geometry', 'Number Theory', 'Probability'];
    const client = await pool.connect();
    const tagMap = await ensureTags(client, createdBy);
    client.release();
    const { folderName, processedList, errors: batchErrors } = await processPdfForReview(req.file.buffer, answerMap, SYSTEM_TAG_NAMES, { useAI, useImageMode, runVerification });
    if (processedList.length === 0) {
      return res.status(400).json({ error: 'No problems extracted from PDF' });
    }
    const invalidPage = processedList.find(problem => !Number.isSafeInteger(problem.problemPage) || problem.problemPage < 1);
    if (invalidPage) {
      return res.status(422).json({ error: `Could not map problem ${invalidPage.number} to a source PDF page.` });
    }
    importId = randomBytes(24).toString('hex');
    importSessions.set(importId, {
      pdfBuffer: req.file.buffer,
      ownerUserId: req.user.id,
      processedList,
      folderName,
      errors: batchErrors,
      tagMap,
      allowedTagNames: SYSTEM_TAG_NAMES,
      defaultTag: 'Arithmetic',
      createdBy,
      rights,
      useAI,
      useImageMode,
      sourcePageCount,
      currentIndex: 0,
      retryCount: 0,
      retryAttemptsTotal: 0,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
    });
    const screenshot = await renderProblemScreenshot(req.file.buffer, processedList[0]);
    res.json({
      importId,
      problemIndex: 0,
      problemNumber: processedList[0].number,
      total: processedList.length,
      folderName,
      question: processedList[0].question,
      answer: processedList[0].answer,
      sourcePage: processedList[0].problemPage,
      rights: { sourceTitle: rights.sourceTitle, licenseBasis: rights.licenseBasis },
      screenshot: screenshot ? `data:image/png;base64,${screenshot}` : null,
      errors: batchErrors,
      reviewVersion: 0,
    });
  } catch (error) {
    if (importId) importSessions.delete(importId);
    console.error('PDF import start error:', error);
    res.status(error.status || 400).json({ error: error.message || 'Import failed' });
  } finally {
    importStartReservations--;
  }
});

app.post('/api/import-pdf/confirm', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Access denied' });
  }
  const { importId, accepted, direction, finalPdfApproved } = req.body;
  if (!importId) return res.status(400).json({ error: 'importId is required' });
  const session = importSessions.get(importId);
  if (!session) {
    return res.status(404).json({ error: 'Import session expired or not found' });
  }
  if (session.ownerUserId !== req.user.id) {
    return res.status(403).json({ error: 'This import session belongs to another user' });
  }
  if (session.busy) return res.status(409).json({ error: 'This import session is already processing a confirmation' });
  if (Object.prototype.hasOwnProperty.call(req.body, 'finalPdfApproved')) {
    if (typeof finalPdfApproved !== 'boolean') return res.status(400).json({ error: 'finalPdfApproved must be a boolean' });
    if (!session.awaitingStudentPdfApproval) return res.status(409).json({ error: 'Review every question before approving the student PDF.' });
    session.busy = true;
    session.lastActivityAt = Date.now();
    try {
      if (!finalPdfApproved) {
        importSessions.delete(importId);
        await cleanupImportSessionImages(session);
        return res.json({ cancelled: true, message: 'PDF import cancelled; no source document or problems were saved.' });
      }
      const result = await persistReviewedPdfImport(importId, session);
      return res.json(result);
    } catch (error) {
      console.error('Final PDF approval error:', error);
      return res.status(error.status || 500).json({ error: error.message || 'Could not save the reviewed PDF import.' });
    } finally {
      session.busy = false;
    }
  }
  if (typeof accepted !== 'boolean') return res.status(400).json({ error: 'accepted (boolean) required for problem review' });
  if (session.awaitingStudentPdfApproval) return res.status(409).json({ error: 'Approve or cancel the final student PDF preview.' });
  const dir = direction === 'up' || direction === 'down' ? direction : null;
  session.busy = true;
  session.lastActivityAt = Date.now();
  const { pdfBuffer, processedList, folderName, tagMap, allowedTagNames, defaultTag, createdBy, rights, useAI, sourcePageCount } = session;
  const idx = session.currentIndex;
  const processed = processedList[idx];
  if (!processed) {
    session.busy = false;
    return res.status(400).json({ error: 'Invalid problem index' });
  }

  try {
    const { renderProblemScreenshot, retryRegionForProblem } = await import('./pdfImport.js');

    if (accepted) {
      if (req.body.question !== undefined) {
        if (typeof req.body.question !== 'string' || !req.body.question.trim() || req.body.question.length > 20000) {
          return res.status(400).json({ error: 'Corrected question text must contain 1 to 20000 characters.' });
        }
        processed.question = req.body.question.trim();
      }
      if (req.body.answer !== undefined) {
        if (typeof req.body.answer !== 'string' || !req.body.answer.trim() || parseAndValidateAnswer(req.body.answer.trim()) === null) {
          return res.status(400).json({ error: 'Corrected answer is invalid. Enter the answer in the supported plain-text format.' });
        }
        processed.answer = req.body.answer.trim();
      }
      if (!processed.question || processed.question.length > 20000 || !String(processed.answer || '').trim() || parseAndValidateAnswer(String(processed.answer)) === null) {
        return res.status(400).json({ error: 'Review and correct the question and answer before accepting this item.' });
      }
      if (req.body.sourcePage !== undefined) {
        const correctedPage = Number(req.body.sourcePage);
        if (!Number.isSafeInteger(correctedPage) || correctedPage < 1 || correctedPage > sourcePageCount) {
          return res.status(400).json({ error: `Source page must be a whole number between 1 and ${sourcePageCount}.` });
        }
        if (correctedPage !== processed.problemPage) {
          processed.problemPage = correctedPage;
          processed.sourcePages = [...new Set([correctedPage, processed.diagramPage, ...(processed.continuationPages || [])].filter(Boolean))].sort((a, b) => a - b);
          processed.problemRegion = null;
          session.reviewVersion = (session.reviewVersion || 0) + 1;
          const screenshot = await renderProblemScreenshot(pdfBuffer, processed);
          return res.json({
            importId,
            problemIndex: idx,
            problemNumber: processed.number,
            total: processedList.length,
            question: processed.question,
            answer: processed.answer,
            sourcePage: processed.problemPage,
            screenshot: screenshot ? `data:image/png;base64,${screenshot}` : null,
            pageChanged: true,
            reviewVersion: session.reviewVersion,
          });
        }
      }
      if (!Number.isSafeInteger(processed.problemPage) || processed.problemPage < 1) {
        return res.status(400).json({ error: 'This problem has no valid PDF page mapping and cannot be accepted.' });
      }
      session.retryCount = 0;
      // Review screenshots are session-only unless image mode is selected. In
      // that case, keep the accepted question crop for regular tests; its image
      // endpoint independently checks that it belongs to an assigned test.
      if (session.useImageMode) {
        const base64 = await renderProblemScreenshot(pdfBuffer, processed);
        if (base64) {
          await cleanupStaleUnreferencedUploads(pool);
          const uploadClient = await pool.connect();
          let uploadRes;
          try {
            await uploadClient.query('BEGIN');
            uploadRes = await insertImageUpload(uploadClient, {
              data: base64,
              filename: `problem-${processed.number}.png`,
              contentType: 'image/png',
              createdBy,
            });
            await uploadClient.query('COMMIT');
          } catch (error) {
            await uploadClient.query('ROLLBACK').catch(() => {});
            throw error;
          } finally {
            uploadClient.release();
          }
          processed.confirmedImageUrl = '/uploads/db/' + uploadRes.rows[0].id;
        }
      }
      session.currentIndex = idx + 1;
      if (session.currentIndex >= processedList.length) {
        const sourcePages = [...new Set(processedList.flatMap(problem => problem.sourcePages || [problem.problemPage]))].sort((a, b) => a - b);
        const { safeBuffer, studentPageBySourcePage, studentPageCount, originalPageCount } = await makeStudentPdf(pdfBuffer, sourcePages);
        session.studentPdfPreview = safeBuffer;
        session.studentPageBySourcePage = studentPageBySourcePage;
        session.studentPageCount = studentPageCount;
        session.originalPageCount = originalPageCount;
        session.awaitingStudentPdfApproval = true;
        session.lastActivityAt = Date.now();
        return res.json({
          importId,
          awaitingStudentPdfApproval: true,
          sourceTitle: rights.sourceTitle,
          studentPageCount,
          reviewedQuestionCount: processedList.length,
          message: 'Review the exact student-facing PDF. No problems or source document have been saved yet.',
        });
      }
      const nextProcessed = processedList[session.currentIndex];
      const screenshot = await renderProblemScreenshot(pdfBuffer, nextProcessed);
      return res.json({
        importId,
        problemIndex: session.currentIndex,
        problemNumber: nextProcessed.number,
        total: processedList.length,
        question: nextProcessed.question,
        answer: nextProcessed.answer,
        sourcePage: nextProcessed.problemPage,
        screenshot: screenshot ? `data:image/png;base64,${screenshot}` : null,
        reviewVersion: 0,
      });
    } else {
      if (!useAI) {
        return res.status(409).json({ error: 'AI retries were not enabled for this import. Edit the question or answer, then approve it only if the displayed source page is correct.' });
      }
      if ((session.retryAttemptsTotal || 0) >= MAX_GEMINI_RETRIES_PER_SESSION) {
        return res.status(429).json({ error: `Retry limit reached for this PDF review session (${MAX_GEMINI_RETRIES_PER_SESSION})` });
      }
      session.retryCount = (session.retryCount || 0) + 1;
      session.retryAttemptsTotal = (session.retryAttemptsTotal || 0) + 1;
      const ok = await retryRegionForProblem(pdfBuffer, processed, session.retryCount, dir);
      const screenshot = await renderProblemScreenshot(pdfBuffer, processed);
      session.reviewVersion = (session.reviewVersion || 0) + 1;
      return res.json({
        importId,
        problemIndex: idx,
        problemNumber: processed.number,
        total: processedList.length,
        question: processed.question,
        answer: processed.answer,
        sourcePage: processed.problemPage,
        screenshot: screenshot ? `data:image/png;base64,${screenshot}` : null,
        retried: ok,
        reviewVersion: session.reviewVersion,
      });
    }
  } catch (error) {
    if (session.currentIndex >= processedList.length) {
      importSessions.delete(importId);
      void cleanupImportSessionImages(session);
    }
    console.error('PDF import confirm error:', error);
    res.status(error.status || 400).json({ error: error.message || 'Confirm failed' });
  } finally {
    session.busy = false;
  }
});

// Catalog access omits archived problems. Saved assignments still use their snapshots.
function problemReadWhere(user) {
  if (user.role === 'admin') return { sql: 'p.archived_at IS NULL', params: [] };
  if (user.role === 'teacher') {
    const ownership = DEMO_MODE ? 'p.created_by = $1' : '(p.created_by IS NULL OR p.created_by = $1)';
    return { sql: `p.archived_at IS NULL AND ${ownership}`, params: [user.id] };
  }
  return { sql: '1=0', params: [] };
}
function shiftSqlParameters(sql, offset) {
  return sql.replace(/\$(\d+)/g, (_match, index) => `$${Number(index) + offset}`);
}
function problemWriteWhere(user) {
  if (user.role === 'admin') return { sql: '1=1', params: [] };
  if (user.role === 'teacher') return { sql: 'created_by = $1', params: [user.id] };
  return { sql: '1=0', params: [] };
}

async function getPublicProblemMetadata(id) {
  const result = await pool.query(
    `SELECT id, year, level, round, problem_number, elo, created_by, source
     FROM problems WHERE id = $1 AND archived_at IS NULL`,
    [id]
  );
  return result.rows[0] || null;
}

function publicProblemName(problem) {
  if (/^Original practice, Problem \d+$/.test(problem.source)) return problem.source;
  const contest = [problem.year, problem.level].filter(Boolean).join(' ');
  const parts = [contest, problem.round && `${problem.round} Round`, problem.problem_number && `Problem ${problem.problem_number}`].filter(Boolean);
  return parts.length ? `MATHCOUNTS ${parts.join(' · ')}` : `MATHCOUNTS Problem ${problem.id}`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function renderProblemMath(value) {
  const text = String(value ?? '');
  if (!katex || !text.includes('$')) return escapeHtml(text);
  const parts = [];
  const regex = /\$\$(.+?)\$\$|\$(.+?)\$/g;
  let lastIndex = 0;
  let match;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) parts.push(escapeHtml(text.slice(lastIndex, match.index)));
    const math = (match[1] || match[2] || '').replace(/\\neq\b/g, '\\ne');
    try {
      parts.push(katex.renderToString(math, {
        displayMode: Boolean(match[1]),
        throwOnError: false,
        macros: { '\\usepackage': '' },
        strict: false,
        trust: false,
      }));
    } catch {
      parts.push(escapeHtml(match[0]));
    }
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) parts.push(escapeHtml(text.slice(lastIndex)));
  return parts.join('');
}

function validationError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

async function validateProblemFolder(client, user, rawFolderId) {
  if (rawFolderId == null) return null;
  const folderId = typeof rawFolderId === 'number' ? rawFolderId : /^\d+$/.test(rawFolderId) ? Number(rawFolderId) : NaN;
  if (!Number.isSafeInteger(folderId) || folderId < 1 || folderId > 2147483647) {
    throw validationError(400, 'folder_id must be a positive integer or null');
  }
  const { sql, params } = folderReadWhere(user);
  const scopedSql = params.length ? sql.replace(/\$1/g, '$2') : sql;
  const result = await client.query(`SELECT id FROM folders WHERE id = $1 AND ${scopedSql}`, [folderId, ...params]);
  if (result.rowCount === 0) throw validationError(404, 'Folder not found or unavailable');
  return folderId;
}

function problemCatalogMetadata(body, source) {
  const inferred = inferCatalogMetadata(source);
  const rawYear = body.year;
  const year = rawYear == null || rawYear === '' ? inferred.year : Number(rawYear);
  if (year != null && (!Number.isInteger(year) || year < 1900 || year > 2100)) {
    throw validationError(400, 'Year must be between 1900 and 2100');
  }
  const readText = (key, fallback) => {
    const value = body[key];
    if (value == null || value === '') return fallback;
    if (typeof value !== 'string' || value.trim().length > 50) {
      throw validationError(400, `${key} must be a text value of at most 50 characters`);
    }
    return value.trim() || fallback;
  };
  return {
    year,
    level: readText('level', inferred.level),
    round: readText('round', inferred.round),
    problemNumber: (() => {
      const rawNumber = body.problem_number;
      const hasNumberValue = typeof rawNumber === 'number'
        || (typeof rawNumber === 'string' && /^\d+$/.test(rawNumber));
      if (rawNumber != null && rawNumber !== '' && !hasNumberValue) {
        throw validationError(400, 'Problem number must be a whole number between 1 and 999');
      }
      const problemNumber = rawNumber == null || rawNumber === '' ? inferred.problemNumber : Number(rawNumber);
      if (problemNumber != null && (!Number.isInteger(problemNumber) || problemNumber < 1 || problemNumber > 999)) {
        throw validationError(400, 'Problem number must be a whole number between 1 and 999');
      }
      return problemNumber;
    })(),
  };
}

const catalogAnswerFormats = new Set(['equivalent', 'exact_value', 'integer', 'reduced_fraction', 'mixed_number', 'fixed_decimal', 'scientific', 'exact_text', 'one_of']);

function readCatalogProblem(body, current) {
  const { question, answer } = body;
  if (typeof question !== 'string' || !question.trim()) throw validationError(400, 'Enter a problem question.');
  const parsed = parseAndValidateAnswer(answer);
  if (parsed === null) throw validationError(400, 'Enter a valid answer.');
  const answerStored = typeof answer === 'string' ? answer.trim() : String(parsed);
  const source = typeof body.source === 'string' ? body.source.trim() || null : null;
  const metadata = problemCatalogMetadata(body, source);
  const answerFormat = body.answer_format ?? current?.answer_format ?? 'equivalent';
  if (!catalogAnswerFormats.has(answerFormat)) throw validationError(400, 'Select a valid answer format.');
  let answerDecimals = null;
  if (answerFormat === 'fixed_decimal') {
    answerDecimals = body.answer_decimals ?? current?.answer_decimals;
    if (!Number.isInteger(answerDecimals) || answerDecimals < 0 || answerDecimals > 12) {
      throw validationError(400, 'Enter the number of decimal places from 0 to 12.');
    }
  }
  const numericAnswerFormat = ['exact_value', 'integer', 'reduced_fraction', 'fixed_decimal', 'scientific'].includes(answerFormat);
  const invalidChoices = answerFormat === 'one_of' && !/^.+(?: or .+)+$/.test(answerStored);
  if (!matchesAnswerFormat(answerStored, answerFormat, answerDecimals) || invalidChoices
      || (numericAnswerFormat && parseAnswerToNumber(answerStored) === null)) {
    throw validationError(400, 'The answer must use the selected format.');
  }

  const imageUrl = body.image_url || null;
  const imageChanged = imageUrl !== (current?.image_url ?? null);
  if (body.image_alt != null && (typeof body.image_alt !== 'string' || body.image_alt.trim().length > 1000)) {
    throw validationError(400, 'Use up to 1,000 characters for the image description.');
  }
  const imageAlt = imageUrl ? (body.image_alt ?? (imageChanged ? '' : current?.image_alt) ?? '').trim() || null : null;
  if (imageUrl && !imageAlt) {
    throw validationError(400, 'Describe the image so students can solve the problem without seeing it.');
  }

  const fromSource = Boolean(source || metadata.year || metadata.level || metadata.round || current?.source || current?.year || current?.level || current?.round);
  const contentChanged = !current || imageChanged || question.trim() !== current.question || answerStored !== current.answer
    || source !== current.source || metadata.year !== current.year || metadata.level !== current.level || metadata.round !== current.round;
  let rights = null;
  if (body.rights_confirmed === true) {
    const basis = body.rights_basis;
    const reference = typeof body.rights_reference === 'string' ? body.rights_reference.trim() : '';
    if (!['original', 'open_license', 'written_permission'].includes(basis) || (fromSource && basis === 'original')) {
      throw validationError(400, 'Choose the permission or license that covers this content.');
    }
    if (basis !== 'original' && (!source || !reference || reference.length > 500)) {
      throw validationError(400, 'Provide the source attribution and a license URL or permission record reference (up to 500 characters).');
    }
    rights = { basis, reference: basis === 'original' ? null : reference };
  } else if ((fromSource && contentChanged) || (imageUrl && imageChanged)) {
    throw validationError(400, 'Review and confirm the rights to share this problem and its image.');
  }

  return { question: question.trim(), answer: answerStored, source, metadata, imageUrl, imageAlt, imageChanged, rights, answerFormat, answerDecimals };
}

function publicCatalogFields({ rights_basis, rights_reference, rights_reviewed_at, rights_reviewed_by, ...problem }) {
  return problem;
}

// Get all available problems with their folder and source metadata
app.get('/api/problems', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Problem bank access is limited to teachers and administrators.' });
  }
  if (DEMO_MODE && req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Catalog access is limited to the demo teacher account.' });
  }
  try {
    const { sql, params } = problemReadWhere(req.user);
    const result = await pool.query(`
        SELECT p.*, f.name as folder_name
        FROM problems p
        LEFT JOIN folders f ON p.folder_id = f.id
        WHERE ${sql}
        ORDER BY COALESCE(f.name, 'zzz'), p.id
      `, params);
    res.json(req.user.role === 'admin' ? result.rows : result.rows.map(publicCatalogFields));
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Full problem statements are available only to authenticated teachers and administrators.
app.get('/api/problems/:id/view', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Problem access is limited to teachers and administrators.' });
  }
  if (DEMO_MODE && req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Catalog access is limited to the demo teacher account.' });
  }
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid problem id' });

  const { sql, params: accessParams } = problemReadWhere(req.user);
  const accessSql = shiftSqlParameters(sql, 1);
  const params = [id, ...accessParams];

  try {
    const result = await pool.query(
      `SELECT p.id, p.question, p.image_url, p.image_alt, p.image_is_statement, p.year, p.level, p.round, p.problem_number, p.elo
       FROM problems p
       WHERE p.id = $1 AND ${accessSql}`,
      params
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Problem not found' });
    res.setHeader('Cache-Control', 'private, no-store');
    // questionHtml escapes catalog text and inserts only KaTeX-generated markup for math.
    const problem = result.rows[0];
    return res.json({ ...problem, questionHtml: problem.image_is_statement ? escapeHtml(problem.question) : renderProblemMath(problem.question) });
  } catch (error) {
    console.error('Authorized problem view error:', error);
    return res.status(500).json({ error: 'Could not load problem' });
  }
});

// Public problem pages intentionally contain only a problem name and catalog
// metadata. Question statements, answers, source labels, and images stay out.
app.get('/api/public/problems/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid problem id' });
  try {
    const problem = await getPublicProblemMetadata(id);
    if (!problem) return res.status(404).json({ error: 'Problem not found' });
    if (problem.created_by != null && !(DEMO_MODE && problem.source === 'Fictional demo catalog')) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json({
      id: problem.id,
      name: publicProblemName(problem),
      year: problem.year,
      level: problem.level,
      round: problem.round,
      number: problem.problem_number,
      elo: problem.elo,
    });
  } catch (error) {
    console.error('Public problem metadata error:', error);
    res.status(500).json({ error: 'Could not load problem metadata' });
  }
});

// Only administrators can add images to the shared problem bank.
app.post('/api/upload', authenticateToken, (req, res, next) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator access required to upload problem images' });
  }
  next();
}, requireContentManager, upload.single('image'), async (req, res) => {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ error: 'No image file provided' });
  }
  if (!hasValidImageSignature(req.file.buffer, req.file.mimetype)) {
    return res.status(400).json({ error: 'Image content does not match its declared file type' });
  }
  const dataBase64 = req.file.buffer.toString('base64');
  const contentType = req.file.mimetype || 'image/png';
  const filename = req.file.originalname || `problem-${Date.now()}.png`;
  const createdBy = null;
  let client;
  try {
    await cleanupStaleUnreferencedUploads(pool);
    client = await pool.connect();
    await client.query('BEGIN');
    const result = await insertImageUpload(client, { data: dataBase64, filename, contentType, createdBy });
    await client.query('COMMIT');
    const id = result.rows[0].id;
    res.json({ url: '/uploads/db/' + id });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Upload save error:', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Failed to save image' });
  } finally {
    client?.release();
  }
});

async function canViewProblemImage(user, imageUrl) {
  if (user.role === 'admin' || user.role === 'teacher') {
    const { sql, params } = problemReadWhere(user);
    const catalogScope = shiftSqlParameters(sql, 1);
    const testScope = user.role === 'teacher' ? 'AND t.created_by = $2' : '';
    const linked = await pool.query(
      `SELECT 1 FROM problems p WHERE p.image_url = $1 AND ${catalogScope}
       UNION ALL
       SELECT 1 FROM test_problem_snapshots s JOIN tests t ON t.id = s.test_id
       WHERE s.image_url = $1 ${testScope}
       LIMIT 1`,
      [imageUrl, ...params]
    );
    return linked.rowCount > 0;
  }
  if (user.role !== 'student' || user.teacher_id == null) return false;
  const linked = await pool.query(
    `SELECT 1 FROM test_problem_snapshots s
     JOIN tests t ON t.id = s.test_id
     JOIN test_roster r ON r.test_id = t.id AND r.student_id = $2
     LEFT JOIN test_sessions ts ON ts.test_id = t.id AND ts.student_id = $2
     LEFT JOIN test_attempts ta ON ta.test_id = t.id AND ta.student_id = $2
     WHERE s.image_url = $1 AND t.created_by = $3
       AND ((ts.submitted_at IS NULL AND ts.is_paused = false
             AND ts.last_activity_at >= CURRENT_TIMESTAMP - INTERVAL '30 seconds'
             AND ts.expires_at + INTERVAL '30 seconds' >= CURRENT_TIMESTAMP
             AND t.deadline_at > clock_timestamp())
         OR ta.id IS NOT NULL)
     LIMIT 1`,
    [imageUrl, user.id, user.teacher_id]
  );
  return linked.rowCount > 0;
}

// Serve DB-stored image
app.get('/api/uploads/db/:id', authenticateToken, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(400).send('Bad request');
  try {
    if (!(await canViewProblemImage(req.user, '/uploads/db/' + id))) {
      return res.status(403).send('This image is not part of content you can access');
    }
    const result = await pool.query('SELECT data, content_type FROM uploads WHERE id = $1', [id]);
    if (result.rows.length === 0) return res.status(404).send('Not found');
    const row = result.rows[0];
    const buf = Buffer.from(row.data, 'base64');
    if (!hasValidImageSignature(buf, row.content_type)) return res.status(415).send('Unsupported media type');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', row.content_type);
    res.send(buf);
  } catch (err) {
    console.error('Upload serve error:', err);
    res.status(500).send('Server error');
  }
});

// Serve file on disk (legacy / local)
app.get('/api/uploads/:filename', authenticateToken, async (req, res) => {
  const filename = path.basename(req.params.filename);
  if (!filename || filename !== req.params.filename || filename.includes('..')) {
    return res.status(400).send('Bad request');
  }
  const filepath = path.join(uploadsDir, filename);
  if (!fs.existsSync(filepath)) {
    return res.status(404).send('Not found');
  }

  try {
    const imageUrl = '/uploads/' + filename;
    if (req.user.role !== 'admin' && !(await canViewProblemImage(req.user, imageUrl))) {
      return res.status(403).send('This image is not part of content you can access');
    }
    res.setHeader('Cache-Control', 'private, no-store');
    return res.sendFile(filepath);
  } catch (error) {
    console.error('Legacy upload access check failed:', error);
    return res.status(500).send('Could not load image');
  }
});

// Only administrators can add problems to the shared problem bank.
app.post('/api/problems', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator access required to add problems' });
  }
  let client;
  try {
    const { question, answer, source, metadata, imageUrl, imageAlt, rights, answerFormat, answerDecimals } = readCatalogProblem(req.body || {});
    client = await pool.connect();
    await client.query('BEGIN');
    const fid = await validateProblemFolder(client, req.user, req.body.folder_id);
    if (imageUrl && !(await canAttachImageUpload(client, imageUrl))) {
      throw validationError(400, 'Upload the problem image before saving.', 'IMAGE_UPLOAD_REQUIRED');
    }
    const result = await client.query(
      `INSERT INTO problems (question, answer, topic, image_url, image_alt, source, folder_id,
                             year, level, round, problem_number, answer_format, answer_decimals,
                             rights_basis, rights_reference, rights_reviewed_by, rights_reviewed_at)
       VALUES ($1, $2, '', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
               CASE WHEN $15::int IS NOT NULL THEN clock_timestamp() END)
       RETURNING *`,
      [question, answer, imageUrl, imageAlt, source, fid, metadata.year, metadata.level, metadata.round,
        metadata.problemNumber, answerFormat, answerDecimals, rights?.basis, rights?.reference, rights ? req.user.id : null]
    );
    const withMeta = await attachFolder(result.rows[0], client);
    await client.query('COMMIT');
    res.json(withMeta);
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (!error.status || error.status >= 500) console.error('Create problem error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Server error', code: error.status ? error.code : undefined });
  } finally {
    client?.release();
  }
});

// Bulk move and bulk delete
app.put('/api/problems/bulk-move', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Access denied' });
  }
  const { ids, folder_id: folderId } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids must be a non-empty array' });
  }
  const validIds = ids.map(id => parseInt(id, 10)).filter(n => Number.isInteger(n) && n > 0);
  if (validIds.length === 0) {
    return res.status(400).json({ error: 'No valid problem ids' });
  }
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const fid = await validateProblemFolder(client, req.user, folderId);
    const { sql, params } = problemWriteWhere(req.user);
    const problemCond = sql.replace(/p\./g, '').replace(/\$1/g, params.length ? '$3' : '$1');
    const result = await client.query(
      `UPDATE problems SET folder_id = $1 WHERE id = ANY($2) AND ${problemCond} RETURNING id`,
      [fid, validIds, ...params]
    );
    await client.query('COMMIT');
    res.json({ updated: result.rowCount });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Bulk move error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Server error' });
  } finally {
    client?.release();
  }
});

app.delete('/api/problems/bulk', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Access denied' });
  }
  const ids = req.body?.ids ?? req.query?.ids;
  const idArray = Array.isArray(ids) ? ids : (typeof ids === 'string' ? ids.split(',').map(s => s.trim()) : []);
  if (idArray.length === 0) {
    return res.status(400).json({ error: 'ids must be a non-empty array' });
  }
  const validIds = idArray.map(id => parseInt(id, 10)).filter(n => Number.isInteger(n) && n > 0);
  if (validIds.length === 0) {
    return res.status(400).json({ error: 'No valid problem ids' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { sql, params } = problemWriteWhere(req.user);
    const sqlBump = params.length ? sql.replace(/\$1/g, '$2') : sql;
    const del = await client.query(
      `DELETE FROM problems WHERE id = ANY($1) AND ${sqlBump} RETURNING id, image_url`,
      [validIds, ...params]
    );
    await deleteUnreferencedImageUploads(client, del.rows.map((row) => row.image_url), req.user.role === 'teacher' ? req.user.id : null);
    await client.query('COMMIT');
    res.json({ deleted: del.rowCount });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.constraint === 'test_problem_snapshots_problem_id_fkey') {
      return res.status(409).json({ error: 'Some selected problems are used in tests and cannot be deleted. Deselect them and try again.' });
    }
    console.error('Bulk delete error:', error);
    res.status(500).json({ error: error.message || 'Server error' });
  } finally {
    client.release();
  }
});

// Update problem (admin all; teacher own only)
app.put('/api/problems/:id', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Access denied' });
  }
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) return res.status(400).json({ error: 'Invalid problem id' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const body = req.body || {};
    const fid = await validateProblemFolder(client, req.user, body.folder_id);
    const { sql, params } = problemWriteWhere(req.user);
    const selected = await client.query(
      `SELECT * FROM problems WHERE id = $1 AND ${shiftSqlParameters(sql, 1)} FOR UPDATE`,
      [id, ...params]
    );
    const current = selected.rows[0];
    if (!current) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Problem not found' });
    }
    const { question, answer, source, metadata, imageUrl, imageAlt, imageChanged, rights, answerFormat, answerDecimals } = readCatalogProblem(body, current);
    if (rights && req.user.role !== 'admin') throw validationError(403, 'An administrator must approve catalog rights.');
    if (imageChanged && imageUrl && (req.user.role !== 'admin' || !(await canAttachImageUpload(client, imageUrl)))) {
      throw validationError(400, 'An administrator must upload the problem image before saving.', 'IMAGE_UPLOAD_REQUIRED');
    }
    const result = await client.query(
      `UPDATE problems SET question = $1, answer = $2, image_url = $3, image_alt = $4, source = $5,
             image_is_statement = image_is_statement AND image_url IS NOT DISTINCT FROM $3::text,
             folder_id = COALESCE($6, folder_id), year = $7, level = $8, round = $9,
             problem_number = COALESCE($10, problem_number), answer_format = $11, answer_decimals = $12,
             rights_basis = COALESCE($13, rights_basis),
             rights_reference = CASE WHEN $13::text IS NOT NULL THEN $14 ELSE rights_reference END,
             rights_reviewed_by = COALESCE($15, rights_reviewed_by),
             rights_reviewed_at = CASE WHEN $15::int IS NOT NULL THEN clock_timestamp() ELSE rights_reviewed_at END
       WHERE id = $16 RETURNING *`,
      [question, answer, imageUrl, imageAlt, source, fid, metadata.year, metadata.level, metadata.round,
        metadata.problemNumber, answerFormat, answerDecimals, rights?.basis, rights?.reference, rights ? req.user.id : null, id]
    );
    const problem = req.user.role === 'admin' ? result.rows[0] : publicCatalogFields(result.rows[0]);
    const withMeta = await attachFolder(problem, client);
    await client.query('COMMIT');
    res.json(withMeta);
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (!error.status || error.status >= 500) console.error('Update problem error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Server error', code: error.status ? error.code : undefined });
  } finally {
    client?.release();
  }
});

// Delete problem (admin + teacher, own/public only)
app.delete('/api/problems/:id', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Access denied' });
  }
  const id = parseInt(req.params.id, 10);
  if (Number.isNaN(id)) {
    return res.status(400).json({ error: 'Invalid problem id' });
  }
  const { sql, params } = problemWriteWhere(req.user);
  const sqlBump = params.length ? sql.replace(/\$1/g, '$2') : sql;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const del = await client.query(
      `DELETE FROM problems WHERE id = $1 AND ${sqlBump} RETURNING id, image_url`,
      [id, ...params]
    );
    if (del.rowCount > 0) {
      await deleteUnreferencedImageUploads(client, del.rows.map((row) => row.image_url), req.user.role === 'teacher' ? req.user.id : null);
    }
    await client.query('COMMIT');
    if (del.rowCount === 0) {
      return res.status(404).json({ error: 'Problem not found' });
    }
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.constraint === 'test_problem_snapshots_problem_id_fkey') {
      return res.status(409).json({ error: 'This problem is used in a test and cannot be deleted.' });
    }
    console.error('Delete problem error:', error);
    res.status(500).json({ error: error.message || 'Server error' });
  } finally {
    client.release();
  }
});

// Get all tests (students see only their teacher's tests; teachers see only their own)
const reviewOpen = `(t.deadline_at + ${TEST_SUBMIT_GRACE} < statement_timestamp() OR (
  EXISTS (SELECT 1 FROM test_roster WHERE test_id = t.id)
  AND NOT EXISTS (
    SELECT 1 FROM test_roster r
    WHERE r.test_id = t.id AND NOT EXISTS (
      SELECT 1 FROM test_attempts a WHERE a.test_id = r.test_id AND a.student_id = r.student_id
    )
  )
))`;
const matchingSolution = `worked.problem_id = s.problem_id AND worked.problem_version =
  problem_solution_version(s.question, s.answer, s.image_url, s.source, s.image_alt)`;
const solutionCount = `(SELECT COUNT(*)::int FROM test_problem_snapshots s
  JOIN problem_solutions worked ON ${matchingSolution}
  WHERE s.test_id = t.id AND s.problem_id = ANY(t.problem_ids))`;

function testSummary({ solutions_link: _legacyLink, ...test }) {
  return test;
}

app.get('/api/tests', authenticateToken, async (req, res) => {
  try {
    if (req.user.role === 'student') {
      const userRow = await pool.query('SELECT teacher_id FROM users WHERE id = $1', [req.user.id]);
      const teacherId = userRow.rows[0]?.teacher_id;
      if (teacherId == null) {
        return res.json([]);
      }
      const result = await pool.query(
        `SELECT t.id, t.name, t.problem_ids, t.due_date, t.due_time_zone, t.deadline_at, t.time_limit, t.created_by,
                t.test_type, t.target_sequence_id, t.target_stage, t.created_at, t.contest_format,
                t.deadline_at <= statement_timestamp() AS assignment_closed,
                (ts.test_id IS NOT NULL) AS has_session,
                COALESCE(ts.is_paused, false) AS session_paused,
                COALESCE(ts.resume_approved, false) AS resume_approved,
                (ts.test_id IS NOT NULL AND timing.interrupted) AS session_interrupted,
                remaining.ms AS session_remaining_ms,
                COALESCE(remaining.ms <= 0, false) AS session_expired,
                (COALESCE(remaining.ms > 0, false) AND ($3 OR COALESCE(ts.resume_approved, false))) AS resume_available,
                CASE WHEN t.target_sequence_id IS NOT NULL AND t.target_stage > 1 THEN EXISTS (
                  SELECT 1
                  FROM tests previous_stage
                  WHERE previous_stage.target_sequence_id = t.target_sequence_id
                    AND previous_stage.target_stage < t.target_stage
                    AND NOT EXISTS (
                      SELECT 1 FROM test_attempts completed
                      WHERE completed.test_id = previous_stage.id AND completed.student_id = $2
                    )
                ) ELSE false END AS sequence_locked
         FROM test_roster roster JOIN tests t ON t.id = roster.test_id
         LEFT JOIN test_sessions ts ON ts.test_id = t.id AND ts.student_id = $2
         CROSS JOIN LATERAL (
           SELECT ts.is_paused OR ts.last_activity_at < statement_timestamp() - INTERVAL '30 seconds' AS interrupted
         ) timing
         CROSS JOIN LATERAL (
           SELECT CASE WHEN ts.test_id IS NOT NULL THEN GREATEST(0, LEAST(
             FLOOR(EXTRACT(EPOCH FROM (t.deadline_at - statement_timestamp())) * 1000)::bigint,
             CASE WHEN timing.interrupted THEN ts.remaining_ms
               ELSE FLOOR(EXTRACT(EPOCH FROM (ts.expires_at - statement_timestamp())) * 1000)::bigint
             END
           )) END AS ms
         ) remaining
         WHERE t.created_by = $1 AND roster.student_id = $2
         ORDER BY t.created_at DESC, t.target_stage ASC NULLS FIRST`,
        [teacherId, req.user.id, DEMO_MODE]
      );
      return res.json(result.rows);
    }
    if (req.user.role === 'teacher') {
      const result = await pool.query(
        `SELECT t.*, (SELECT COUNT(*)::int FROM test_roster r WHERE r.test_id = t.id) AS assigned_student_count,
                t.solutions_posted AND ${reviewOpen} AS solutions_visible,
                COALESCE(t.answers_released, false) AND ${reviewOpen} AS answers_visible,
                CARDINALITY(t.problem_ids) AS problem_count, ${solutionCount} AS solution_count
         FROM tests t WHERE t.created_by = $1 ORDER BY t.created_at DESC, t.target_stage ASC NULLS FIRST`,
        [req.user.id]
      );
      return res.json(result.rows.map(testSummary));
    }
    const result = await pool.query('SELECT * FROM tests ORDER BY created_at DESC, target_stage ASC NULLS FIRST');
    res.json(result.rows.map(testSummary));
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

async function hasIncompletePreviousTargetStage(client, test, studentId) {
  if (!test.target_sequence_id || !test.target_stage || test.target_stage <= 1) return false;
  const result = await client.query(
    `SELECT 1
     FROM tests previous_stage
     WHERE previous_stage.target_sequence_id = $1
       AND previous_stage.target_stage < $2
       AND NOT EXISTS (
         SELECT 1 FROM test_attempts completed
         WHERE completed.test_id = previous_stage.id AND completed.student_id = $3
       )
     LIMIT 1`,
    [test.target_sequence_id, test.target_stage, studentId]
  );
  return result.rowCount > 0;
}

function validateAnswerPatch(input, problemIds) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Answers must be an object keyed by problem id' };
  }
  const allowedIds = new Set((problemIds || []).map(Number));
  const patch = {};
  for (const [key, value] of Object.entries(input)) {
    const problemId = Number(key);
    if (!Number.isSafeInteger(problemId) || !allowedIds.has(problemId)) {
      return { error: 'An answer references a problem outside this test' };
    }
    if (typeof value !== 'string' || value.length > 256) {
      return { error: 'Each answer must be text no longer than 256 characters' };
    }
    patch[problemId] = value;
  }
  return { patch };
}

async function studentCanAccessTest(client, test, studentId) {
  const result = await client.query(
    `SELECT 1 FROM test_roster r JOIN users u ON u.id = r.student_id
     WHERE r.test_id = $1 AND u.id = $2 AND u.teacher_id = $3 AND u.role = 'student' AND u.is_active`,
    [test.id, studentId, test.created_by]
  );
  return result.rowCount > 0;
}

function assignmentClosed(res) {
  return res.status(410).json({ code: 'ASSIGNMENT_CLOSED', error: 'The assignment deadline has passed.' });
}

function invalidSessionRevision(revision) {
  return revision != null && (!Number.isSafeInteger(revision) || revision < 0);
}

function sessionReplaced(res) {
  return res.status(409).json({ code: 'SESSION_REPLACED', error: 'This test was reopened. Return to your dashboard to continue.' });
}

// Create test (teacher only)
app.post('/api/tests', authenticateToken, async (req, res) => {
  if (req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Teacher access required' });
  }
  
  try {
    const { name, problemIds: requestedProblemIds, dueDate, dueTimeZone = 'UTC', timeLimit, testType, randomCriteria,
      studentIds, contestFormat = false, freezeProblemElos = false } = req.body;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 200) {
      return res.status(400).json({ error: 'Test name is required and must be at most 200 characters' });
    }
    const dateMatch = typeof dueDate === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(dueDate) : null;
    if (dateMatch) {
      const year = Number(dateMatch[1]);
      const month = Number(dateMatch[2]);
      const day = Number(dateMatch[3]);
      const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const daysPerMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysPerMonth[month - 1]) {
        return res.status(400).json({ error: 'dueDate must be a real date in YYYY-MM-DD format' });
      }
    } else {
      return res.status(400).json({ error: 'dueDate must be a real date in YYYY-MM-DD format' });
    }
    if (typeof dueTimeZone !== 'string' || dueTimeZone.length > 64) {
      return res.status(400).json({ error: 'Choose a valid time zone for the due date.' });
    }
    const deadline = await pool.query(
      `SELECT (($1::date + 1)::timestamp AT TIME ZONE name) > clock_timestamp() AS is_open
       FROM pg_timezone_names WHERE name = $2`,
      [dueDate, dueTimeZone]
    );
    if (!deadline.rowCount) {
      return res.status(400).json({ error: 'Choose a valid time zone for the due date.' });
    }
    if (!deadline.rows[0].is_open) {
      return res.status(400).json({ error: 'Choose a due date that has not passed.' });
    }
    const timeLimitMinutes = typeof timeLimit === 'number' ? timeLimit : Number(timeLimit);
    if (!Number.isInteger(timeLimitMinutes) || timeLimitMinutes < 1 || timeLimitMinutes > 240) {
      return res.status(400).json({ error: 'timeLimit must be an integer between 1 and 240 minutes' });
    }
    if (typeof contestFormat !== 'boolean' || (testType != null && !['sprint', 'target'].includes(testType))) {
      return res.status(400).json({ error: 'Choose a supported practice format.' });
    }
    if (studentIds !== undefined && (DEMO_MODE || !Array.isArray(studentIds) || studentIds.length === 0
      || !studentIds.every(id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647)
      || new Set(studentIds).size !== studentIds.length)) {
      return res.status(400).json({ error: 'Choose one or more active students from your roster.' });
    }
    const randomMode = randomCriteria != null;
    if ((randomMode && requestedProblemIds !== undefined) || typeof freezeProblemElos !== 'boolean') {
      return res.status(400).json({ error: 'Send either the selected problems or random selection criteria.' });
    }
    if (randomMode && (typeof randomCriteria !== 'object' || Array.isArray(randomCriteria))) {
      return res.status(400).json({ error: 'randomCriteria must be an object' });
    }
    let problemIds = requestedProblemIds;
    const type = testType === 'target' ? 'target' : 'sprint';
    const requiredCount = type === 'target' ? 8 : 30;
    const requiredMinutes = type === 'target' ? 6 : 40;
    if (contestFormat && timeLimitMinutes !== requiredMinutes) {
      return res.status(400).json({ error: `This practice format requires ${requiredMinutes} minutes${type === 'target' ? ' per pair' : ''}.` });
    }
    if (randomMode) {
      const asWholeNumber = (value) => {
        if (typeof value === 'number') return Number.isInteger(value) ? value : NaN;
        if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
        return NaN;
      };
      const count = asWholeNumber(randomCriteria.count);
      if (!Number.isInteger(count) || count < 1 || count > 200 || (type === 'target' && count !== 8)) {
        return res.status(400).json({ error: type === 'target' ? 'Target tests require exactly 8 problems' : 'Random Sprint tests require 1 to 200 problems' });
      }
      if (contestFormat && count !== requiredCount) {
        return res.status(400).json({ error: `This practice format requires ${requiredCount} problems.` });
      }
      const criteria = [];
      const params = [req.user.id];
      const addNumber = (field, column, minimum, maximum) => {
        const raw = randomCriteria[field];
        if (raw == null || raw === '') return;
        const value = asWholeNumber(raw);
        if (!Number.isInteger(value) || value < minimum || value > maximum) {
          throw validationError(400, `${field} must be a whole number from ${minimum} to ${maximum}`);
        }
        params.push(value);
        criteria.push(`${column} = $${params.length}`);
      };
      const addText = (field, column) => {
        const raw = randomCriteria[field];
        if (raw == null || raw === '') return;
        if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 50) {
          throw validationError(400, `${field} must be text of at most 50 characters`);
        }
        params.push(raw.trim());
        criteria.push(`${column} = $${params.length}`);
      };
      addNumber('year', 'year', 1900, 2100);
      addText('level', 'level');
      addText('round', 'round');
      criteria.push("(image_url IS NULL OR NULLIF(btrim(image_alt), '') IS NOT NULL)");
      if (randomCriteria.minElo != null && randomCriteria.minElo !== '') {
        const value = asWholeNumber(randomCriteria.minElo);
        if (!Number.isInteger(value) || value < 0 || value > 3000) throw validationError(400, 'minElo must be a whole number from 0 to 3000');
        params.push(value); criteria.push(`elo >= $${params.length}`);
      }
      if (randomCriteria.maxElo != null && randomCriteria.maxElo !== '') {
        const value = asWholeNumber(randomCriteria.maxElo);
        if (!Number.isInteger(value) || value < 0 || value > 3000) throw validationError(400, 'maxElo must be a whole number from 0 to 3000');
        params.push(value); criteria.push(`elo <= $${params.length}`);
      }
      if (randomCriteria.minElo != null && randomCriteria.minElo !== '' && randomCriteria.maxElo != null && randomCriteria.maxElo !== '' && Number(randomCriteria.minElo) > Number(randomCriteria.maxElo)) {
        return res.status(400).json({ error: 'Minimum Elo must be less than or equal to maximum Elo' });
      }
      const problemVisibility = DEMO_MODE
        ? 'created_by = $1 AND source = \'Fictional demo catalog\''
        : '(created_by IS NULL OR created_by = $1)';
      const candidates = await pool.query(
        `SELECT id FROM problems WHERE archived_at IS NULL AND ${problemVisibility}${criteria.length ? ` AND ${criteria.join(' AND ')}` : ''} ORDER BY RANDOM() LIMIT $${params.length + 1}`,
        [...params, count]
      );
      if (candidates.rowCount < count) {
        return res.status(400).json({ error: `Only ${candidates.rowCount} accessible problems match those filters; ${count} are required.` });
      }
      problemIds = candidates.rows.map(problem => problem.id);
    } else {
      if (!Array.isArray(problemIds) || problemIds.length === 0 || problemIds.length > 200) {
        return res.status(400).json({ error: 'problemIds must contain between 1 and 200 problem ids' });
      }
    }
    if (type === 'target' && problemIds.length !== 8) {
      return res.status(400).json({ error: 'Target tests require exactly 8 problems' });
    }
    if (contestFormat && problemIds.length !== requiredCount) {
      return res.status(400).json({ error: `This practice format requires ${requiredCount} problems.` });
    }
    if (!problemIds.every((id) => Number.isSafeInteger(id) && id > 0 && id <= 2147483647) || new Set(problemIds).size !== problemIds.length) {
      return res.status(400).json({ error: 'problemIds must be unique positive integer ids' });
    }
    const problemVisibility = DEMO_MODE
      ? 'created_by = $2 AND source = \'Fictional demo catalog\''
      : '(created_by IS NULL OR created_by = $2)';
    // Sprint tests may use any number of problems up to the request limit.
    // Target tests remain fixed at eight to match the contest format. Problem
    // source metadata is informational; it does not restrict test type.

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (DEMO_MODE) {
        // Serialize quota checks with inserts across replicas and restarts.
        // Keep lock order consistent: global cap first, then teacher window.
        await client.query('SELECT pg_advisory_xact_lock(20261030, 1)');
        await client.query('SELECT pg_advisory_xact_lock(20261031, $1)', [req.user.id]);
        const quota = await client.query(
          `SELECT COUNT(*) FILTER (
                    WHERE target_sequence_id IS NULL OR target_stage = 1
                  )::int AS total_tests,
                  COUNT(*) FILTER (
                    WHERE created_by = $1
                      AND created_at >= CURRENT_TIMESTAMP - INTERVAL '1 hour'
                      AND (target_sequence_id IS NULL OR target_stage = 1)
                  )::int AS teacher_recent_tests
           FROM tests`,
          [req.user.id]
        );
        if (quota.rows[0].total_tests >= 250) {
          await client.query('ROLLBACK');
          return res.status(429).json({
            error: 'The shared demo has reached its 250-test limit. Existing tests remain available; demo data is not automatically reset.'
          });
        }
        if (quota.rows[0].teacher_recent_tests >= 5) {
          await client.query('ROLLBACK');
          return res.status(429).json({
            error: 'The demo teacher has created 5 tests in the past hour. Please try again after the hourly limit resets.'
          });
        }
      }
      // Keep catalog edits and deletions from racing assignment creation.
      const accessible = await client.query(
        `SELECT id, elo, image_url, image_alt FROM problems
         WHERE id = ANY($1::int[]) AND archived_at IS NULL AND ${problemVisibility}
         ORDER BY id FOR SHARE`,
        [problemIds, req.user.id]
      );
      if (accessible.rowCount !== problemIds.length) {
        throw validationError(400, 'Every problem must be available in your problem bank.');
      }
      if (accessible.rows.some(problem => problem.image_url && !problem.image_alt?.trim())) {
        throw validationError(400, 'Ask a catalog administrator to describe the images in the selected problems.');
      }
      const roster = await client.query(
        `SELECT id FROM users
         WHERE teacher_id = $1 AND role = 'student' AND is_active
           AND ($2::int[] IS NULL OR id = ANY($2))`,
        [req.user.id, studentIds ?? null]
      );
      if (roster.rowCount === 0 || (studentIds && roster.rowCount !== studentIds.length)) {
        throw validationError(400, 'Add or select active students before creating an assignment.');
      }
      const assignedStudents = roster.rows.map(student => student.id);
      const selectedProblemElos = randomMode || freezeProblemElos
        ? Object.fromEntries(accessible.rows.map(problem => [problem.id, problem.elo]))
        : null;
      const targetSequenceId = type === 'target' ? randomUUID() : null;
      const stageCount = type === 'target' ? 4 : 1;
      const createdTests = [];
      for (let stageIndex = 0; stageIndex < stageCount; stageIndex += 1) {
        const stageProblemIds = type === 'target'
          ? problemIds.slice(stageIndex * 2, (stageIndex + 1) * 2)
          : problemIds;
        const stageEloSnapshot = selectedProblemElos
          ? Object.fromEntries(stageProblemIds.map(id => [id, selectedProblemElos[id]]))
          : null;
        const result = await client.query(
          `INSERT INTO tests (
             name, problem_ids, due_date, time_limit, created_by, test_type, problem_elo_snapshot,
             target_sequence_id, target_stage, due_time_zone, roster_frozen, contest_format
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, $11) RETURNING *`,
          [
            name.trim(), stageProblemIds, dueDate, timeLimitMinutes, req.user.id, type,
            stageEloSnapshot, targetSequenceId, type === 'target' ? stageIndex + 1 : null, dueTimeZone, contestFormat,
          ]
        );
        const createdTest = result.rows[0];
        await snapshotTestProblems(client, createdTest.id, stageProblemIds);
        await client.query('INSERT INTO test_roster (test_id, student_id) SELECT $1, UNNEST($2::int[])', [createdTest.id, assignedStudents]);
        createdTests.push(testSummary({ ...createdTest, assigned_student_count: assignedStudents.length }));
      }
      await client.query('COMMIT');
      res.status(201).json(type === 'target'
        ? { target_sequence_id: targetSequenceId, tests: createdTests }
        : createdTests[0]);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error('Create test error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Delete a teacher-owned test and all associated attempt/session data. Shared
// Elo history and the current user/problem ratings are intentionally retained.
app.delete('/api/tests/:id', authenticateToken, async (req, res) => {
  if (DEMO_MODE) return res.status(403).json({ error: 'Test deletion is disabled on the fictional demo preview.' });
  if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Teacher access required' });
  const testId = Number(req.params.id);
  if (!Number.isSafeInteger(testId) || testId < 1) return res.status(400).json({ error: 'Invalid test id' });

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const selected = await client.query(
      'SELECT id, target_sequence_id FROM tests WHERE id = $1 AND created_by = $2',
      [testId, req.user.id]
    );
    const test = selected.rows[0];
    if (!test) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Test not found' });
    }

    const relatedIds = test.target_sequence_id
      ? await client.query(
        'SELECT id FROM tests WHERE target_sequence_id = $1 AND created_by = $2 ORDER BY id',
        [test.target_sequence_id, req.user.id]
      )
      : { rows: [{ id: test.id }] };
    const testIds = relatedIds.rows.map(row => Number(row.id));

    // Use the same lock as submission so a finishing attempt cannot race the
    // deletion and recreate an orphaned analytics row.
    for (const id of testIds) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('test-submit'), hashtext($1::text))", [id]);
    }
    const locked = await client.query(
      'SELECT id FROM tests WHERE id = ANY($1::int[]) AND created_by = $2 ORDER BY id FOR UPDATE',
      [testIds, req.user.id]
    );
    const lockedIds = locked.rows.map(row => Number(row.id));
    if (lockedIds.length !== testIds.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'The test assignment changed. Refresh and try again.' });
    }

    await client.query('DELETE FROM test_attempts WHERE test_id = ANY($1::int[])', [lockedIds]);
    const deleted = await client.query(
      'DELETE FROM tests WHERE id = ANY($1::int[]) AND created_by = $2 RETURNING id',
      [lockedIds, req.user.id]
    );
    await client.query('COMMIT');
    res.json({
      deleted: true,
      deletedTestIds: deleted.rows.map(row => Number(row.id)),
      deletedCount: deleted.rowCount,
      deletedTargetAssignment: Boolean(test.target_sequence_id),
      eloHistoryPreserved: true
    });
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    if (!client) return res.status(503).json({ error: 'The database is temporarily unavailable. Please try again.' });
    console.error('Delete test error:', error);
    res.status(500).json({ error: 'Could not delete this test and its data' });
  } finally {
    client?.release();
  }
});

// Post or withdraw the worked solutions for a teacher-owned test.
app.put('/api/tests/:id', authenticateToken, async (req, res) => {
  if (DEMO_MODE) return res.status(403).json({ error: 'Test editing is disabled on the fictional demo preview.' });
  if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Teacher access required' });
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) return res.status(400).json({ error: 'Invalid test id' });
  const { solutions_posted: posted, answers_released: answersReleased } = req.body || {};
  if (typeof posted !== 'boolean' && typeof answersReleased !== 'boolean') {
    return res.status(400).json({ error: 'Choose whether to post solutions or release answers.' });
  }
  try {
    const result = await pool.query(
      `WITH owned AS MATERIALIZED (
         SELECT t.id, ${solutionCount} AS count FROM tests t WHERE t.id = $1 AND t.created_by = $2
       ), changed AS (
         UPDATE tests t SET solutions_posted = COALESCE($3, t.solutions_posted),
                            answers_released = COALESCE($4, t.answers_released)
         FROM owned
         WHERE t.id = owned.id AND (COALESCE($3, false) = false OR owned.count > 0)
         RETURNING t.solutions_posted, t.answers_released,
                   t.solutions_posted AND ${reviewOpen} AS solutions_visible,
                   COALESCE(t.answers_released, false) AND ${reviewOpen} AS answers_visible,
                   CARDINALITY(t.problem_ids) AS problem_count
       )
       SELECT owned.count AS solution_count, changed.* FROM owned LEFT JOIN changed ON true`,
      [id, req.user.id, typeof posted === 'boolean' ? posted : null, typeof answersReleased === 'boolean' ? answersReleased : null]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Test not found' });
    if (result.rows[0].solutions_posted === null) {
      return res.status(409).json({ error: 'No worked solutions are available for the problems on this test.' });
    }
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Update solution release error:', error);
    res.status(500).json({ error: 'Could not update solution posting.' });
  }
});

// Get student's test attempts
app.get('/api/attempts', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, test_id, student_id, score, total, completed_at, elo_before, elo_after
       FROM test_attempts WHERE student_id = $1 ORDER BY completed_at DESC`,
      [req.user.id]
    );
    const showElo = req.user.role !== 'student' || await studentCanViewOwnElo(pool, req.user.teacher_id);
    res.json(result.rows.map(attempt => studentAttemptSummary(attempt, showElo)));
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/me/practice-history.json', authenticateToken, async (req, res) => {
  if (DEMO_MODE || req.user.role !== 'student') return res.status(403).json({ error: 'Student access required.' });
  try {
    const showElo = await studentCanViewOwnElo(pool, req.user.teacher_id);
    const { rows: attempts } = await pool.query(
      `SELECT t.name AS assignment, t.test_type AS format, t.target_stage, a.score, a.total,
              a.completed_at, a.elo_before, a.elo_after
       FROM test_attempts a JOIN tests t ON t.id = a.test_id
       WHERE a.student_id = $1 ORDER BY a.completed_at DESC, a.id DESC`,
      [req.user.id]
    );
    return res.attachment('practice-history.json').json({
      username: req.user.username,
      attempts: attempts.map(({ elo_before, elo_after, ...attempt }) => ({
        ...attempt,
        ...(showElo && { elo_before, elo_after })
      }))
    });
  } catch (error) {
    console.error('Practice history export failed:', error);
    return res.status(500).json({ error: 'Could not export your practice history.' });
  }
});

// Get attempt details with answers/correct answers (when test complete: due passed or all submitted)
app.get('/api/attempts/:id/details', authenticateToken, async (req, res) => {
  if (DEMO_MODE && req.user.role !== 'student') {
    return res.status(403).json({ error: 'Student-level attempt details are disabled on the fictional demo preview.' });
  }
  try {
    const attemptId = parseInt(req.params.id, 10);
    if (Number.isNaN(attemptId)) return res.status(400).json({ error: 'Invalid attempt id' });
    const attemptRows = await pool.query(
      `SELECT ta.*, t.problem_ids, t.created_by, t.answers_released, t.solutions_posted,
              ${reviewOpen} AS review_open
       FROM test_attempts ta JOIN tests t ON t.id = ta.test_id WHERE ta.id = $1`,
      [attemptId]
    );
    const attempt = attemptRows.rows[0];
    if (!attempt) return res.status(404).json({ error: 'Attempt not found' });
    const isOwner = req.user.role === 'student' && attempt.student_id === req.user.id;
    const isTeacher = req.user.role === 'teacher' && attempt.created_by === req.user.id;
    if (!isOwner && !isTeacher) return res.status(403).json({ error: 'Access denied' });
    const showSolutions = isOwner && attempt.solutions_posted && attempt.review_open;
    const showAnswers = attempt.review_open && (showSolutions || attempt.answers_released === true || isTeacher);
    const answers = typeof attempt.answers === 'string' ? JSON.parse(attempt.answers) : (attempt.answers || {});
    const results = typeof attempt.results === 'string' ? JSON.parse(attempt.results) : (attempt.results || {});
    const problemIds = attempt.problem_ids || [];
    let problems = [];
    if (showAnswers && problemIds.length > 0) {
      const probsRows = await pool.query(
        `SELECT s.problem_id, s.question, s.answer, s.image_url, s.image_alt, s.image_is_statement,
                worked.solution, worked.origin AS solution_origin, worked.editorial_note,
                (SELECT jsonb_agg(jsonb_build_object('position', image.position, 'alt', image.alt) ORDER BY image.position)
                 FROM problem_solution_images image
                 WHERE image.problem_id = worked.problem_id AND image.problem_version = worked.problem_version) AS solution_images
         FROM test_problem_snapshots s
         LEFT JOIN problem_solutions worked ON $2 AND ${matchingSolution}
         WHERE s.test_id = $1`,
        [attempt.test_id, showSolutions]
      );
      const probMap = Object.fromEntries(probsRows.rows.map(p => [p.problem_id, p]));
      for (const pid of problemIds) {
        const p = probMap[pid];
        if (!p) continue;
        problems.push({
          problem_id: pid,
          question: p.question,
          image_url: p.image_url,
          image_alt: p.image_alt,
          image_is_statement: p.image_is_statement,
          student_answer: answers[pid] ?? '',
          correct: results[pid] === true,
          correct_answer: p.answer,
          ...(showSolutions && p.solution_origin && {
            solution: p.solution,
            solution_origin: p.solution_origin,
            ...(p.editorial_note && { solution_note: p.editorial_note }),
            solution_images: (p.solution_images || []).map(image => ({
              alt: image.alt, url: `/api/attempts/${attemptId}/solutions/${pid}/${image.position}`,
            })),
          })
        });
      }
    }
    const showElo = isTeacher || await studentCanViewOwnElo(pool, req.user.teacher_id);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      attempt: {
        id: attempt.id,
        test_id: attempt.test_id,
        score: attempt.score,
        total: attempt.total,
        ...(showElo && { elo_before: attempt.elo_before, elo_after: attempt.elo_after }),
        completed_at: attempt.completed_at,
        student_id: attempt.student_id
      },
      showAnswers,
      problems
    });
  } catch (error) {
    console.error('Attempt details error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Serve only the posted solution image for this student's own submitted problem.
app.get('/api/attempts/:id/solutions/:problemId/:position', authenticateToken, async (req, res) => {
  if (req.user.role !== 'student') return res.sendStatus(403);
  const attemptId = Number(req.params.id);
  const problemId = Number(req.params.problemId);
  const position = Number(req.params.position);
  const integerId = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
  if (!integerId(attemptId) || !integerId(problemId) || !Number.isInteger(position) || position < 0 || position > 5) {
    return res.sendStatus(400);
  }
  try {
    const { rows: [image] } = await pool.query(
      `SELECT image.data
       FROM test_attempts ta JOIN tests t ON t.id = ta.test_id
       JOIN test_problem_snapshots s ON s.test_id = ta.test_id AND s.problem_id = $2 AND s.problem_id = ANY(t.problem_ids)
       JOIN problem_solutions worked ON ${matchingSolution}
       JOIN problem_solution_images image ON image.problem_id = worked.problem_id
         AND image.problem_version = worked.problem_version AND image.position = $3
       WHERE ta.id = $1 AND ta.student_id = $4 AND t.solutions_posted AND ${reviewOpen}`,
      [attemptId, problemId, position, req.user.id]
    );
    if (!image) return res.sendStatus(404);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.type('png').send(image.data);
  } catch (error) {
    console.error('Solution image error:', error);
    return res.sendStatus(500);
  }
});

async function loadTestProblems(db, test, includeSource) {
  const problemIds = test.problem_ids || [];
  if (problemIds.length === 0) return [];
  const sourceColumn = includeSource ? ', s.source' : '';
  const result = await db.query(
    `SELECT s.problem_id AS id, s.question, s.image_url, s.image_alt, s.image_is_statement, s.answer_format,
            s.answer_decimals, s.answer_unit${sourceColumn}, p.folder_id, f.name AS folder_name
     FROM test_problem_snapshots s
     JOIN problems p ON p.id = s.problem_id
     LEFT JOIN folders f ON p.folder_id = f.id
     WHERE s.test_id = $1`,
    [test.id]
  );
  const problemMap = Object.fromEntries(result.rows.map(problem => [problem.id, problem]));
  return problemIds.map(id => problemMap[id]).filter(Boolean);
}

// Fetch an assigned question list after verifying the requester can view it.
app.get('/api/tests/:id/problems', authenticateToken, async (req, res) => {
  try {
    const testId = parseInt(req.params.id, 10);
    if (Number.isNaN(testId)) return res.status(400).json({ error: 'Invalid test id' });
    const testResult = await pool.query(
      'SELECT *, deadline_at <= clock_timestamp() AS assignment_closed FROM tests WHERE id = $1',
      [testId]
    );
    const test = testResult.rows[0];
    if (!test) return res.status(404).json({ error: 'Test not found' });
    if (req.user.role === 'student') {
      if (!(await studentCanAccessTest(pool, test, req.user.id))) {
        return res.status(403).json({ error: 'Access denied' });
      }
      if (test.assignment_closed) return assignmentClosed(res);
      if (await hasIncompletePreviousTargetStage(pool, test, req.user.id)) {
        return res.status(409).json({ error: 'Complete the previous Target stage before loading its questions.' });
      }
      const sessionResult = await pool.query(
        `SELECT submitted_at, is_paused, (last_activity_at < clock_timestamp() - INTERVAL '30 seconds') AS stale,
                expires_at + ${TEST_SUBMIT_GRACE} < clock_timestamp() AS expired
         FROM test_sessions WHERE test_id = $1 AND student_id = $2`,
        [testId, req.user.id]
      );
      const session = sessionResult.rows[0];
      if (!session) return res.status(409).json({ error: 'Start this test before loading its questions' });
      if (session.submitted_at) return res.status(400).json({ error: 'Test already submitted' });
      if (session.is_paused || session.stale) return res.status(409).json({
        error: DEMO_MODE ? 'Resume this test from your dashboard to load its questions.' : 'Ask your teacher to approve resuming this test before loading its questions.'
      });
      if (session.expired) {
        return res.status(410).json({ error: 'The test time limit has passed' });
      }
    } else if (req.user.role === 'teacher' && test.created_by !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    } else if (req.user.role !== 'teacher' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied' });
    }
    res.json(await loadTestProblems(pool, test, req.user.role !== 'student'));
  } catch (error) {
    console.error('Get test problems error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Deliver only the sanitized, question-pages-only PDF for this specific test.
// Unlike the image upload route, this endpoint authorizes against the test and
// active student session on every request (including PDF byte-range requests).
app.get('/api/tests/:id/pdf', authenticateToken, async (req, res) => {
  if (DEMO_MODE) return res.status(404).send('PDF delivery is disabled on the fictional demo preview');
  const testId = Number(req.params.id);
  if (!Number.isSafeInteger(testId) || testId < 1) return res.status(400).send('Invalid test id');
  try {
    const result = await pool.query(
      `SELECT t.id, t.created_by, t.source_document_id, t.target_sequence_id, t.target_stage, d.student_data
       FROM tests t
       JOIN source_documents d ON d.id = t.source_document_id
       WHERE t.id = $1 AND d.rights_confirmed = true AND d.created_by = t.created_by`,
      [testId]
    );
    const test = result.rows[0];
    if (!test) return res.status(404).send('PDF not found');

    if (req.user.role === 'teacher') {
      if (req.user.id !== test.created_by) return res.status(403).send('Forbidden');
    } else if (req.user.role === 'student') {
      const student = await pool.query('SELECT teacher_id FROM users WHERE id = $1', [req.user.id]);
      if (student.rows[0]?.teacher_id !== test.created_by) return res.status(403).send('Forbidden');
      if (await hasIncompletePreviousTargetStage(pool, test, req.user.id)) {
        return res.status(409).send('Complete the previous Target stage before opening its PDF');
      }
      const sessionResult = await pool.query(
        `SELECT submitted_at, is_paused, (last_activity_at < clock_timestamp() - INTERVAL '30 seconds') AS stale,
                expires_at + INTERVAL '30 seconds' < CURRENT_TIMESTAMP AS expired
         FROM test_sessions WHERE test_id = $1 AND student_id = $2`,
        [testId, req.user.id]
      );
      const session = sessionResult.rows[0];
      if (!session) return res.status(409).send('Start this test before opening its PDF');
      if (session.submitted_at) return res.status(403).send('Test already submitted');
      if (session.is_paused || session.stale) return res.status(409).send('Ask your teacher to approve resuming this test before opening its PDF');
      if (session.expired) return res.status(410).send('Test session expired');
    } else {
      return res.status(403).send('Forbidden');
    }

    const pdf = Buffer.isBuffer(test.student_data) ? test.student_data : Buffer.from(test.student_data);
    const total = pdf.length;
    if (!total) return res.status(404).send('PDF not found');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="test-source.pdf"');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Accept-Ranges', 'bytes');
    const rangeHeader = req.get('range');
    if (!rangeHeader) {
      res.setHeader('Content-Length', String(total));
      return res.status(200).send(pdf);
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || (!match[1] && !match[2])) {
      res.setHeader('Content-Range', `bytes */${total}`);
      return res.status(416).end();
    }
    let start;
    let end;
    if (!match[1]) {
      const suffixLength = Number(match[2]);
      if (!Number.isSafeInteger(suffixLength) || suffixLength < 1) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.status(416).end();
      }
      start = Math.max(0, total - suffixLength);
      end = total - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Number(match[2]) : total - 1;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= total || end < start) {
      res.setHeader('Content-Range', `bytes */${total}`);
      return res.status(416).end();
    }
    end = Math.min(end, total - 1);
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', String(end - start + 1));
    return res.end(pdf.subarray(start, end + 1));
  } catch (error) {
    console.error('Test PDF serve error:', error);
    res.status(500).send('Unable to load PDF');
  }
});

// Persist private student drafts and keep a server-side time checkpoint. The
// draft is returned only to its student on start; teachers receive time/status
// metadata through the analytics session routes below.
// Session routes lock the test key against deletion while allowing submission
// to write its Elo snapshot without waiting on another session's test lock.
app.put('/api/tests/:id/progress', authenticateToken, async (req, res) => {
  if (req.user.role !== 'student') return res.status(403).json({ error: 'Student access required' });
  const testId = Number(req.params.id);
  if (!Number.isSafeInteger(testId) || testId < 1) return res.status(400).json({ error: 'Invalid test id' });
  const sessionRevision = req.body?.sessionRevision;
  if (invalidSessionRevision(sessionRevision)) return res.status(400).json({ error: 'Invalid test session revision' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const testResult = await client.query(
      'SELECT id, created_by, problem_ids, target_sequence_id, target_stage, deadline_at FROM tests WHERE id = $1 FOR KEY SHARE',
      [testId]
    );
    const test = testResult.rows[0];
    if (!test) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Test not found' }); }
    if (!(await studentCanAccessTest(client, test, req.user.id))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'You can only save answers for tests assigned by your teacher' });
    }
    if (await hasIncompletePreviousTargetStage(client, test, req.user.id)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Complete the previous Target stage before saving answers here.' });
    }
    const validation = validateAnswerPatch(req.body?.answers ?? {}, test.problem_ids);
    if (validation.error) { await client.query('ROLLBACK'); return res.status(400).json({ error: validation.error }); }
    const sessionResult = await client.query(
      `SELECT submitted_at, is_paused, session_revision, last_activity_at < clock_timestamp() - INTERVAL '30 seconds' AS stale,
              $3::timestamptz <= clock_timestamp() AS assignment_closed,
              expires_at + ${TEST_SUBMIT_GRACE} < clock_timestamp() AS expired
       FROM test_sessions WHERE test_id = $1 AND student_id = $2 FOR UPDATE`,
      [testId, req.user.id, test.deadline_at]
    );
    const session = sessionResult.rows[0];
    if (!session) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Start this test before saving answers' }); }
    if (sessionRevision != null && session.session_revision !== sessionRevision) {
      await client.query('ROLLBACK');
      return sessionReplaced(res);
    }
    if (session.submitted_at) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Test already submitted' }); }
    if (session.assignment_closed) { await client.query('ROLLBACK'); return assignmentClosed(res); }
    if (session.is_paused || session.stale) {
      await client.query('ROLLBACK');
      return res.status(409).json(DEMO_MODE
        ? { code: 'RESUME_REQUIRED', error: 'This test is paused. Resume it from your dashboard.' }
        : { code: 'TEACHER_APPROVAL_REQUIRED', error: 'This test is paused. Ask your teacher to approve resuming it.' });
    }
    if (session.expired) {
      await client.query('ROLLBACK');
      return res.status(410).json({ error: 'The test time limit has passed' });
    }
    const saved = await client.query(
      `UPDATE test_sessions
       SET saved_answers = saved_answers || $3::jsonb,
           remaining_ms = GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (LEAST(expires_at, $4::timestamptz) - clock_timestamp())) * 1000)::bigint),
           last_activity_at = clock_timestamp()
       WHERE test_id = $1 AND student_id = $2
       RETURNING remaining_ms`,
      [testId, req.user.id, JSON.stringify(validation.patch), test.deadline_at]
    );
    await client.query('COMMIT');
    res.json({ saved: true, remainingMs: Number(saved.rows[0]?.remaining_ms || 0) });
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    if (!client) return res.status(503).json({ error: 'The database is temporarily unavailable. Please try again.' });
    console.error('Save test progress error:', error);
    res.status(500).json({ error: 'Could not save test progress' });
  } finally {
    client?.release();
  }
});

// Pause and checkpoint a student session on explicit sign-out or page exit.
app.post('/api/tests/:id/pause', authenticateToken, async (req, res) => {
  if (req.user.role !== 'student') return res.status(403).json({ error: 'Student access required' });
  const testId = Number(req.params.id);
  if (!Number.isSafeInteger(testId) || testId < 1) return res.status(400).json({ error: 'Invalid test id' });
  const sessionRevision = req.body?.sessionRevision;
  if (invalidSessionRevision(sessionRevision)) return res.status(400).json({ error: 'Invalid test session revision' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const testResult = await client.query(
      'SELECT id, created_by, problem_ids, target_sequence_id, target_stage, deadline_at FROM tests WHERE id = $1 FOR KEY SHARE',
      [testId]
    );
    const test = testResult.rows[0];
    if (!test) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Test not found' }); }
    if (!(await studentCanAccessTest(client, test, req.user.id))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'You can only pause tests assigned by your teacher' });
    }
    if (await hasIncompletePreviousTargetStage(client, test, req.user.id)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Complete the previous Target stage before pausing this one.' });
    }
    const validation = validateAnswerPatch(req.body?.answers ?? {}, test.problem_ids);
    if (validation.error) { await client.query('ROLLBACK'); return res.status(400).json({ error: validation.error }); }
    const sessionResult = await client.query(
      `SELECT submitted_at, session_revision, $3::timestamptz <= clock_timestamp() AS assignment_closed
       FROM test_sessions WHERE test_id = $1 AND student_id = $2 FOR UPDATE`,
      [testId, req.user.id, test.deadline_at]
    );
    const session = sessionResult.rows[0];
    if (!session) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'No active test session to pause' }); }
    if (session.submitted_at) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Test already submitted' }); }
    if (session.assignment_closed) { await client.query('ROLLBACK'); return assignmentClosed(res); }
    if (sessionRevision != null && session.session_revision !== sessionRevision) {
      await client.query('ROLLBACK');
      return res.json({ paused: false });
    }
    const paused = await client.query(
      `UPDATE test_sessions
       SET saved_answers = saved_answers || $3::jsonb,
           remaining_ms = GREATEST(0, LEAST(
             FLOOR(EXTRACT(EPOCH FROM ($4::timestamptz - clock_timestamp())) * 1000)::bigint,
             CASE WHEN is_paused OR last_activity_at < clock_timestamp() - INTERVAL '30 seconds' THEN remaining_ms
               ELSE FLOOR(EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) * 1000)::bigint
             END
           )),
           is_paused = true, paused_at = COALESCE(paused_at, clock_timestamp()),
           last_activity_at = clock_timestamp()
       WHERE test_id = $1 AND student_id = $2
       RETURNING remaining_ms`,
      [testId, req.user.id, JSON.stringify(validation.patch), test.deadline_at]
    );
    await client.query('COMMIT');
    res.json({ paused: true, remainingMs: Number(paused.rows[0]?.remaining_ms || 0) });
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    if (!client) return res.status(503).json({ error: 'The database is temporarily unavailable. Please try again.' });
    console.error('Pause test error:', error);
    res.status(500).json({ error: 'Could not pause test' });
  } finally {
    client?.release();
  }
});

// Get all attempts for a test (teacher only; only their students)
app.get('/api/tests/:id/attempts', authenticateToken, async (req, res) => {
  if (DEMO_MODE) return res.status(403).json({ error: 'Student-level test analytics are disabled on the fictional demo preview.' });
  if (req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Teacher access required' });
  }
  
  try {
    const result = await pool.query(
      `SELECT ta.*, u.username 
       FROM test_attempts ta 
       JOIN users u ON ta.student_id = u.id 
       JOIN tests t ON t.id = ta.test_id
       WHERE ta.test_id = $1 AND t.created_by = $2 AND u.teacher_id = $2 AND u.is_active = true
       ORDER BY ta.score DESC`,
      [req.params.id, req.user.id]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/tests/:id/scores.csv', authenticateToken, async (req, res) => {
  if (DEMO_MODE || req.user.role !== 'teacher') return res.status(403).json({ error: 'Teacher access required.' });
  const testId = Number(req.params.id);
  if (!Number.isSafeInteger(testId) || testId < 1 || testId > 2147483647) {
    return res.status(400).json({ error: 'Invalid test ID.' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT t.name, t.test_type, t.target_stage, u.username, a.score, a.total, a.completed_at
       FROM tests t
       LEFT JOIN test_roster r ON r.test_id = t.id
       LEFT JOIN users u ON u.id = r.student_id AND u.teacher_id = t.created_by AND u.is_active
       LEFT JOIN test_attempts a ON a.test_id = t.id AND a.student_id = u.id
       WHERE t.id = $1 AND t.created_by = $2
       ORDER BY u.username`,
      [testId, req.user.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Assignment not found.' });
    const records = rows.filter(row => row.username).map(row => [
      row.name, row.test_type, row.target_stage, row.username,
      row.completed_at ? 'Submitted' : 'Pending', row.score, row.total,
      row.completed_at?.toISOString()
    ]);
    const columns = ['Assignment', 'Format', 'Target stage', 'Student', 'Status', 'Correct', 'Questions', 'Submitted at (UTC)'];
    const csv = [columns, ...records].map(row => row.map(csvCell).join(',')).join('\r\n');
    return res.attachment(`practice-scores-${testId}.csv`).type('text/csv').send(`${csv}\r\n`);
  } catch (error) {
    console.error('Practice score export failed:', error);
    return res.status(500).json({ error: 'Could not export practice scores.' });
  }
});

app.get('/api/tests/:id/sessions', authenticateToken, async (req, res) => {
  if (DEMO_MODE) return res.status(403).json({ error: 'Student session controls are disabled on the fictional demo preview.' });
  if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Teacher access required' });
  const testId = Number(req.params.id);
  if (!Number.isSafeInteger(testId) || testId < 1) return res.status(400).json({ error: 'Invalid test id' });
  try {
    const test = await pool.query('SELECT id FROM tests WHERE id = $1 AND created_by = $2', [testId, req.user.id]);
    if (!test.rowCount) return res.status(404).json({ error: 'Test not found' });
    const result = await pool.query(
      `SELECT ts.student_id, u.username, ts.is_paused, ts.resume_approved, ts.last_activity_at,
              GREATEST(0, LEAST(
                FLOOR(EXTRACT(EPOCH FROM (t.deadline_at - statement_timestamp())) * 1000)::bigint,
                CASE WHEN ts.is_paused OR ts.last_activity_at < statement_timestamp() - INTERVAL '30 seconds' THEN ts.remaining_ms
                  ELSE FLOOR(EXTRACT(EPOCH FROM (ts.expires_at - statement_timestamp())) * 1000)::bigint
                END
              )) AS remaining_ms,
              CASE
                WHEN t.deadline_at <= statement_timestamp() THEN 'closed'
                WHEN ts.is_paused THEN 'paused'
                WHEN ts.last_activity_at < statement_timestamp() - INTERVAL '30 seconds' THEN 'connection lost'
                ELSE 'active'
              END AS session_state
       FROM test_sessions ts
       JOIN users u ON u.id = ts.student_id
       JOIN tests t ON t.id = ts.test_id AND t.created_by = $2
       WHERE ts.test_id = $1 AND ts.submitted_at IS NULL
         AND u.role = 'student' AND u.teacher_id = $2 AND u.is_active = true
       ORDER BY u.username`,
      [testId, req.user.id]
    );
    res.json(result.rows.map(row => ({
      student_id: row.student_id,
      username: row.username,
      session_state: row.session_state,
      resume_approved: row.resume_approved,
      remaining_ms: Number(row.remaining_ms || 0),
      last_activity_at: row.last_activity_at,
      can_resume: !row.resume_approved && row.session_state !== 'active' && Number(row.remaining_ms) > 0
    })));
  } catch (error) {
    console.error('Get test sessions error:', error);
    res.status(500).json({ error: 'Could not load test sessions' });
  }
});

app.post('/api/tests/:id/sessions/:studentId/resume', authenticateToken, async (req, res) => {
  if (DEMO_MODE) return res.status(403).json({ error: 'Student session controls are disabled on the fictional demo preview.' });
  if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Teacher access required' });
  const testId = Number(req.params.id);
  const studentId = Number(req.params.studentId);
  if (!Number.isSafeInteger(testId) || testId < 1 || !Number.isSafeInteger(studentId) || studentId < 1) {
    return res.status(400).json({ error: 'Invalid test or student id' });
  }
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const testResult = await client.query(
      'SELECT id, created_by, target_sequence_id, target_stage, deadline_at FROM tests WHERE id = $1 AND created_by = $2 FOR KEY SHARE',
      [testId, req.user.id]
    );
    const test = testResult.rows[0];
    if (!test) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Test not found' }); }
    if (!(await studentCanAccessTest(client, test, studentId))) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Student not found in your roster' });
    }
    const hasAttempt = await client.query('SELECT 1 FROM test_attempts WHERE test_id = $1 AND student_id = $2', [testId, studentId]);
    if (hasAttempt.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This test has already been submitted' }); }
    if (await hasIncompletePreviousTargetStage(client, test, studentId)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'The student must complete the previous Target stage first.' });
    }
    const sessionResult = await client.query(
      `SELECT is_paused, LEAST(remaining_ms,
                FLOOR(EXTRACT(EPOCH FROM ($3::timestamptz - clock_timestamp())) * 1000)::bigint
              ) AS remaining_ms, $3::timestamptz <= clock_timestamp() AS assignment_closed,
              (last_activity_at < clock_timestamp() - INTERVAL '30 seconds') AS stale
       FROM test_sessions WHERE test_id = $1 AND student_id = $2 FOR UPDATE`,
      [testId, studentId, test.deadline_at]
    );
    const session = sessionResult.rows[0];
    if (!session) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'No unfinished test session found' }); }
    if (session.assignment_closed) { await client.query('ROLLBACK'); return assignmentClosed(res); }
    if (!session.is_paused && !session.stale) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'The student is still connected to this test.' });
    }
    const remainingMs = Math.max(0, Number(session.remaining_ms));
    if (remainingMs <= 0) {
      await client.query('ROLLBACK');
      return res.status(410).json({ error: 'No test time remains to resume.' });
    }
    await client.query(
      `UPDATE test_sessions
       SET remaining_ms = $3::bigint, is_paused = true, resume_approved = true,
           paused_at = COALESCE(paused_at, clock_timestamp()), last_activity_at = clock_timestamp()
       WHERE test_id = $1 AND student_id = $2`,
      [testId, studentId, remainingMs]
    );
    await client.query('COMMIT');
    res.json({ approved: true, remainingMs });
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    if (!client) return res.status(503).json({ error: 'The database is temporarily unavailable. Please try again.' });
    console.error('Resume test session error:', error);
    res.status(500).json({ error: 'Could not resume test session' });
  } finally {
    client?.release();
  }
});

// Aggregate-only classroom insights. Cohort size is checked independently for
// each problem; suppressed groups disclose no small-cohort counts.
app.get('/api/insights/class', authenticateToken, async (req, res) => {
  if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Teacher access required' });
  const minimumCohort = 5;
  const outcomesCte = `
    WITH outcomes AS (
      SELECT ta.student_id, p.id AS problem_id, p.source,
             p.difficulty,
             (ta.results ->> p.id::text = 'true') AS correct
      FROM test_attempts ta
      JOIN tests t ON t.id = ta.test_id AND t.created_by = $1
      JOIN users u ON u.id = ta.student_id AND u.role = 'student' AND u.teacher_id = $1 AND u.is_active = true
      CROSS JOIN LATERAL UNNEST(t.problem_ids) AS selected(problem_id)
      JOIN problems p ON p.id = selected.problem_id
      WHERE ta.results ? p.id::text
    )`;
  try {
    const problems = await pool.query(
      `${outcomesCte}
       SELECT problem_id, source, difficulty,
              COUNT(*)::int AS responses,
              COUNT(DISTINCT student_id)::int AS learners,
              ROUND(100.0 * COUNT(*) FILTER (WHERE correct) / NULLIF(COUNT(*), 0))::int AS accuracy_percent
       FROM outcomes GROUP BY problem_id, source, difficulty
       HAVING COUNT(DISTINCT student_id) >= $2 ORDER BY problem_id`,
      [req.user.id, minimumCohort]
    );
    res.json({
      minimumCohort,
      problems: problems.rows
    });
  } catch (error) {
    console.error('Class insight query failed:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Start or resume a server-timed test session for this student.
app.post('/api/tests/:id/start', authenticateToken, async (req, res) => {
  if (req.user.role !== 'student') {
    return res.status(403).json({ error: 'Student access required' });
  }
  const testId = Number(req.params.id);
  if (!Number.isSafeInteger(testId) || testId < 1) {
    return res.status(400).json({ error: 'Invalid test id' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const testResult = await client.query(
      `SELECT id, created_by, time_limit, problem_ids, target_sequence_id, target_stage, deadline_at,
              deadline_at <= clock_timestamp() AS assignment_closed
       FROM tests WHERE id = $1 FOR KEY SHARE`,
      [testId]
    );
    const test = testResult.rows[0];
    if (!test) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Test not found' });
    }
    if (!(await studentCanAccessTest(client, test, req.user.id))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'You can only take tests assigned by your teacher' });
    }
    if (test.assignment_closed) { await client.query('ROLLBACK'); return assignmentClosed(res); }
    if (await hasIncompletePreviousTargetStage(client, test, req.user.id)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Complete the previous Target stage before starting this one.' });
    }
    const attemptResult = await client.query(
      'SELECT id FROM test_attempts WHERE test_id = $1 AND student_id = $2',
      [testId, req.user.id]
    );
    if (attemptResult.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Test already submitted' });
    }

    const insertedSession = await client.query(
      `WITH observed AS (SELECT clock_timestamp() AS at)
       INSERT INTO test_sessions (test_id, student_id, started_at, expires_at, remaining_ms, last_activity_at)
       SELECT $1, $2, at, LEAST(at + ($3::integer * INTERVAL '1 minute'), $4::timestamptz),
              LEAST($3::integer::bigint * 60000, FLOOR(EXTRACT(EPOCH FROM ($4::timestamptz - at)) * 1000)::bigint), at
       FROM observed WHERE at < $4::timestamptz
       ON CONFLICT (test_id, student_id) DO NOTHING RETURNING test_id`,
      [testId, req.user.id, test.time_limit, test.deadline_at]
    );
    const sessionResult = await client.query(
      `SELECT is_paused, resume_approved, remaining_ms, saved_answers, submitted_at,
              FLOOR(EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) * 1000)::bigint AS current_remaining_ms,
              FLOOR(EXTRACT(EPOCH FROM ($3::timestamptz - clock_timestamp())) * 1000)::bigint AS deadline_remaining_ms,
              (last_activity_at < clock_timestamp() - INTERVAL '30 seconds') AS stale
       FROM test_sessions WHERE test_id = $1 AND student_id = $2 FOR UPDATE`,
      [testId, req.user.id, test.deadline_at]
    );
    const session = sessionResult.rows[0];
    if (!session || Number(session.deadline_remaining_ms) <= 0) {
      await client.query('ROLLBACK');
      return assignmentClosed(res);
    }
    if (session.submitted_at) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Test already submitted' });
    }
    if (!DEMO_MODE && !insertedSession.rowCount && !session.resume_approved) {
      await client.query('ROLLBACK');
      return res.status(409).json({ code: 'TEACHER_APPROVAL_REQUIRED', error: 'Ask your teacher to approve resuming this test.' });
    }
    const wasInterrupted = Boolean(session.is_paused || session.stale || session.resume_approved);
    const remainingMs = Math.min(
      Number(session.deadline_remaining_ms),
      Number(wasInterrupted ? session.remaining_ms : session.current_remaining_ms)
    );
    if (remainingMs <= 0) {
      await client.query('ROLLBACK');
      return res.status(410).json({ error: 'The saved time for this test has run out. Ask your teacher to review the attempt.' });
    }
    const problems = await loadTestProblems(client, test, false);
    const resumedSession = await client.query(
      `UPDATE test_sessions
       SET expires_at = CASE WHEN $4 THEN LEAST(clock_timestamp() + ($3::bigint * INTERVAL '1 millisecond'), $5::timestamptz)
                             ELSE expires_at END,
           remaining_ms = $3, is_paused = false, resume_approved = false, paused_at = NULL,
           last_activity_at = clock_timestamp(), session_revision = session_revision + 1
       WHERE test_id = $1 AND student_id = $2
       RETURNING session_revision,
                 $5::timestamptz <= clock_timestamp() AS assignment_closed,
                 GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (LEAST(expires_at, $5::timestamptz) - clock_timestamp())) * 1000)::bigint) AS remaining_ms`,
      [testId, req.user.id, remainingMs, wasInterrupted, test.deadline_at]
    );
    const updatedSession = resumedSession.rows[0];
    if (Number(updatedSession.remaining_ms) <= 0) {
      await client.query('ROLLBACK');
      if (updatedSession.assignment_closed) return assignmentClosed(res);
      return res.status(410).json({ error: 'The saved time for this test has run out. Ask your teacher to review the attempt.' });
    }
    await client.query('COMMIT');
    res.json({
      remainingMs: Number(updatedSession.remaining_ms),
      answers: session.saved_answers || {},
      problems,
      resumed: !insertedSession.rowCount,
      sessionRevision: updatedSession.session_revision
    });
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    if (!client) return res.status(503).json({ error: 'The database is temporarily unavailable. Please try again.' });
    console.error('Start test error:', error);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client?.release();
  }
});

// Submit test
app.post('/api/tests/:id/submit', authenticateToken, async (req, res) => {
  if (req.user.role !== 'student') {
    return res.status(403).json({ error: 'Student access required' });
  }
  
  const { answers: submittedAnswers = {}, sessionRevision } = req.body || {};
  if (invalidSessionRevision(sessionRevision)) return res.status(400).json({ error: 'Invalid test session revision' });
  let client;
  
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    
    const testId = req.params.id;
    
    // Check if already submitted
    const existingAttempt = await client.query(
      'SELECT * FROM test_attempts WHERE test_id = $1 AND student_id = $2',
      [testId, req.user.id]
    );
    
    if (existingAttempt.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Test already submitted' });
    }
    
    // Get test and ensure student can take it (only their teacher's tests)
    await client.query("SELECT pg_advisory_xact_lock(hashtext('test-submit'), hashtext($1::text))", [testId]);
    const testResult = await client.query('SELECT * FROM tests WHERE id = $1', [testId]);
    const test = testResult.rows[0];
    if (!test) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Test not found' });
    }
    if (!(await studentCanAccessTest(client, test, req.user.id))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'You can only submit tests assigned by your teacher' });
    }
    if (await hasIncompletePreviousTargetStage(client, test, req.user.id)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Complete the previous Target stage before submitting this one.' });
    }

    const answerValidation = validateAnswerPatch(submittedAnswers, test.problem_ids);
    if (answerValidation.error) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: answerValidation.error });
    }

    const sessionResult = await client.query(
      `SELECT submitted_at, is_paused, saved_answers, session_revision, (last_activity_at < clock_timestamp() - INTERVAL '30 seconds') AS stale,
              $3::timestamptz + ${TEST_SUBMIT_GRACE} < clock_timestamp() AS assignment_closed,
              expires_at + ${TEST_SUBMIT_GRACE} < clock_timestamp() AS expired
       FROM test_sessions WHERE test_id = $1 AND student_id = $2 FOR UPDATE`,
      [testId, req.user.id, test.deadline_at]
    );
    const testSession = sessionResult.rows[0];
    if (!testSession) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Start this test before submitting answers' });
    }
    if (sessionRevision != null && testSession.session_revision !== sessionRevision) {
      await client.query('ROLLBACK');
      return sessionReplaced(res);
    }
    if (testSession.submitted_at) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Test already submitted' });
    }
    if (testSession.assignment_closed) {
      await client.query('ROLLBACK');
      return assignmentClosed(res);
    }
    if (testSession.is_paused || testSession.stale) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: DEMO_MODE ? 'Resume the test from your dashboard before submitting answers.' : 'Ask your teacher to approve resuming the test before submitting answers.'
      });
    }
    if (testSession.expired) {
      await client.query('ROLLBACK');
      return res.status(410).json({ error: 'The test time limit has passed. Your answers could not be submitted.' });
    }
    const answers = { ...(testSession.saved_answers || {}), ...answerValidation.patch };
    
    const problemsResult = await client.query(
      `SELECT p.id, p.elo, p.times_used, s.answer, s.answer_format, s.answer_decimals, s.answer_unit
       FROM test_problem_snapshots s JOIN problems p ON p.id = s.problem_id
       WHERE s.test_id = $1 ORDER BY p.id FOR UPDATE OF p`,
      [testId]
    );
    const problems = problemsResult.rows;
    if (problems.length !== new Set(test.problem_ids).size || problems.length === 0) {
      throw new Error('Assigned problem content is missing');
    }

    // Batch ELO: use same problem ELOs for everyone on this test (snapshot on first submit)
    let snapshot = test.problem_elo_snapshot;
    if (typeof snapshot === 'string') try { snapshot = JSON.parse(snapshot); } catch { snapshot = null; }
    if (!snapshot || typeof snapshot !== 'object' || Object.keys(snapshot).length === 0) {
      snapshot = {};
      for (const p of problems) snapshot[p.id] = p.elo;
      await client.query(
        'UPDATE tests SET problem_elo_snapshot = $1 WHERE id = $2',
        [JSON.stringify(snapshot), testId]
      );
    }
    // Use snapshot ELO for grading (so all students in batch face same difficulties)
    const getProblemElo = (problem) => snapshot[problem.id] ?? problem.elo;
    
    // Get current user ELO and attempt count (for dynamic K)
    const userResult = await client.query(
      'SELECT elo FROM users WHERE id = $1 FOR NO KEY UPDATE',
      [req.user.id]
    );
    const historyResult = await client.query('SELECT COUNT(*)::int AS attempt_count FROM elo_history WHERE user_id = $1', [req.user.id]);
    const currentUserElo = userResult.rows[0].elo;
    let userAttemptCount = historyResult.rows[0].attempt_count;
    
    // Grade and calculate ELO using snapshot problem ELOs
    let score = 0;
    const results = {};
    let newUserElo = currentUserElo;
    
    const TOLERANCE = 0.001;
    for (const problem of problems) {
      const isCorrect = compareAnswers(answers[problem.id], problem.answer, TOLERANCE, problem.answer_format, problem.answer_decimals, problem.answer_unit);
      results[problem.id] = isCorrect;
      
      if (isCorrect) score++;
      
      const problemElo = getProblemElo(problem);
      const currentProblemElo = problem.elo;
      const outcome = isCorrect ? 1 : 0;
      const userK = getKFactor(32, userAttemptCount);
      const problemK = getKFactor(24, problem.times_used || 0);
      const tempNewUserElo = calculateELO(newUserElo, problemElo, outcome, userK);
      const newProblemElo = calculateELO(currentProblemElo, newUserElo, 1 - outcome, problemK);
      userAttemptCount++;
      
      // Update problem in DB (global difficulty still evolves)
      await client.query(
        `UPDATE problems 
         SET elo = $1, 
             times_used = times_used + 1, 
             times_correct = times_correct + $2 
         WHERE id = $3`,
        [newProblemElo, isCorrect ? 1 : 0, problem.id]
      );
      
      // Record ELO history (snapshot ELO used for grading)
      await client.query(
        `INSERT INTO elo_history 
         (user_id, problem_id, old_user_elo, new_user_elo, old_problem_elo, new_problem_elo, was_correct) 
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [req.user.id, problem.id, newUserElo, tempNewUserElo, currentProblemElo, newProblemElo, isCorrect]
      );

      newUserElo = tempNewUserElo;
    }
    
    // Update user ELO
    await client.query(
      'UPDATE users SET elo = $1 WHERE id = $2',
      [newUserElo, req.user.id]
    );
    
    // Record attempt
    const attemptResult = await client.query(
      `INSERT INTO test_attempts 
       (test_id, student_id, answers, results, score, total, elo_before, elo_after) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) 
       RETURNING *`,
      [testId, req.user.id, JSON.stringify(answers), JSON.stringify(results), score, problems.length, currentUserElo, newUserElo]
    );

    await client.query(
      `UPDATE test_sessions
       SET submitted_at = CURRENT_TIMESTAMP, saved_answers = '{}'::jsonb,
           remaining_ms = 0, is_paused = false
       WHERE test_id = $1 AND student_id = $2`,
      [testId, req.user.id]
    );
    
    const showElo = await studentCanViewOwnElo(client, test.created_by);
    await client.query('COMMIT');

    const attempt = studentAttemptSummary(attemptResult.rows[0], showElo);
    res.json(showElo
      ? { attempt, eloChange: newUserElo - currentUserElo }
      : { attempt });
    
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    if (!client) return res.status(503).json({ error: 'The database is temporarily unavailable. Please try again.' });
    console.error('Submit test error:', error);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client?.release();
  }
});

// Get all students (teacher only; only students they registered) with subject ELOs
app.get('/api/students', authenticateToken, async (req, res) => {
  if (req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Teacher access required' });
  }
  if (DEMO_MODE) {
    // The demo insights are aggregate-only; never expose cohort identities or
    // individual ratings through the standard teacher roster API.
    return res.json([]);
  }
  
  try {
    const result = await pool.query(
      'SELECT id, username, elo FROM users WHERE role = $1 AND teacher_id = $2 AND is_active = true ORDER BY elo DESC',
      ['student', req.user.id]
    );
    const students = result.rows;
    const mathcounts = await pool.query(
      `SELECT ta.student_id, t.test_type, ta.score
       FROM test_attempts ta
       JOIN tests t ON t.id = ta.test_id
       JOIN users u ON u.id = ta.student_id AND u.role = 'student' AND u.teacher_id = $1 AND u.is_active = true`,
      [req.user.id]
    );
    const byStudent = {};
    for (const r of mathcounts.rows) {
      if (!byStudent[r.student_id]) byStudent[r.student_id] = { sprint: 0, target: 0 };
      if (r.test_type === 'target') byStudent[r.student_id].target += r.score;
      else byStudent[r.student_id].sprint += r.score;
    }
    for (const s of students) {
      const m = byStudent[s.id] || { sprint: 0, target: 0 };
      s.cumulative_score = m.sprint + 2 * m.target;
    }
    students.sort((a, b) => (b.mathcounts_score ?? 0) - (a.mathcounts_score ?? 0));
    res.json(students);
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Get single student profile (teacher only; must be their student)
app.get('/api/students/:id', authenticateToken, async (req, res) => {
  if (req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Teacher access required' });
  }
  if (DEMO_MODE) {
    return res.status(403).json({ error: 'Student-level profiles are unavailable in the shared demo.' });
  }
  const studentId = parseInt(req.params.id, 10);
  if (isNaN(studentId)) return res.status(400).json({ error: 'Invalid student ID' });
  try {
    const studentResult = await pool.query(
      'SELECT id, username, elo FROM users WHERE id = $1 AND role = $2 AND teacher_id = $3 AND is_active = true',
      [studentId, 'student', req.user.id]
    );
    const student = studentResult.rows[0];
    if (!student) return res.status(404).json({ error: 'Student not found' });

    const mathcounts = await pool.query(
      `SELECT t.test_type, ta.score FROM test_attempts ta
       JOIN tests t ON t.id = ta.test_id WHERE ta.student_id = $1`,
      [studentId]
    );
    let sprint = 0, target = 0;
    for (const r of mathcounts.rows) {
      if (r.test_type === 'target') target += r.score;
      else sprint += r.score;
    }
    student.cumulative_score = sprint + 2 * target;

    const attemptsResult = await pool.query(
      `SELECT ta.id, ta.test_id, ta.answers, ta.results, ta.completed_at, t.name AS test_name, t.problem_ids
       FROM test_attempts ta
       JOIN tests t ON t.id = ta.test_id
       WHERE ta.student_id = $1
       ORDER BY ta.completed_at DESC
       LIMIT 30`,
      [studentId]
    );
    const problemHistory = [];
    const seenProblemAttempts = new Set();
    for (const a of attemptsResult.rows) {
      const answers = typeof a.answers === 'string' ? JSON.parse(a.answers) : (a.answers || {});
      const results = typeof a.results === 'string' ? JSON.parse(a.results) : (a.results || {});
      const problemIds = a.problem_ids || [];
      if (problemIds.length === 0) continue;
      const probsResult = await pool.query(
        'SELECT problem_id, question, image_url, image_alt, image_is_statement FROM test_problem_snapshots WHERE test_id = $1',
        [a.test_id]
      );
      const probMap = Object.fromEntries(probsResult.rows.map(p => [p.problem_id, p]));
      for (const pid of problemIds) {
        const p = probMap[pid];
        if (!p) continue;
        const key = `${a.id}-${pid}`;
        if (seenProblemAttempts.has(key)) continue;
        seenProblemAttempts.add(key);
        const correct = results[pid] === true;
        const studentAnswer = answers[pid] ?? '';
        problemHistory.push({
          problem_id: pid,
          question: p.question,
          image_url: p.image_url,
          image_alt: p.image_alt,
          image_is_statement: p.image_is_statement,
          correct,
          student_answer: correct ? null : studentAnswer,
          test_name: a.test_name,
          completed_at: a.completed_at
        });
      }
    }
    problemHistory.sort((a, b) => new Date(b.completed_at) - new Date(a.completed_at));
    student.problem_history = problemHistory.slice(0, 50);
    res.json(student);
  } catch (error) {
    console.error('Get student profile error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Remove a student from the active roster while preserving their learning history.
app.delete('/api/students/:id', authenticateToken, async (req, res) => {
  if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Teacher access required' });
  if (DEMO_MODE) return res.status(403).json({ error: 'Student management is disabled in the shared demo.' });
  const studentId = Number(req.params.id);
  if (!Number.isSafeInteger(studentId) || studentId < 1) return res.status(400).json({ error: 'Invalid student ID' });
  try {
    const result = await pool.query(
      `WITH removed AS (
         UPDATE users SET is_active = false, token_version = token_version + 1
         WHERE id = $1 AND role = 'student' AND teacher_id = $2 AND is_active = true
         RETURNING id, username
       ), logged AS (
         INSERT INTO account_audit_events (actor_id, subject_id, action)
         SELECT $2, id, 'student_deactivated' FROM removed
       ) SELECT * FROM removed`,
      [studentId, req.user.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Active student not found' });
    res.json({ removed: true, student: result.rows[0] });
  } catch (error) {
    console.error('Remove student error:', error);
    res.status(500).json({ error: 'Could not remove this student.' });
  }
});

// Register a student (teacher only)
app.post('/api/students', authenticateToken, async (req, res) => {
  if (req.user.role !== 'teacher') {
    return res.status(403).json({ error: 'Teacher access required' });
  }
  try {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Username and password required' });
    }
    if (username.trim().length > 50 || username.includes('\u0000')) return res.status(400).json({ error: 'Enter a username of at most 50 characters.' });
    if (Array.from(password).length < 12) {
      return res.status(400).json({ error: 'Password must be at least 12 characters.' });
    }
    if (Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ error: 'Password must be at most 72 UTF-8 bytes.' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      `WITH created AS (
         INSERT INTO users (username, password_hash, role, teacher_id)
         VALUES ($1, $2, 'student', $3) RETURNING id, username, elo
       ), logged AS (
         INSERT INTO account_audit_events (actor_id, subject_id, action)
         SELECT $3, id, 'student_created' FROM created
       ) SELECT * FROM created`,
      [username.trim(), passwordHash, req.user.id]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') {
      return res.status(400).json({ error: 'Username already taken' });
    }
    console.error('Register student error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Serve the built React app from the API origin in the one-service production setup.
const publicSiteUrl = (process.env.PUBLIC_SITE_URL || 'https://mathcounts-test-platform.onrender.com').replace(/\/+$/, '');
const publicBaseUrl = new URL(publicSiteUrl);
if (!['http:', 'https:'].includes(publicBaseUrl.protocol)) {
  throw new Error('PUBLIC_SITE_URL must use HTTP or HTTPS');
}

app.get('/robots.txt', (_req, res) => {
  res.type('text/plain').send(`User-agent: *\nAllow: /problems/\nSitemap: ${publicSiteUrl}/sitemap.xml\n`);
});

app.get('/sitemap.xml', async (_req, res) => {
  try {
    const result = DEMO_MODE
      ? await pool.query(
        `SELECT id FROM problems WHERE source = 'Fictional demo catalog'
         AND archived_at IS NULL
         AND created_by = (SELECT id FROM users WHERE username = $1 AND role = 'teacher')
         ORDER BY id`,
        [process.env.DEMO_TEACHER_USERNAME]
      )
      : await pool.query('SELECT id FROM problems WHERE created_by IS NULL AND archived_at IS NULL ORDER BY id');
    const urls = result.rows.map(problem => `<url><loc>${escapeHtml(publicSiteUrl)}/problems/${problem.id}</loc></url>`).join('');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`);
  } catch (error) {
    console.error('Problem sitemap error:', error);
    res.status(500).type('text/plain').send('Could not build sitemap');
  }
});

app.get('/problems/:id(\\d+)', async (req, res) => {
  try {
    const problem = await getPublicProblemMetadata(Number(req.params.id));
    if (!problem) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      return res.status(404).type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Problem not found</title></head><body><main><h1>Problem not found</h1><p>This problem record is unavailable.</p><a href="/">Return to MATHCOUNTS Test Admin</a></main></body></html>');
    }
    const canIndexPage = problem.created_by == null || (DEMO_MODE && problem.source === 'Fictional demo catalog');
    const name = publicProblemName(problem);
    const title = `${name} | MATHCOUNTS Test Admin`;
    const description = [
      name,
      `Year ${problem.year ?? 'not listed'}`,
      `Level ${problem.level || 'not listed'}`,
      `Round ${problem.round || 'not listed'}`,
      `Problem ${problem.problem_number ?? problem.id}`,
    ].join(' · ');
    let mathStylesheetLink = '';
    try {
      const assetsDir = path.join(frontendDistDir, 'assets');
      const mathStylesheet = fs.readdirSync(assetsDir).find(filename => /^math-rendering-[\w-]+\.css$/.test(filename));
      if (mathStylesheet) mathStylesheetLink = `<link rel="stylesheet" href="/assets/${mathStylesheet}">`;
    } catch {
      // Math remains readable as source notation if the frontend bundle is unavailable.
    }
    const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="${canIndexPage ? 'index,follow' : 'noindex,nofollow'}">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="canonical" href="${escapeHtml(publicSiteUrl)}/problems/${problem.id}">
  ${mathStylesheetLink}
  <meta property="og:type" content="article">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:url" content="${escapeHtml(publicSiteUrl)}/problems/${problem.id}">
  <style>
    :root{font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1f2937;background:#f1f6fd}
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box}
    main{box-sizing:border-box;min-width:0;width:min(100%,680px);background:#fff;border:1px solid #dbe3ef;border-radius:18px;padding:clamp(24px,5vw,40px);box-shadow:0 12px 32px #1f29371a}
    h1{font-size:clamp(1.5rem,4vw,2rem);line-height:1.2;margin:0 0 8px;color:#183b70}
    p{line-height:1.6;color:#536174;margin:0 0 24px}
    dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px;margin:0}
    dl div{border:1px solid #e2e8f0;border-radius:12px;padding:14px}
    dt{font-size:.8rem;color:#65748a;margin-bottom:5px}
    dd{margin:0;font-weight:650}
    .problem-statement{white-space:pre-wrap;line-height:1.7;font-size:1.05rem;color:#26364b}
    .problem-image{box-sizing:border-box;display:block;max-width:100%;max-height:520px;object-fit:contain;margin-top:20px;border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc}
    footer{margin-top:24px;font-size:.9rem}
    a{color:#2456a6;font-weight:600}
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(name)}</h1>
    <p>Catalog record ${problem.id}. Sign in with a teacher account to view the problem statement.</p>
    <dl>
      <div><dt>Problem ID</dt><dd>${problem.id}</dd></div>
      <div><dt>Year</dt><dd>${escapeHtml(problem.year ?? '—')}</dd></div>
      <div><dt>Level</dt><dd>${escapeHtml(problem.level || '—')}</dd></div>
      <div><dt>Round</dt><dd>${escapeHtml(problem.round || '—')}</dd></div>
      <div><dt>Number</dt><dd>${escapeHtml(problem.problem_number ?? '—')}</dd></div>
      <div><dt>Elo</dt><dd>${escapeHtml(problem.elo ?? '—')}</dd></div>
    </dl>
    <p id="problem-access-status" role="status" aria-live="polite" style="margin-top:24px">Sign in with your teacher account to view the problem statement.</p>
    <section id="authorized-problem" hidden aria-label="Problem statement">
      <h2 style="font-size:1.15rem;font-weight:700;color:#183b70;margin:24px 0 12px">Problem</h2>
      <div id="problem-statement" class="problem-statement"></div>
      <div id="problem-image-container"></div>
    </section>
    <footer><a href="/">Open MATHCOUNTS Test Admin</a></footer>
  </main>
  <script>
    (() => {
      const problemId = ${problem.id};
      const status = document.getElementById('problem-access-status');
      const section = document.getElementById('authorized-problem');
      const statement = document.getElementById('problem-statement');
      const imageContainer = document.getElementById('problem-image-container');
      let token = null;
      try { token = window.localStorage.getItem('token'); } catch {}
      if (!token) return;

      status.textContent = 'Loading problem…';
      fetch('/api/problems/' + problemId + '/view', {
        headers: { Authorization: 'Bearer ' + token }
      }).then(async response => {
        if (!response.ok) throw new Error(response.status === 401 ? 'Your session has expired. Sign in again to view this problem.' : 'This problem is available only to an authorized teacher account.');
        return response.json();
      }).then(problemData => {
        statement.innerHTML = problemData.questionHtml;
        section.hidden = false;
        status.textContent = '';
        if (!problemData.image_url) return;

        const image = document.createElement('img');
        image.className = 'problem-image';
        image.alt = problemData.image_alt || 'Problem diagram';
        if (problemData.image_is_statement) {
          const details = document.createElement('details');
          details.open = window.matchMedia('(max-width: 639px)').matches;
          const summary = document.createElement('summary');
          summary.textContent = 'Text version';
          details.append(summary, statement);
          if (problemData.image_alt && problemData.image_alt !== problemData.question) {
            const description = document.createElement('p');
            description.textContent = problemData.image_alt;
            details.appendChild(description);
          }
          imageContainer.before(details);
          image.alt = 'Original problem statement. A text version is available above.';
          image.style.maxHeight = 'none';
        }
        image.referrerPolicy = 'no-referrer';
        image.loading = 'lazy';
        imageContainer.appendChild(image);
        const imageUrl = problemData.image_url;
        if (imageUrl.startsWith('/uploads/')) {
          const apiUrl = '/api' + imageUrl;
          fetch(apiUrl, { headers: { Authorization: 'Bearer ' + token } })
            .then(response => {
              if (!response.ok) throw new Error('image unavailable');
              return response.blob();
            })
            .then(blob => { image.src = URL.createObjectURL(blob); })
            .catch(() => { imageContainer.textContent = 'The problem image could not be loaded.'; });
        } else {
          try {
            const parsedUrl = new URL(imageUrl, window.location.origin);
            if (parsedUrl.protocol === 'https:' || parsedUrl.origin === window.location.origin) image.src = parsedUrl.href;
            else imageContainer.textContent = 'The problem image could not be loaded.';
          } catch {
            imageContainer.textContent = 'The problem image could not be loaded.';
          }
        }
      }).catch(error => {
        status.textContent = error.message || 'Could not load this problem. Sign in with a teacher account and try again.';
      });
    })();
  </script>
</body>
</html>`;
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.type('html').send(page);
  } catch (error) {
    console.error('Public problem page error:', error);
    return res.status(500).type('text/plain').send('Could not load problem page');
  }
});

if (fs.existsSync(frontendDistDir)) {
  app.use(express.static(frontendDistDir, {
    index: false,
    setHeaders(res, filePath) {
      if (path.dirname(filePath) === path.join(frontendDistDir, 'assets')
        && /-[\w-]{8}\.[a-z\d]+$/i.test(path.basename(filePath))) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }
  }));
  app.get('*', (req, res, next) => {
    if (req.path === '/api' || req.path.startsWith('/api/') || req.path === '/uploads' || req.path.startsWith('/uploads/')) {
      return next();
    }
    res.sendFile(path.join(frontendDistDir, 'index.html'));
  });
}

// Initialize database and start server
async function startServer() {
  try {
    validateJwtSecret();
    await initDatabase();
    await seedDatabase();
    
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

startServer();
