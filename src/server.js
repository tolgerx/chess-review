'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const store = require('./store');
const { analyzePgn, ALLOWED_DEPTHS, STANDARD_DEPTH } = require('./analyzer');
const { isCommentaryEnabled, generateGameCommentary } = require('./commentary');
const {
  assetVersion,
  renderStaticPage,
  getChessBundleJs,
  renderWebReviewPage,
  renderOfflineReviewPage,
  buildDownloadFilename,
} = require('./renderer');
const { computeGameFingerprint, isValidGameId, VALID_CATEGORY_IDS } = require('./game-utils');
const { resolveLang, normalizeLang, t, translateError } = require('./i18n');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const ANALYZE_PASSCODE = process.env.ANALYZE_PASSCODE || '';
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE ?? ANALYZE_PASSCODE;
const REPO_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');
const PIECES_DIR = path.join(REPO_ROOT, 'pieces_neo_webp');
const SOUNDS_DIR = path.join(REPO_ROOT, 'sounds');
const SF_LITE_DIR = path.join(REPO_ROOT, 'node_modules', 'stockfish', 'bin');

const MAX_BODY_BYTES = 512_000; // Match Caddy's decimal 512KB limit.
const MAX_PGN_BYTES = 256 * 1024;
const MAX_QUEUE_SIZE = 5;
const JOB_TTL_MS = 30 * 60 * 1000;
const AUTH_WINDOW_MS = 10 * 60 * 1000;
const MAX_AUTH_FAILURES = 10;
const MAX_AUTH_ENTRIES = 4096;
const MAX_JOB_LISTENERS = 10;
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS || 85_000);

function pageCsp(nonce) {
  const scripts = nonce ? "'self' 'nonce-" + nonce + "' 'wasm-unsafe-eval' blob:" : "'self'";
  const workers = nonce ? "worker-src 'self' blob:; " : '';
  const blob = nonce ? ' blob:' : '';
  return "default-src 'self'; script-src " + scripts + '; ' + workers +
    "style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:" + blob +
    "; connect-src 'self'" + (nonce ? ' blob: data:' : '') +
    "; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'";
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
};

function sha256(str) {
  return crypto.createHash('sha256').update(String(str), 'utf8').digest();
}

const ANALYZE_DIGEST = ANALYZE_PASSCODE ? sha256(ANALYZE_PASSCODE) : null;
const ADMIN_DIGEST = ADMIN_PASSCODE ? sha256(ADMIN_PASSCODE) : null;

const authFailures = new Map();

function normalizeIp(ip) {
  if (net.isIP(ip) !== 6) return ip;
  const canonical = new URL('http://[' + ip.split('%')[0] + ']').hostname.slice(1, -1);
  const mapped = canonical.match(/^::ffff:([a-f0-9]+):([a-f0-9]+)$/);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

function getClientIp(req) {
  const peer = normalizeIp(req.socket.remoteAddress || 'unknown');
  const trusted = peer === '::1' || /^(?:127\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(peer);
  if (!trusted) return peer;
  const realIp = typeof req.headers['x-real-ip'] === 'string' ? req.headers['x-real-ip'].trim() : '';
  if (net.isIP(realIp)) return normalizeIp(realIp);
  const xff = typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'] : '';
  if (xff) {
    const hops = xff.split(',').map((s) => s.trim()).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (net.isIP(hops[i])) return normalizeIp(hops[i]);
    }
  }
  return peer;
}

function sanitizeLogValue(val, maxLen = 120) {
  return String(val ?? '').replace(/[\r\n\t"]+/g, ' ').trim().slice(0, maxLen);
}

function logAnalyzeAccess(req, info = {}) {
  const ip = sanitizeLogValue(getClientIp(req) || 'unknown', 64);
  const rawCountry = req.headers['cf-ipcountry'] || req.headers['x-country-code'] || req.headers['x-vercel-ip-country'] || '';
  const countryMatch = String(rawCountry).trim().toUpperCase().match(/^[A-Z]{2,16}$/);
  const country = countryMatch ? countryMatch[0] : '-';
  const acceptLang = sanitizeLogValue(req.headers['accept-language'], 120) || '-';
  const parts = [
    `[analyze] ${new Date().toISOString()}`,
    `ip=${ip}`,
    `country=${country}`,
    `lang=${sanitizeLogValue(info.lang || 'zh', 8)}`,
    `acceptLang="${acceptLang}"`,
    `outcome=${sanitizeLogValue(info.outcome || 'unknown', 32)}`,
  ];
  if (info.saveToArchive !== undefined) parts.push(`archive=${Boolean(info.saveToArchive)}`);
  if (info.gameId) parts.push(`game=${sanitizeLogValue(info.gameId, 64)}`);
  if (info.jobId) parts.push(`job=${sanitizeLogValue(info.jobId, 64)}`);
  if (info.players) parts.push(`players="${sanitizeLogValue(info.players, 80)}"`);
  const line = parts.join(' ');
  console.log(line);
  store.appendAnalyzeLog(line);
}

function isRateLimited(ip) {
  const now = Date.now();
  const entry = authFailures.get(ip);
  if (!entry) return false;
  if (now - entry.firstAt > AUTH_WINDOW_MS) {
    authFailures.delete(ip);
    return false;
  }
  return entry.count >= MAX_AUTH_FAILURES;
}

function pruneAuthFailures(now) {
  for (const [key, entry] of authFailures) {
    if (now - entry.firstAt <= AUTH_WINDOW_MS) break;
    authFailures.delete(key);
  }
}

function recordAuthFailure(ip) {
  const now = Date.now();
  pruneAuthFailures(now);
  const entry = authFailures.get(ip);
  if (!entry) {
    if (authFailures.size >= MAX_AUTH_ENTRIES) authFailures.delete(authFailures.keys().next().value);
    authFailures.set(ip, { count: 1, firstAt: now });
  } else {
    entry.count++;
  }
}

function clearAuthFailures(ip) {
  authFailures.delete(ip);
}

const PASSCODE_AUTH = {
  analyzeRequired: Boolean(ANALYZE_DIGEST || ADMIN_DIGEST),
  adminRequired: Boolean(ADMIN_DIGEST),
};
const ANALYZE_RATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_ANALYZE_PER_WINDOW = 20;
const MAX_COMMENTARY_PER_WINDOW = 15;
const MAX_COMMENTARY_ERRORS = 512;
const analyzeSubmissions = new Map();
const commentarySubmissions = new Map();
const commentaryInFlight = new Map();
const commentaryGen = new Map();
const commentaryErrors = new Map();

function commentaryKey(id, lang = 'zh') {
  return `${id}:${normalizeLang(lang) || 'zh'}`;
}

function getCommentaryForLang(data, lang = 'zh') {
  const norm = normalizeLang(lang) || 'zh';
  const byLang = data?.commentaryByLang;
  if (byLang && typeof byLang === 'object' && byLang[norm]) return byLang[norm];
  const legacy = data?.commentary;
  if (!legacy) return null;
  if (norm === 'zh') return (!legacy.lang || legacy.lang === 'zh') ? legacy : null;
  return legacy.lang === 'en' ? legacy : null;
}

function getCommentaryStatus(id, data, lang = 'zh') {
  const norm = normalizeLang(lang) || 'zh';
  const key = commentaryKey(id, norm);
  if (commentaryInFlight.has(key)) return 'pending';
  if (commentaryErrors.has(key)) return 'error';
  if (getCommentaryForLang(data, norm)) return 'ready';
  return 'idle';
}

function getCommentaryState(id, data, lang = 'zh') {
  const norm = normalizeLang(lang) || 'zh';
  const key = commentaryKey(id, norm);
  const status = getCommentaryStatus(id, data, norm);
  return {
    enabled: isCommentaryEnabled(),
    status,
    error: status === 'error' ? (commentaryErrors.get(key)?.message || t(norm, 'commentary_failed')) : null,
  };
}

function invalidateCommentary(id) {
  for (const l of ['zh', 'en']) {
    const key = commentaryKey(id, l);
    commentaryGen.set(key, (commentaryGen.get(key) || 0) + 1);
    commentaryInFlight.delete(key);
    commentaryErrors.delete(key);
  }
  maybeCompleteDrain();
}

function startBackgroundCommentary(id, { force = false, lang = 'zh' } = {}) {
  const norm = normalizeLang(lang) || 'zh';
  if (!isCommentaryEnabled() || !isValidGameId(id)) return null;
  const found = store.getGame(id);
  if (!found) return null;
  const key = commentaryKey(id, norm);
  const pending = commentaryInFlight.get(key);
  if (!force && pending) return pending.promise;
  if (!force && getCommentaryForLang(found.data, norm)) return null;

  const token = (commentaryGen.get(key) || 0) + 1;
  commentaryGen.set(key, token);
  commentaryErrors.delete(key);
  const promise = Promise.resolve()
    .then(() => generateGameCommentary(found.data, { lang: norm }))
    .then((commentary) => {
      if (commentaryGen.get(key) !== token) return null;
      const saved = store.saveGameCommentary(id, commentary, norm);
      if (!saved) {
        const err = new Error(t(norm, 'game_missing_expired'));
        err.status = 404;
        err.i18nKey = 'game_missing_expired';
        throw err;
      }
      commentaryErrors.delete(key);
      return saved;
    })
    .catch((err) => {
      if (commentaryGen.get(key) === token) {
        commentaryErrors.set(key, { message: t(norm, 'commentary_failed'), failedAt: Date.now() });
        if (commentaryErrors.size > MAX_COMMENTARY_ERRORS) {
          commentaryErrors.delete(commentaryErrors.keys().next().value);
        }
        console.warn(`[commentary ${key}] Failed:`, err.message);
      }
      throw err;
    })
    .finally(() => {
      if (commentaryInFlight.get(key)?.token === token) commentaryInFlight.delete(key);
      maybeCompleteDrain();
    });
  commentaryInFlight.set(key, { promise, token, startedAt: Date.now() });
  return promise;
}

function launchBackgroundCommentary(id, options) {
  try {
    startBackgroundCommentary(id, options)?.catch(() => {});
  } catch (err) {
    console.warn(`[commentary ${id}] Could not start:`, err.message);
  }
}

function checkIpRateLimit(bucket, ip, maxCount) {
  const now = Date.now();
  for (const [k, v] of bucket.entries()) {
    if (now - v.firstAt > ANALYZE_RATE_WINDOW_MS) bucket.delete(k);
  }
  const entry = bucket.get(ip);
  if (!entry) {
    if (bucket.size >= MAX_AUTH_ENTRIES) bucket.delete(bucket.keys().next().value);
    bucket.set(ip, { count: 1, firstAt: now });
    return true;
  }
  if (entry.count >= maxCount) return false;
  entry.count++;
  return true;
}

function checkAnalyzeRateLimit(ip) {
  return checkIpRateLimit(analyzeSubmissions, ip, MAX_ANALYZE_PER_WINDOW);
}

function checkCommentaryRateLimit(ip) {
  return checkIpRateLimit(commentarySubmissions, ip, MAX_COMMENTARY_PER_WINDOW);
}

function verifyPasscode(req, bodyPasscode, scope = 'analyze', lang = 'zh') {
  const adminOnly = scope === 'admin';
  if (adminOnly && !ADMIN_DIGEST) {
    return { ok: true, rememberPasscode: false };
  }
  if (!adminOnly && !ANALYZE_DIGEST && !ADMIN_DIGEST) {
    return { ok: true, rememberPasscode: false };
  }
  const ip = scope + ':' + getClientIp(req);
  if (isRateLimited(ip)) {
    return { ok: false, status: 429, error: t(lang, 'auth_rate_limited') };
  }
  const headerCode = typeof req.headers['x-passcode'] === 'string' ? req.headers['x-passcode'] : '';
  const candidate = (typeof bodyPasscode === 'string' ? bodyPasscode : headerCode).trim();
  if (!candidate) {
    return { ok: false, status: 401, error: t(lang, 'passcode_required') };
  }
  const digest = sha256(candidate);
  const adminMatch = ADMIN_DIGEST && crypto.timingSafeEqual(digest, ADMIN_DIGEST);
  const analyzeMatch = !adminOnly && ANALYZE_DIGEST && crypto.timingSafeEqual(digest, ANALYZE_DIGEST);
  if (!adminMatch && !analyzeMatch) {
    recordAuthFailure(ip);
    return { ok: false, status: 401, error: t(lang, 'passcode_invalid') };
  }
  clearAuthFailures(ip);
  return { ok: true, rememberPasscode: Boolean(analyzeMatch && (process.env.ADMIN_PASSCODE === undefined || !adminMatch)) };
}

// Job queue (max 1 active Stockfish job at a time)
const jobs = new Map();
const jobQueue = [];
let activeJobId = null;

// Soft graceful shutdown state
let isDraining = false;
let drainPromise = null;
let drainCheck = null;

function hasPendingWork() {
  return Boolean(activeJobId) || jobQueue.length > 0 || commentaryInFlight.size > 0;
}

function maybeCompleteDrain() {
  if (isDraining && drainCheck && !hasPendingWork()) drainCheck();
}

function publicJobView(job) {
  const pos = activeJobId === job.id ? 0 : (jobQueue.indexOf(job.id) + 1);
  return {
    id: job.id,
    status: job.status,
    queuePosition: job.status === 'queued' ? pos : 0,
    depth: job.depth,
    saveToArchive: job.saveToArchive,
    progress: job.progress,
    gameId: job.gameId || null,
    error: job.error || null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function broadcastJobEvent(job, eventName, payload) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of [...job.listeners]) {
    writeJobEvent(res, data);
  }
}

function writeJobEvent(res, data) {
  try {
    if (res.write(data)) return;
  } catch {}
  res.destroy();
}

function closeJobListeners(job) {
  for (const res of [...job.listeners]) {
    try { res.end(); } catch (e) {}
  }
  job.listeners.clear();
}

function scheduleJobs() {
  if (activeJobId || jobQueue.length === 0) return;
  const nextId = jobQueue.shift();
  const job = jobs.get(nextId);
  if (!job) {
    scheduleJobs();
    return;
  }

  for (const qid of jobQueue) {
    const qj = jobs.get(qid);
    if (qj) broadcastJobEvent(qj, 'progress', publicJobView(qj));
  }

  activeJobId = job.id;
  job.status = 'running';
  job.updatedAt = new Date().toISOString();
  broadcastJobEvent(job, 'progress', publicJobView(job));

  analyzePgn(job.pgn, {
    depth: job.depth,
    onProgress: (p) => {
      job.progress = p;
      job.updatedAt = new Date().toISOString();
      broadcastJobEvent(job, 'progress', publicJobView(job));
    },
  })
    .then((analysisData) => {
      const saveUpgrade = (id) => {
        const prevData = isCommentaryEnabled() ? store.getGame(id)?.data : null;
        const nextData = { ...analysisData };
        if (prevData?.commentary) nextData.commentary = prevData.commentary;
        if (prevData?.commentaryByLang && typeof prevData.commentaryByLang === 'object') {
          nextData.commentaryByLang = prevData.commentaryByLang;
        }
        return store.saveGame(nextData, {
          archived: true,
          replaceId: id,
          source: 'web-upload',
        });
      };
      let saved;
      if (job.saveToArchive) {
        const liveExisting = job.fingerprint ? store.findArchivedByFingerprint(job.fingerprint) : null;
        if (liveExisting && (liveExisting.depth || 0) >= job.depth) {
          saved = { ...liveExisting, upgraded: false, reused: true };
        } else if (liveExisting) {
          saved = saveUpgrade(liveExisting.id);
        } else if (job.upgradeGameId) {
          const targetMeta = store.getGameMeta(job.upgradeGameId);
          if (targetMeta && (targetMeta.depth || 0) >= job.depth) {
            saved = { ...targetMeta, upgraded: false, reused: true };
          } else if (targetMeta) {
            saved = saveUpgrade(job.upgradeGameId);
          } else {
            saved = store.saveGame(analysisData, {
              archived: true,
              category: job.category,
              source: 'web-upload',
            });
          }
        } else {
          saved = store.saveGame(analysisData, {
            archived: true,
            category: job.category,
            source: 'web-upload',
          });
        }
      } else {
        saved = store.saveGame(analysisData, {
          archived: false,
          category: job.category,
          source: 'web-upload',
        });
      }
      job.status = 'done';
      job.gameId = saved.id;
      job.game = saved;
      job.updatedAt = new Date().toISOString();
      job.finishedAt = Date.now();
      broadcastJobEvent(job, 'done', publicJobView(job));
      closeJobListeners(job);
      if (!saved.reused) {
        launchBackgroundCommentary(saved.id, { force: Boolean(saved.upgraded), lang: job.lang || 'zh' });
      }
    })
    .catch((err) => {
      console.error(`[job ${job.id}] Failed:`, err.message);
      job.status = 'error';
      job.error = err ? translateError(err, job.lang || 'zh') : t(job.lang || 'zh', 'analyze_failed');
      job.updatedAt = new Date().toISOString();
      job.finishedAt = Date.now();
      broadcastJobEvent(job, 'job_error', publicJobView(job));
      closeJobListeners(job);
    })
    .finally(() => {
      activeJobId = null;
      job.pgn = null;
      if (jobQueue.length > 0) {
        setTimeout(scheduleJobs, 10);
      } else {
        maybeCompleteDrain();
      }
    });
}

function cleanupOldJobs() {
  const now = Date.now();
  for (const [id, job] of jobs.entries()) {
    if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS && job.listeners.size === 0) {
      jobs.delete(id);
    }
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function rejectOversizedBody(req, res, error) {
  const body = JSON.stringify({ error });
  res.writeHead(413, {
    'Content-Type': MIME_TYPES['.json'],
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    Connection: 'close',
  });
  res.write(body);
  if (req.readableEnded) return res.end();

  const close = () => res.end();
  const deadline = setTimeout(close, 1000);
  req.once('end', close);
  res.once('close', () => {
    clearTimeout(deadline);
    req.off('end', close);
  });
  req.resume();
}

function readJsonBody(req, lang = 'zh') {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const tooLarge = () => Object.assign(new Error(t(lang, 'body_too_large')), { status: 413, i18nKey: 'body_too_large' });
    req.on('error', reject);
    if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
      return reject(tooLarge());
    }
    const onData = (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        req.off('data', onData);
        reject(tooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const body = JSON.parse(text);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected object');
        resolve(body);
      } catch (e) {
        reject(Object.assign(new Error(t(lang, 'body_must_be_json')), { status: 400, i18nKey: 'body_must_be_json' }));
      }
    });
  });
}

function resolveStaticFile(root, filePath) {
  function isWithin(parent, child) {
    const rel = path.relative(parent, child);
    return rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  }
  if (!isWithin(root, filePath)) return null;
  try {
    const realPath = fs.realpathSync(filePath);
    return isWithin(fs.realpathSync(root), realPath) && fs.statSync(realPath).isFile() ? realPath : null;
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ELOOP') return null;
    throw err;
  }
}

const WORKER_CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; base-uri 'none'; object-src 'none'";

function serveFile(res, filePath, cacheControl, contentTypeOverride, extraHeaders = {}) {
  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = contentTypeOverride || MIME_TYPES[ext] || 'application/octet-stream';
  const stream = fs.createReadStream(filePath);
  res.on('close', () => stream.destroy());
  stream.on('error', (err) => {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    res.writeHead(err.code === 'ENOENT' ? 404 : 500);
    res.end();
  });
  stream.once('open', () => {
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': cacheControl, ...extraHeaders });
    stream.pipe(res);
  });
}

function servePage(res, name, lang = 'zh') {
  const file = resolveStaticFile(PUBLIC_DIR, path.join(PUBLIC_DIR, name));
  if (!file) return renderNotFoundPage(res, t(lang, 'page_not_found'), lang);
  const html = renderStaticPage(file, lang);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES['.html'],
    'Cache-Control': 'no-cache',
    'Vary': 'Accept-Language, Cookie',
    'Content-Security-Policy': pageCsp(),
  });
  return res.end(html);
}

function escapeNotFoundHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderNotFoundPage(res, msg, lang = 'zh') {
  const norm = normalizeLang(lang) || 'zh';
  const htmlLang = norm === 'en' ? 'en' : 'zh-CN';
  const bodyMsg = escapeNotFoundHtml(msg || t(norm, 'not_found_default_msg'));
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': pageCsp() });
  res.end(`<!doctype html><html lang="${htmlLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeNotFoundHtml(t(norm, 'not_found_title'))}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><style>body{background:#231912;color:#f2e6d2;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:20px;text-align:center}a{color:#e2a45c;text-decoration:none;border:1px solid #4c3a28;padding:10px 18px;border-radius:10px;display:inline-block;margin:8px 6px}</style></head><body><main><h1>${escapeNotFoundHtml(t(norm, 'not_found_heading'))}</h1><p>${bodyMsg}</p><a href="/">${escapeNotFoundHtml(t(norm, 'not_found_back_home'))}</a><a href="/archive">${escapeNotFoundHtml(t(norm, 'not_found_open_archive'))}</a></main></body></html>`);
}

try { store.initStore(); } catch (err) { console.error('[store] Startup failed:', err.message); }
function maintainStore() {
  try { store.cleanupExpiredTempGames(); } catch (err) { console.error('[store] Maintenance failed:', err.message); }
  cleanupOldJobs();
  const now = Date.now();
  pruneAuthFailures(now);
  for (const [id, { failedAt }] of commentaryErrors) {
    if (now - failedAt > JOB_TTL_MS) commentaryErrors.delete(id);
  }
  try {
    for (const key of commentaryGen.keys()) {
      const id = key.split(':')[0];
      if (!commentaryInFlight.has(key) && !store.getGameMeta(id)) commentaryGen.delete(key);
    }
  } catch (err) {
    console.warn('[commentary] Maintenance failed:', err.message);
  }
}
maintainStore();
setInterval(maintainStore, 60 * 60 * 1000).unref();

let chessBundleBuf = null;

const server = http.createServer(async (req, res) => {
  let pathname = '';
  let reqLang = resolveLang(req);
  const method = req.method || 'GET';

  try {
    const url = new URL(req.url || '/', 'http://localhost');
    reqLang = resolveLang(req, url.searchParams.get('lang'));
    pathname = decodeURIComponent(url.pathname);
    const assetCache = url.searchParams.get('v') === assetVersion ?
      'public, max-age=31536000, immutable' : 'no-cache';

    // Health endpoint
    if (method === 'GET' && pathname === '/api/health') {
      try {
        return sendJson(res, 200, {
          ok: true,
          games: store.countArchivedGames(),
          activeJob: Boolean(activeJobId),
          queueLength: jobQueue.length,
          activeCommentary: commentaryInFlight.size,
          draining: isDraining,
          authConfigured: Boolean(ANALYZE_DIGEST || ADMIN_DIGEST),
          auth: PASSCODE_AUTH,
          commentaryEnabled: isCommentaryEnabled(),
        });
      } catch (err) {
        console.error('[store] Health check failed:', err.message);
        return sendJson(res, 503, { ok: false, error: t(reqLang, 'storage_unavailable') });
      }
    }

    // Vendor assets (immutable)
    if (method === 'GET' && pathname === '/assets/vendor/chess-bundle.js') {
      if (!chessBundleBuf) chessBundleBuf = Buffer.from(getChessBundleJs(), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': assetCache,
      });
      return res.end(chessBundleBuf);
    }
    if (method === 'GET' && pathname === '/assets/vendor/sf-lite-worker.js') {
      return serveFile(
        res,
        resolveStaticFile(PUBLIC_DIR, path.join(PUBLIC_DIR, 'assets', 'vendor', 'sf-lite-worker.js')),
        assetCache,
        'application/javascript; charset=utf-8',
        { 'Content-Security-Policy': WORKER_CSP }
      );
    }
    if (method === 'GET' && pathname === '/assets/vendor/stockfish-19-lite-single.js') {
      return serveFile(
        res,
        resolveStaticFile(SF_LITE_DIR, path.join(SF_LITE_DIR, 'stockfish-19-lite-single.js')),
        assetCache,
        'application/javascript; charset=utf-8',
        { 'Content-Security-Policy': WORKER_CSP }
      );
    }
    if (method === 'GET' && pathname === '/assets/vendor/stockfish-19-lite-single.wasm') {
      return serveFile(
        res,
        resolveStaticFile(SF_LITE_DIR, path.join(SF_LITE_DIR, 'stockfish-19-lite-single.wasm')),
        assetCache,
        'application/wasm'
      );
    }

    // Pages
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return servePage(res, 'index.html', reqLang);
    }
    if (method === 'GET' && ['/archive', '/archive/', '/archive.html'].includes(pathname)) {
      return servePage(res, 'archive.html', reqLang);
    }
    const gamePageMatch = pathname.match(/^\/game\/([a-zA-Z0-9_-]+)$/);
    if (method === 'GET' && gamePageMatch) {
      const id = gamePageMatch[1];
      const found = store.getGame(id);
      if (!found) return renderNotFoundPage(res, t(reqLang, 'game_not_found_review'), reqLang);
      const nonce = crypto.randomBytes(16).toString('base64');
      const statusByLang = {
        zh: getCommentaryState(id, found.data, 'zh'),
        en: getCommentaryState(id, found.data, 'en'),
      };
      const commentaryState = {
        ...statusByLang[reqLang],
        statusByLang,
      };
      const html = renderWebReviewPage(found.meta, found.data, nonce, PASSCODE_AUTH, commentaryState, reqLang);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Vary': 'Accept-Language, Cookie',
        'Content-Security-Policy': pageCsp(nonce),
      });
      return res.end(html);
    }

    // Public archive API
    if (method === 'GET' && pathname === '/api/games') {
      return sendJson(res, 200, { ...store.listArchivedGames(), auth: PASSCODE_AUTH });
    }

    // Download offline standalone HTML
    const dlMatch = pathname.match(/^\/api\/games\/([a-zA-Z0-9_-]+)\/download$/);
    if (method === 'GET' && dlMatch) {
      const id = dlMatch[1];
      const found = store.getGame(id);
      if (!found) return sendJson(res, 404, { error: t(reqLang, 'game_not_found') });
      const html = renderOfflineReviewPage(found.data, reqLang);
      const fname = buildDownloadFilename(found.meta);
      const encodedName = encodeURIComponent(fname);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="review.html"; filename*=UTF-8''${encodedName}`,
        'Cache-Control': 'no-store',
        'Vary': 'Accept-Language, Cookie',
      });
      return res.end(html);
    }

    // Passcode verify endpoint
    if (method === 'POST' && pathname === '/api/auth/verify') {
      const body = await readJsonBody(req, reqLang);
      const lang = resolveLang(req, body.lang ?? url.searchParams.get('lang'));
      if (body.scope !== undefined && body.scope !== 'admin' && body.scope !== 'analyze') {
        return sendJson(res, 400, { error: t(lang, 'invalid_auth_scope') });
      }
      const auth = verifyPasscode(req, body.passcode, body.scope, lang);
      if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });
      return sendJson(res, 200, { ok: true });
    }

    // Analyze PGN endpoint
    if (method === 'POST' && pathname === '/api/analyze') {
      const body = await readJsonBody(req, reqLang);
      const lang = resolveLang(req, body.lang ?? url.searchParams.get('lang'));
      if (isDraining) {
        logAnalyzeAccess(req, { lang, outcome: 'draining' });
        return sendJson(res, 503, { error: t(lang, 'server_draining') }, { 'Retry-After': '5' });
      }
      const auth = verifyPasscode(req, body.passcode, 'analyze', lang);
      if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
      if (!PASSCODE_AUTH.analyzeRequired && !checkAnalyzeRateLimit(getClientIp(req))) {
        logAnalyzeAccess(req, { lang, outcome: 'rate_limited' });
        return sendJson(res, 429, { error: t(lang, 'analyze_rate_limited') });
      }

      const pgn = typeof body.pgn === 'string' ? body.pgn.trim() : '';
      if (!pgn) {
        logAnalyzeAccess(req, { lang, outcome: 'invalid_pgn' });
        return sendJson(res, 400, { error: t(lang, 'pgn_required') });
      }
      if (Buffer.byteLength(pgn, 'utf8') > MAX_PGN_BYTES) {
        return sendJson(res, 413, { error: t(lang, 'pgn_too_large') });
      }

      const { parsePgn } = require('./analyzer');
      let parsed;
      try {
        parsed = parsePgn(pgn);
      } catch (e) {
        logAnalyzeAccess(req, { lang, outcome: 'invalid_pgn' });
        return sendJson(res, 400, { error: e ? translateError(e, lang) : t(lang, 'pgn_parse_failed') });
      }

      const requestedDepth = Number(body.depth);
      const depth = ALLOWED_DEPTHS.has(requestedDepth) ? requestedDepth : STANDARD_DEPTH;
      const saveToArchive = body.saveToArchive !== false;
      const category = typeof body.category === 'string' && VALID_CATEGORY_IDS.has(body.category)
        ? body.category
        : 'auto';
      const whiteName = String(parsed.headers.White || '白方').trim();
      const blackName = String(parsed.headers.Black || '黑方').trim();
      const players = `${whiteName} vs ${blackName}`;
      const fingerprint = computeGameFingerprint({
        white: whiteName,
        black: blackName,
        startFen: parsed.startFen,
        moves: parsed.plies,
      });

      const existing = store.findArchivedByFingerprint(fingerprint);
      if (existing && (existing.depth || 0) >= depth) {
        logAnalyzeAccess(req, { lang, outcome: 'reused', gameId: existing.id, players });
        return sendJson(res, 200, {
          duplicate: true,
          reused: true,
          gameId: existing.id,
          existingDepth: existing.depth,
          rememberPasscode: auth.rememberPasscode,
          message: t(lang, 'duplicate_reused', { depth: existing.depth }),
        });
      }
      const upgradeGameId = (existing && saveToArchive && (existing.depth || 0) < depth) ? existing.id : null;

      for (const active of jobs.values()) {
        if ((active.status === 'queued' || active.status === 'running') &&
            active.fingerprint === fingerprint &&
            active.depth >= depth &&
            (!saveToArchive || active.saveToArchive)) {
          logAnalyzeAccess(req, { lang, outcome: 'joined', jobId: active.id, players });
          return sendJson(res, 202, {
            jobId: active.id,
            status: active.status,
            queuePosition: publicJobView(active).queuePosition,
            joinedExisting: true,
            rememberPasscode: auth.rememberPasscode,
          });
        }
      }

      if (jobQueue.length >= MAX_QUEUE_SIZE) {
        logAnalyzeAccess(req, { lang, outcome: 'queue_full', players });
        return sendJson(res, 429, { error: t(lang, 'queue_full') });
      }

      const jobId = 'j-' + crypto.randomBytes(6).toString('hex');
      const nowIso = new Date().toISOString();
      const job = {
        id: jobId,
        status: 'queued',
        lang,
        pgn,
        fingerprint,
        upgradeGameId,
        depth,
        saveToArchive,
        category,
        progress: { done: 0, total: 0, plies: 0, depth, elapsedMs: 0, phase: 'queued' },
        gameId: null,
        error: null,
        listeners: new Set(),
        createdAt: nowIso,
        updatedAt: nowIso,
        finishedAt: null,
      };
      jobs.set(jobId, job);
      jobQueue.push(jobId);
      logAnalyzeAccess(req, { lang, outcome: 'queued', jobId: job.id, saveToArchive, players });
      scheduleJobs();

      return sendJson(res, 202, {
        jobId: job.id,
        status: job.status,
        queuePosition: publicJobView(job).queuePosition,
        rememberPasscode: auth.rememberPasscode,
      });
    }

    // Job status JSON
    const jobMatch = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9_-]+)$/);
    if (method === 'GET' && jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) return sendJson(res, 404, { error: t(reqLang, 'job_missing') });
      return sendJson(res, 200, publicJobView(job));
    }

    // Job SSE stream
    const sseMatch = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9_-]+)\/stream$/);
    if (method === 'GET' && sseMatch) {
      const job = jobs.get(sseMatch[1]);
      if (!job) return sendJson(res, 404, { error: t(reqLang, 'job_missing') });
      if (job.listeners.size >= MAX_JOB_LISTENERS) {
        return sendJson(res, 429, { error: t(reqLang, 'job_listeners_full') });
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const snapshot = publicJobView(job);
      if (job.status === 'done' || job.status === 'error') {
        const eventName = job.status === 'done' ? 'done' : 'job_error';
        return res.end(`event: ${eventName}\ndata: ${JSON.stringify(snapshot)}\n\n`);
      }
      job.listeners.add(res);

      const heartbeat = setInterval(() => writeJobEvent(res, ': ping\n\n'), 15000);
      const cleanup = () => {
        clearInterval(heartbeat);
        job.listeners.delete(res);
      };
      res.on('close', cleanup);
      res.on('error', () => {
        cleanup();
        res.destroy();
      });
      writeJobEvent(res, `event: progress\ndata: ${JSON.stringify(snapshot)}\n\n`);
      return;
    }

    // Promote temp game to archive
    const archiveMatch = pathname.match(/^\/api\/games\/([a-zA-Z0-9_-]+)\/archive$/);
    if (method === 'POST' && archiveMatch) {
      const body = await readJsonBody(req, reqLang);
      const lang = resolveLang(req, body.lang ?? url.searchParams.get('lang'));
      if (isDraining) {
        return sendJson(res, 503, { error: t(lang, 'server_draining') }, { 'Retry-After': '5' });
      }
      const auth = verifyPasscode(req, body.passcode, 'analyze', lang);
      if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
      const id = archiveMatch[1];
      if (!isValidGameId(id)) return sendJson(res, 400, { error: t(lang, 'invalid_game_id') });
      const requestedCategory = typeof body.category === 'string' && VALID_CATEGORY_IDS.has(body.category)
        ? body.category
        : undefined;
      const result = store.promoteTempGame(id, requestedCategory);
      if (!result) return sendJson(res, 404, { error: t(lang, 'game_not_found') });
      if (result.upgraded) {
        const targetId = result.game.id;
        const targetData = store.getGame(targetId)?.data;
        const hasOwnFreshCommentary = !result.inheritedCommentary && Boolean(targetData?.commentary || (targetData?.commentaryByLang && Object.keys(targetData.commentaryByLang).length));
        if (hasOwnFreshCommentary) {
          invalidateCommentary(targetId);
        } else if (isCommentaryEnabled()) {
          launchBackgroundCommentary(targetId, { force: true, lang });
        }
      }
      return sendJson(res, 200, {
        ok: true,
        game: result.game,
        duplicate: result.duplicate,
        upgraded: result.upgraded,
      });
    }

    // Bilingual AI commentary API
    const commentaryMatch = pathname.match(/^\/api\/games\/(.*)\/commentary$/);
    if ((method === 'GET' || method === 'POST') && commentaryMatch) {
      const body = method === 'POST' ? await readJsonBody(req, reqLang) : null;
      const lang = resolveLang(req, method === 'POST' ? (body.lang ?? url.searchParams.get('lang')) : url.searchParams.get('lang'));
      if (method === 'POST' && !isCommentaryEnabled()) {
        return sendJson(res, 503, { error: t(lang, 'commentary_unconfigured') });
      }
      const id = commentaryMatch[1];
      if (!isValidGameId(id)) return sendJson(res, 400, { error: t(lang, 'invalid_game_id') });
      const found = store.getGame(id);
      if (!found) return sendJson(res, 404, { error: t(lang, 'game_not_found') });
      if (method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          ...getCommentaryState(id, found.data, lang),
          commentary: getCommentaryForLang(found.data, lang),
        });
      }
      const force = Boolean(body.force);
      const key = commentaryKey(id, lang);
      const hasError = commentaryErrors.has(key);
      let pending = commentaryInFlight.get(key)?.promise;
      const existingForLang = getCommentaryForLang(found.data, lang);
      if (!force && !hasError && !pending && existingForLang) {
        return sendJson(res, 200, { ok: true, cached: true, commentary: existingForLang });
      }
      try {
        if (force || hasError || !pending) {
          if (isDraining) {
            return sendJson(res, 503, { error: t(lang, 'server_draining') }, { 'Retry-After': '5' });
          }
          if (!checkCommentaryRateLimit(getClientIp(req))) {
            return sendJson(res, 429, { error: t(lang, 'commentary_rate_limited') });
          }
          pending = startBackgroundCommentary(id, { force: force || hasError, lang });
        }
        for (let attempt = 0; pending && attempt < 5; attempt++) {
          const commentary = await pending;
          if (commentary) return sendJson(res, 200, { ok: true, cached: false, commentary });
          pending = commentaryInFlight.get(key)?.promise;
        }
        const latest = store.getGame(id);
        if (!latest) return sendJson(res, 404, { error: t(lang, 'game_not_found') });
        const latestForLang = getCommentaryForLang(latest.data, lang);
        if (latestForLang) {
          return sendJson(res, 200, { ok: true, cached: false, commentary: latestForLang });
        }
      } catch (err) {
        if (err && err.status === 404) return sendJson(res, 404, { error: translateError(err, lang) });
      }
      return sendJson(res, 502, { error: t(lang, 'commentary_failed') });
    }

    // Update category or delete game (admin passcode required when configured)
    const mutateGameMatch = pathname.match(/^\/api\/games\/([a-zA-Z0-9_-]+)$/);
    if (mutateGameMatch && method === 'PATCH') {
      const body = await readJsonBody(req, reqLang);
      const lang = resolveLang(req, body.lang ?? url.searchParams.get('lang'));
      if (isDraining) {
        return sendJson(res, 503, { error: t(lang, 'server_draining') }, { 'Retry-After': '5' });
      }
      const auth = verifyPasscode(req, body.passcode, 'admin', lang);
      if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
      const id = mutateGameMatch[1];
      if (!isValidGameId(id)) return sendJson(res, 400, { error: t(lang, 'invalid_game_id') });
      if (!VALID_CATEGORY_IDS.has(body.category)) {
        return sendJson(res, 400, { error: t(lang, 'invalid_category') });
      }
      const updated = store.updateGameCategory(id, body.category);
      if (!updated) return sendJson(res, 404, { error: t(lang, 'game_not_found') });
      return sendJson(res, 200, { ok: true, game: updated });
    }
    if (mutateGameMatch && method === 'DELETE') {
      const body = await readJsonBody(req, reqLang);
      const lang = resolveLang(req, body.lang ?? url.searchParams.get('lang'));
      if (isDraining) {
        return sendJson(res, 503, { error: t(lang, 'server_draining') }, { 'Retry-After': '5' });
      }
      const auth = verifyPasscode(req, body.passcode, 'admin', lang);
      if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
      const id = mutateGameMatch[1];
      if (!isValidGameId(id)) return sendJson(res, 400, { error: t(lang, 'invalid_game_id') });
      const removed = store.deleteGame(id);
      if (!removed) return sendJson(res, 404, { error: t(lang, 'game_not_found') });
      invalidateCommentary(id);
      return sendJson(res, 200, { ok: true });
    }

    // Shared piece and sound assets (from root folders)
    if (method === 'GET' && pathname.startsWith('/assets/pieces/')) {
      const file = pathname.slice('/assets/pieces/'.length);
      return serveFile(res, resolveStaticFile(PIECES_DIR, path.resolve(PIECES_DIR, file)), assetCache);
    }
    if (method === 'GET' && pathname.startsWith('/assets/sounds/')) {
      const file = pathname.slice('/assets/sounds/'.length);
      return serveFile(res, resolveStaticFile(SOUNDS_DIR, path.resolve(SOUNDS_DIR, file)), assetCache);
    }

    // Static assets under public/
    if (method === 'GET') {
      const relPath = pathname.replace(/^\/+/, '');
      const resolved = resolveStaticFile(PUBLIC_DIR, path.resolve(PUBLIC_DIR, relPath));
      if (resolved) return serveFile(res, resolved, assetCache);
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: t(reqLang, 'api_not_found') });
    }
    return renderNotFoundPage(res, t(reqLang, 'page_not_found'), reqLang);
  } catch (err) {
    const status = err.status || (err instanceof URIError || err.code === 'ERR_INVALID_URL' ? 400 : 500);
    if (status === 500) console.error(`[${method} ${pathname}]`, err);
    if (!res.headersSent) {
      const localized = status === 500 ? t(reqLang, 'internal_error') : translateError(err, reqLang);
      if (status === 413) return rejectOversizedBody(req, res, localized);
      if (pathname.startsWith('/api/')) {
        sendJson(res, status, { error: localized });
      } else {
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(status === 400 ? 'Bad Request' : 'Internal Server Error');
      }
    }
  }
});

function beginGracefulShutdown(signal, { exitProcess = true, timeoutMs = SHUTDOWN_TIMEOUT_MS } = {}) {
  if (drainPromise) return drainPromise;
  isDraining = true;
  console.log(
    `[chess-review] Received ${signal}, draining ` +
    `(activeJob=${Boolean(activeJobId)}, queue=${jobQueue.length}, activeCommentary=${commentaryInFlight.size})`
  );

  drainPromise = new Promise((resolve) => {
    let finalized = false;
    let drainTimer = null;

    const finalize = (reason) => {
      if (finalized) return;
      finalized = true;
      drainCheck = null;
      if (drainTimer) clearTimeout(drainTimer);
      clearTimeout(forceTimer);
      console.log(`[chess-review] Shutdown finalizing (${reason})`);

      const finish = () => {
        if (exitProcess) {
          process.exit(reason === 'timeout' ? 1 : 0);
        } else {
          resolve({ reason });
        }
      };

      const closeFallback = setTimeout(() => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        finish();
      }, 2000);
      closeFallback.unref();

      if (server.listening) {
        server.close(() => {
          clearTimeout(closeFallback);
          finish();
        });
        if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
      } else {
        clearTimeout(closeFallback);
        finish();
      }
    };

    const forceTimer = setTimeout(() => finalize('timeout'), timeoutMs);
    forceTimer.unref();

    drainCheck = () => {
      if (drainTimer) clearTimeout(drainTimer);
      drainTimer = setTimeout(() => {
        if (!hasPendingWork()) finalize('drained');
      }, 50);
      drainTimer.unref();
    };

    if (!hasPendingWork()) {
      finalize('idle');
    }
  });

  return drainPromise;
}

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`[chess-review] Listening on http://${HOST}:${server.address().port}`);
    console.log(`[chess-review] Data dir: ${store.DATA_DIR} | Auth configured: ${Boolean(ANALYZE_DIGEST || ADMIN_DIGEST)}`);
  });
  process.on('SIGTERM', () => beginGracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => beginGracefulShutdown('SIGINT'));
}

module.exports = { server, beginGracefulShutdown, hasPendingWork };
