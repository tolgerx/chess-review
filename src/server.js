'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const store = require('./store');
const { analyzePgn, ALLOWED_DEPTHS } = require('./analyzer');
const { isCommentaryEnabled, generateGameCommentary } = require('./commentary');
const {
  assetVersion,
  renderStaticPage,
  getChessBundleJs,
  renderWebReviewPage,
  renderOfflineReviewPage,
  buildDownloadFilename,
} = require('./renderer');
const { VALID_CATEGORY_IDS, computeGameFingerprint, isValidGameId } = require('./game-utils');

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

// Pre-compute SHA-256 digest of configured passcode for constant-time comparison
function sha256(str) {
  return crypto.createHash('sha256').update(String(str), 'utf8').digest();
}

const ANALYZE_DIGEST = ANALYZE_PASSCODE ? sha256(ANALYZE_PASSCODE) : null;
const ADMIN_DIGEST = ADMIN_PASSCODE ? sha256(ADMIN_PASSCODE) : null;

// Per-IP failed auth rate limiter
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
  const realIp = typeof req.headers['x-real-ip'] === 'string' ? req.headers['x-real-ip'].trim() : '';
  return trusted && net.isIP(realIp) ? normalizeIp(realIp) : peer;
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
  // Entries are kept in insertion order with fixed expiry windows.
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
const COMMENTARY_ERROR = '点评生成失败，请稍后重试';
const analyzeSubmissions = new Map();
const commentarySubmissions = new Map();
const commentaryInFlight = new Map();
const commentaryGen = new Map();
const commentaryErrors = new Map();

function getCommentaryStatus(id, data) {
  if (commentaryInFlight.has(id)) return 'pending';
  if (data?.commentary) return 'ready';
  if (commentaryErrors.has(id)) return 'error';
  return 'idle';
}

function getCommentaryState(id, data) {
  const status = getCommentaryStatus(id, data);
  return {
    enabled: isCommentaryEnabled(),
    status,
    error: status === 'error' ? (commentaryErrors.get(id)?.message || COMMENTARY_ERROR) : null,
  };
}

function invalidateCommentary(id) {
  commentaryGen.set(id, (commentaryGen.get(id) || 0) + 1);
  commentaryInFlight.delete(id);
  commentaryErrors.delete(id);
}

function startBackgroundCommentary(id, { force = false } = {}) {
  if (!isCommentaryEnabled() || !isValidGameId(id)) return null;
  const found = store.getGame(id);
  if (!found) return null;
  const pending = commentaryInFlight.get(id);
  if (!force && pending) return pending.promise;
  if (!force && found.data?.commentary) return null;

  const token = (commentaryGen.get(id) || 0) + 1;
  commentaryGen.set(id, token);
  commentaryErrors.delete(id);
  const promise = Promise.resolve()
    .then(() => generateGameCommentary(found.data))
    .then((commentary) => {
      if (commentaryGen.get(id) !== token) return null;
      const saved = store.saveGameCommentary(id, commentary);
      if (!saved) {
        const err = new Error('对局不存在或已过期');
        err.status = 404;
        throw err;
      }
      commentaryErrors.delete(id);
      return saved;
    })
    .catch((err) => {
      if (commentaryGen.get(id) === token) {
        commentaryErrors.set(id, { message: COMMENTARY_ERROR, failedAt: Date.now() });
        if (commentaryErrors.size > MAX_COMMENTARY_ERRORS) {
          commentaryErrors.delete(commentaryErrors.keys().next().value);
        }
        console.warn(`[commentary ${id}] Failed:`, err.message);
      }
      throw err;
    })
    .finally(() => {
      if (commentaryInFlight.get(id)?.token === token) commentaryInFlight.delete(id);
    });
  commentaryInFlight.set(id, { promise, token, startedAt: Date.now() });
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

function verifyPasscode(req, bodyPasscode, scope = 'analyze') {
  const adminOnly = scope === 'admin';
  if (adminOnly && !ADMIN_DIGEST) {
    return { ok: true, rememberPasscode: false };
  }
  if (!adminOnly && !ANALYZE_DIGEST && !ADMIN_DIGEST) {
    return { ok: true, rememberPasscode: false };
  }
  const ip = scope + ':' + getClientIp(req);
  if (isRateLimited(ip)) {
    return { ok: false, status: 429, error: '口令错误次数过多，请 10 分钟后再试' };
  }
  const headerCode = typeof req.headers['x-passcode'] === 'string' ? req.headers['x-passcode'] : '';
  const candidate = (typeof bodyPasscode === 'string' ? bodyPasscode : headerCode).trim();
  if (!candidate) {
    return { ok: false, status: 401, error: '请输入口令' };
  }
  const digest = sha256(candidate);
  const adminMatch = ADMIN_DIGEST && crypto.timingSafeEqual(digest, ADMIN_DIGEST);
  const analyzeMatch = !adminOnly && ANALYZE_DIGEST && crypto.timingSafeEqual(digest, ANALYZE_DIGEST);
  if (!adminMatch && !analyzeMatch) {
    recordAuthFailure(ip);
    return { ok: false, status: 401, error: '口令不正确' };
  }
  clearAuthFailures(ip);
  return { ok: true, rememberPasscode: Boolean(analyzeMatch && (process.env.ADMIN_PASSCODE === undefined || !adminMatch)) };
}

// Job queue (max 1 active Stockfish job at a time)
const jobs = new Map();
const jobQueue = [];
let activeJobId = null;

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
  // Drop stalled or broken streams. Clients can read the latest state by polling.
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

  // Notify remaining queued jobs of updated positions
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
        // Keep the previous commentary visible while the deeper analysis gets its own.
        const previous = isCommentaryEnabled() && store.getGame(id)?.data?.commentary;
        return store.saveGame(previous ? { ...analysisData, commentary: previous } : analysisData, {
          archived: true,
          replaceId: id,
          source: 'web-upload',
        });
      };
      let saved;
      if (job.upgradeGameId && store.getGameMeta(job.upgradeGameId)) {
        saved = saveUpgrade(job.upgradeGameId);
      } else if (job.saveToArchive) {
        const existing = job.fingerprint ? store.findArchivedByFingerprint(job.fingerprint) : null;
        if (existing && (existing.depth || 0) >= job.depth) {
          saved = existing;
        } else if (existing) {
          saved = saveUpgrade(existing.id);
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
      launchBackgroundCommentary(saved.id, { force: Boolean(saved.upgraded) });
    })
    .catch((err) => {
      console.error(`[job ${job.id}] Failed:`, err.message);
      job.status = 'error';
      job.error = err && err.message ? err.message : '分析失败';
      job.updatedAt = new Date().toISOString();
      job.finishedAt = Date.now();
      broadcastJobEvent(job, 'job_error', publicJobView(job));
      closeJobListeners(job);
    })
    .finally(() => {
      activeJobId = null;
      job.pgn = null; // drop raw PGN from RAM once done
      setTimeout(scheduleJobs, 10);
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

// Helpers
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

  // Flush the full response, then give in-flight upload bytes time to drain.
  // Closing immediately can reset the socket before the client reads the 413.
  const close = () => res.end();
  const deadline = setTimeout(close, 1000);
  req.once('end', close);
  res.once('close', () => {
    clearTimeout(deadline);
    req.off('end', close);
  });
  req.resume();
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const tooLarge = () => Object.assign(new Error('请求体过大（上限 512 KB）'), { status: 413 });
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
        reject(Object.assign(new Error('请求体必须为 JSON 对象'), { status: 400 }));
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

function servePage(res, name) {
  const file = resolveStaticFile(PUBLIC_DIR, path.join(PUBLIC_DIR, name));
  if (!file) return renderNotFoundPage(res, '页面不存在。');
  const html = renderStaticPage(file);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES['.html'],
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': pageCsp(),
  });
  return res.end(html);
}

function renderNotFoundPage(res, msg) {
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': pageCsp() });
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>未找到 · 国际象棋复盘</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><style>body{background:#231912;color:#f2e6d2;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:20px;text-align:center}a{color:#e2a45c;text-decoration:none;border:1px solid #4c3a28;padding:10px 18px;border-radius:10px;display:inline-block;margin:8px 6px}</style></head><body><main><h1>404 · 未找到</h1><p>${String(msg || '该对局可能已过期或被删除。')}</p><a href="/">返回在线分析</a><a href="/archive">打开历史档案</a></main></body></html>`);
}

// Initialize store & periodic maintenance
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
    for (const id of commentaryGen.keys()) {
      if (!commentaryInFlight.has(id) && !store.getGameMeta(id)) commentaryGen.delete(id);
    }
  } catch (err) {
    console.warn('[commentary] Maintenance failed:', err.message);
  }
}
maintainStore();
setInterval(maintainStore, 60 * 60 * 1000).unref();

// Lazy-loaded vendor buffers
let chessBundleBuf = null;

const server = http.createServer(async (req, res) => {
  let pathname = '';
  const method = req.method || 'GET';

  try {
    const url = new URL(req.url || '/', 'http://localhost');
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
          authConfigured: Boolean(ANALYZE_DIGEST || ADMIN_DIGEST),
          auth: PASSCODE_AUTH,
          commentaryEnabled: isCommentaryEnabled(),
        });
      } catch (err) {
        console.error('[store] Health check failed:', err.message);
        return sendJson(res, 503, { ok: false, error: '对局存储不可用' });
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
      return servePage(res, 'index.html');
    }
    if (method === 'GET' && ['/archive', '/archive/', '/archive.html'].includes(pathname)) {
      return servePage(res, 'archive.html');
    }
    const gamePageMatch = pathname.match(/^\/game\/([a-zA-Z0-9_-]+)$/);
    if (method === 'GET' && gamePageMatch) {
      const id = gamePageMatch[1];
      const found = store.getGame(id);
      if (!found) return renderNotFoundPage(res, '未找到该复盘对局，可能已过期或已被删除。');
      const nonce = crypto.randomBytes(16).toString('base64');
      const html = renderWebReviewPage(found.meta, found.data, nonce, PASSCODE_AUTH, getCommentaryState(id, found.data));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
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
      if (!found) return sendJson(res, 404, { error: '未找到该对局' });
      const html = renderOfflineReviewPage(found.data);
      const fname = buildDownloadFilename(found.meta);
      const asciiFallback = `${found.meta.date || 'game'}-${id}.html`.replace(/[^a-zA-Z0-9._-]/g, '_');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fname)}`,
        'Cache-Control': 'no-store',
      });
      return res.end(html);
    }

    // Passcode verify endpoint
    if (method === 'POST' && pathname === '/api/auth/verify') {
      const body = await readJsonBody(req);
      if (body.scope !== undefined && body.scope !== 'admin' && body.scope !== 'analyze') {
        return sendJson(res, 400, { error: '无效的口令验证范围' });
      }
      const auth = verifyPasscode(req, body.passcode, body.scope);
      if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });
      return sendJson(res, 200, { ok: true });
    }

    // Analyze PGN endpoint (passcode optional depending on server env)
    if (method === 'POST' && pathname === '/api/analyze') {
      const body = await readJsonBody(req);
      const auth = verifyPasscode(req, body.passcode);
      if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
      if (!PASSCODE_AUTH.analyzeRequired && !checkAnalyzeRateLimit(getClientIp(req))) {
        return sendJson(res, 429, { error: '提交过于频繁，请稍后再试' });
      }

      const pgn = typeof body.pgn === 'string' ? body.pgn.trim() : '';
      if (!pgn) return sendJson(res, 400, { error: '请粘贴 PGN 棋谱或上传 .pgn 文件' });
      if (Buffer.byteLength(pgn, 'utf8') > MAX_PGN_BYTES) {
        return sendJson(res, 413, { error: 'PGN 内容过大（上限 256 KB）' });
      }

      if (jobQueue.length >= MAX_QUEUE_SIZE) {
        return sendJson(res, 429, { error: '当前排队任务已满，请稍后再试' });
      }

      // Validate PGN synchronously before queuing so user gets instant feedback
      const { parsePgn } = require('./analyzer');
      let parsed;
      try {
        parsed = parsePgn(pgn);
      } catch (e) {
        return sendJson(res, 400, { error: e.message || 'PGN 解析失败' });
      }

      const depth = ALLOWED_DEPTHS.has(Number(body.depth)) ? Number(body.depth) : 18;
      const saveToArchive = body.saveToArchive !== false;
      const category = typeof body.category === 'string' ? body.category : 'auto';
      const fingerprint = computeGameFingerprint({
        white: String(parsed.headers.White || '白方').trim(),
        black: String(parsed.headers.Black || '黑方').trim(),
        startFen: parsed.startFen,
        moves: parsed.plies,
      });

      // Deduplicate against already-archived games
      const existing = store.findArchivedByFingerprint(fingerprint);
      if (existing && (existing.depth || 0) >= depth) {
        return sendJson(res, 200, {
          duplicate: true,
          reused: true,
          gameId: existing.id,
          existingDepth: existing.depth,
          rememberPasscode: auth.rememberPasscode,
          message: `档案中已存在相同对局（深度 d${existing.depth}），直接为你打开`,
        });
      }
      const upgradeGameId = (existing && saveToArchive && (existing.depth || 0) < depth) ? existing.id : null;

      // Join identical in-flight or queued analysis job
      for (const active of jobs.values()) {
        if ((active.status === 'queued' || active.status === 'running') &&
            active.fingerprint === fingerprint &&
            active.depth >= depth &&
            (!saveToArchive || active.saveToArchive)) {
          return sendJson(res, 202, {
            jobId: active.id,
            status: active.status,
            queuePosition: publicJobView(active).queuePosition,
            joinedExisting: true,
            rememberPasscode: auth.rememberPasscode,
          });
        }
      }

      const jobId = 'j-' + crypto.randomBytes(6).toString('hex');
      const nowIso = new Date().toISOString();
      const job = {
        id: jobId,
        status: 'queued',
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
      if (!job) return sendJson(res, 404, { error: '任务不存在或已过期' });
      return sendJson(res, 200, publicJobView(job));
    }

    // Job SSE stream
    const sseMatch = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9_-]+)\/stream$/);
    if (method === 'GET' && sseMatch) {
      const job = jobs.get(sseMatch[1]);
      if (!job) return sendJson(res, 404, { error: '任务不存在或已过期' });
      if (job.listeners.size >= MAX_JOB_LISTENERS) {
        return sendJson(res, 429, { error: '任务进度连接已满' });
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

    // Promote temp game to archive (passcode required)
    const archiveMatch = pathname.match(/^\/api\/games\/([a-zA-Z0-9_-]+)\/archive$/);
    if (method === 'POST' && archiveMatch) {
      const body = await readJsonBody(req);
      const auth = verifyPasscode(req, body.passcode);
      if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
      const id = archiveMatch[1];
      if (!isValidGameId(id)) return sendJson(res, 400, { error: '无效的对局 ID' });
      const result = store.promoteTempGame(id, body.category);
      if (!result) return sendJson(res, 404, { error: '未找到该对局' });
      if (result.upgraded) {
        const targetId = result.game.id;
        if (store.getGame(targetId)?.data?.commentary) {
          invalidateCommentary(targetId);
        } else if (isCommentaryEnabled()) {
          launchBackgroundCommentary(targetId, { force: true });
        }
      }
      return sendJson(res, 200, {
        ok: true,
        game: result.game,
        duplicate: result.duplicate,
        upgraded: result.upgraded,
      });
    }

    const commentaryMatch = pathname.match(/^\/api\/games\/(.*)\/commentary$/);
    if ((method === 'GET' || method === 'POST') && commentaryMatch) {
      if (method === 'POST' && !isCommentaryEnabled()) {
        return sendJson(res, 503, { error: '服务器尚未配置点评 API' });
      }
      const id = commentaryMatch[1];
      if (!isValidGameId(id)) return sendJson(res, 400, { error: '无效的对局 ID' });
      const body = method === 'POST' ? await readJsonBody(req) : null;
      const found = store.getGame(id);
      if (!found) return sendJson(res, 404, { error: '未找到该对局' });
      if (method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          ...getCommentaryState(id, found.data),
          commentary: found.data?.commentary || null,
        });
      }
      const force = Boolean(body.force);
      let pending = commentaryInFlight.get(id)?.promise;
      if (!force && !pending && found.data?.commentary) {
        return sendJson(res, 200, { ok: true, cached: true, commentary: found.data.commentary });
      }
      try {
        if (force || !pending) {
          if (!checkCommentaryRateLimit(getClientIp(req))) {
            return sendJson(res, 429, { error: '点评生成过于频繁，请稍后再试' });
          }
          pending = startBackgroundCommentary(id, { force });
        }
        for (let attempt = 0; pending && attempt < 5; attempt++) {
          const commentary = await pending;
          if (commentary) return sendJson(res, 200, { ok: true, cached: false, commentary });
          pending = commentaryInFlight.get(id)?.promise;
        }
        const latest = store.getGame(id);
        if (!latest) return sendJson(res, 404, { error: '未找到该对局' });
        if (latest.data?.commentary) {
          return sendJson(res, 200, { ok: true, cached: false, commentary: latest.data.commentary });
        }
      } catch (err) {
        if (err && err.status === 404) return sendJson(res, 404, { error: err.message });
      }
      return sendJson(res, 502, { error: COMMENTARY_ERROR });
    }

    // Update category or delete game (passcode required)
    const mutateGameMatch = pathname.match(/^\/api\/games\/([a-zA-Z0-9_-]+)$/);
    if (mutateGameMatch && method === 'PATCH') {
      const body = await readJsonBody(req);
      const auth = verifyPasscode(req, body.passcode, 'admin');
      if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
      const id = mutateGameMatch[1];
      if (!isValidGameId(id) || !VALID_CATEGORY_IDS.has(body.category)) {
        return sendJson(res, 400, { error: '无效的对局 ID 或目录分类' });
      }
      const updated = store.updateGameCategory(id, body.category);
      if (!updated) return sendJson(res, 404, { error: '未找到该对局' });
      return sendJson(res, 200, { ok: true, game: updated });
    }
    if (mutateGameMatch && method === 'DELETE') {
      const body = await readJsonBody(req);
      const auth = verifyPasscode(req, body.passcode, 'admin');
      if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
      const id = mutateGameMatch[1];
      if (!isValidGameId(id)) return sendJson(res, 400, { error: '无效的对局 ID' });
      const removed = store.deleteGame(id);
      if (!removed) return sendJson(res, 404, { error: '未找到该对局' });
      invalidateCommentary(id);
      return sendJson(res, 200, { ok: true });
    }

    // Shared pieces & sounds assets served from repo root
    if (method === 'GET' && pathname.startsWith('/assets/pieces/')) {
      const file = pathname.slice('/assets/pieces/'.length);
      const resolved = resolveStaticFile(PIECES_DIR, path.resolve(PIECES_DIR, file));
      if (resolved) return serveFile(res, resolved, assetCache);
    }
    if (method === 'GET' && pathname.startsWith('/assets/sounds/')) {
      const file = pathname.slice('/assets/sounds/'.length);
      const resolved = resolveStaticFile(SOUNDS_DIR, path.resolve(SOUNDS_DIR, file));
      if (resolved) return serveFile(res, resolved, assetCache);
    }

    // Static assets under public/
    if (method === 'GET') {
      const relPath = pathname.replace(/^\/+/, '');
      const resolved = resolveStaticFile(PUBLIC_DIR, path.resolve(PUBLIC_DIR, relPath));
      if (resolved) return serveFile(res, resolved, assetCache);
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'API 接口不存在' });
    }
    return renderNotFoundPage(res, '页面不存在。');
  } catch (err) {
    const status = err.status || (err instanceof URIError || err.code === 'ERR_INVALID_URL' ? 400 : 500);
    if (status === 500) console.error(`[${method} ${pathname}]`, err);
    if (!res.headersSent) {
      if (status === 413) return rejectOversizedBody(req, res, err.message);
      if (pathname.startsWith('/api/')) {
        sendJson(res, status, { error: status === 500 ? '服务器内部错误' : err.message });
      } else {
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(status === 400 ? 'Bad Request' : 'Internal Server Error');
      }
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[chess-review] Listening on http://${HOST}:${server.address().port}`);
  console.log(`[chess-review] Data dir: ${store.DATA_DIR} | Auth configured: ${Boolean(ANALYZE_DIGEST || ADMIN_DIGEST)}`);
});
