'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const vm = require('node:vm');

const { parsePgn, analyzePgn } = require('../src/analyzer');
const { buildCommentaryEndpoint, selectKeyMoves, normalizeCommentary } = require('../src/commentary');
const { applyAliases, classifyGame, computeGameFingerprint, escapeJsonForScript, extractGameTimestamp } = require('../src/game-utils');
const { renderWebReviewPage } = require('../src/renderer');

const root = path.resolve(__dirname, '..');
const analyzeCode = 'analyze-口令';
const adminCode = 'admin-口令';
const blackFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 12';

test('PGN mainline handles glued move numbers, annotations and nested variations', () => {
  const { headers, plies } = parsePgn([
    '[White "A \\"quoted\\" name"]',
    '[Result "*"]',
    '',
    '1.e4{A comment with (; and 0-1} ; ignore ( and [White "elsewhere"]',
    '1...e5 (1...c5 { ) } (1...c6 ; ignore )',
    '1...e6) 2.Nf3) 2.Nf3!$1 2...Nc6 1-0',
  ].join('\n'));
  assert.equal(headers.White, 'A "quoted" name');
  assert.equal(headers.Result, '1-0');
  assert.deepEqual(plies.map((p) => p.san), ['e4', 'e5', 'Nf3', 'Nc6']);
  assert.throws(() => parsePgn('1.e4 (1.d4'), /括号/);
});

test('PGN stops at a result or the next header block and keeps the first game', () => {
  const second = '[White "Second"]\n[Black "Another"]\n[Result "0-1"]\n\n1.d4 0-1';
  for (const ending of ['1/2-1/2', '', '*']) {
    const { headers, plies } = parsePgn('[White "First"]\n\n1.e4 e5 ' + ending + '\n\n' + second);
    assert.equal(headers.White, 'First');
    assert.equal(headers.Black, undefined);
    assert.equal(headers.Result, ending || '*');
    assert.deepEqual(plies.map((p) => p.san), ['e4', 'e5']);
  }
});

test('PGN derives midgame move numbers and colors from the initial FEN', () => {
  const pgn = '[FEN "' + blackFen + '"]\n[SetUp "1"]\n\n12...Nf6 13.e5 Nd5 *';
  assert.deepEqual(parsePgn(pgn).plies.map((p) => [p.moveNo, p.color, p.san]), [
    [12, 'b', 'Nf6'], [13, 'w', 'e5'], [13, 'b', 'Nd5'],
  ]);
});

test('Stockfish analyzes claimable repetition and the continuing position', { timeout: 30_000 }, async () => {
  const pgn = '1.Nf3 Nf6 2.Ng1 Ng8 3.Nf3 Nf6 4.Ng1 Ng8 5.e4 *';
  const data = await analyzePgn(pgn, { depth: 14 });
  assert.equal(data.result, '*');
  assert.equal(data.positions[8].drawClaim, 'threefold');
  assert.equal(data.positions[9].drawClaim, null);
  assert.ok(data.positions.every((p) => p.depth > 0 && p.bestmoveUci));
});

test('sharp tactical game finishes cleanly under movetime cap without timing out', { timeout: 60_000 }, async () => {
  const pgn = '1. e4 e5 2. Bc4 Nf6 3. b4 Bxb4 4. c3 Bd6 5. Nf3 O-O 6. h4 Nxe4 7. Ng5 Nc5 8. Qh5 h6 9. Nxf7 Qe8 10. O-O b5 11. Bd5 c6 12. Bf3 Rxf7 13. d4 exd4 14. cxd4 Nd3 15. Bxh6 gxh6 16. Qxh6 Bf4 17. Qg6+ Rg7 18. Qxe8+ Kh7 19. Be4+ Kh6 20. Qh8+ Rh7 21. Bxh7 Kh5 22. Bxd3+ Kg4 23. f3+ Kg3 1-0';
  const data = await analyzePgn(pgn, { depth: 18, movetimeMs: 1200 });
  assert.equal(data.result, '1-0');
  assert.equal(data.moves.length, 46);
  assert.ok(data.positions.every((p) => p.depth > 0 && p.bestmoveUci));
});

function reviewScripts(html) {
  return Array.from(html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g), (m) => ({ attrs: m[1], code: m[2] }));
}

function readReviewData(html) {
  const declarations = html.match(/const DATA = ([^\r\n]+);\r?\nconst PIECES = ([^\r\n]+);\r?\nconst SOUNDS = ([^\r\n]+);/);
  assert.ok(declarations);
  return declarations.slice(1).map(JSON.parse);
}

function runHeader(html, meta) {
  const main = reviewScripts(html).find((script) => script.code.includes('function renderHeader'));
  const helpers = main.code.slice(main.code.indexOf('  function escHtml'), main.code.indexOf('  function moveNoStr'));
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { style: { display: 'none' } });
      return elements.get(id);
    },
  };
  vm.runInNewContext(helpers + '\nrenderHeader();', {
    meta, DATA: { engine: { name: 'Stockfish 19', depth: 14 } },
    rounds: 1, positions: [], URL, document,
  });
  return elements;
}

test('renderer substitutes once and escapes hostile JSON, title, metadata and source links', () => {
  const hostile = '$& __PIECES_JSON__ <script></script>\u2028\u2029';
  const safe = escapeJsonForScript({ hostile });
  assert.equal(safe, '{"hostile":"$& __PIECES_JSON__ \\u003cscript>\\u003c/script>\\u2028\\u2029"}');
  assert.deepEqual(JSON.parse(safe), { hostile });

  const meta = { id: 't-test', white: hostile, black: 'B', result: '*' };
  const data = { meta: { White: hostile, Link: 'javascript:alert(1)', ECO: hostile } };
  const html = renderWebReviewPage(meta, data, 'example-nonce');
  const [rendered, pieces, sounds] = readReviewData(html);
  assert.deepEqual(rendered, data);
  assert.match(pieces.K, /^\/assets\/pieces\/wK\.webp\?v=[a-f0-9]+$/);
  assert.match(sounds.move, /\.mp3\?v=/);
  assert.match(html, /<title>\$&amp; __PIECES_JSON__ &lt;script&gt;/);
  for (const script of reviewScripts(html)) new vm.Script(script.code);
  const elements = runHeader(html, data.meta);
  assert.equal(elements.get('hWhite').textContent, hostile);
  assert.match(elements.get('hMeta').innerHTML, /&lt;script&gt;/);
  assert.equal(elements.get('origLink').href, undefined);
  assert.equal(runHeader(html, { Link: 'https://example.com/game/1' }).get('origLink').href, 'https://example.com/game/1');
});

test('generic helpers classify games, apply aliases, format timestamps and compute fingerprints', () => {
  assert.equal(classifyGame({ Event: 'Play vs Bot', White: 'Alice', Black: 'Stockfish' }), 'bot');
  assert.equal(classifyGame({ Event: 'Live Chess', White: 'Alice', Black: 'Bob' }), 'match');
  assert.equal(applyAliases({ White: 'old_nick', Black: 'Bob' }, { old_nick: 'Alice' }).White, 'Alice');
  assert.equal(extractGameTimestamp({ UTCDate: '2026.12.18', UTCTime: '07:59:18', Timezone: 'UTC' }).dateTime, '2026-12-18 15:59');
  assert.equal(extractGameTimestamp({ Date: '2026.12.17', EndTime: '4:49:13 GMT+0000' }).dateTime, '2026-12-17 12:49');

  const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const fpA = computeGameFingerprint({ white: 'Alice', black: 'Bob', startFen, uciMoves: ['e2e4', 'e7e5'] });
  const fpB = computeGameFingerprint({ white: ' alice ', black: 'bob', startFen, uciMoves: ['e2e4', 'e7e5'] });
  const fpC = computeGameFingerprint({ white: 'Alice', black: 'Bob', startFen, uciMoves: ['d2d4', 'd7d5'] });
  assert.equal(fpA, fpB);
  assert.notEqual(fpA, fpC);
});

async function startServer(t, { installAnalyzeCode = true, installAdminCode = true, extraEnv = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chess-smoke-'));
  const env = { ...process.env, HOST: '127.0.0.1', PORT: '0', DATA_DIR: dir, ...extraEnv };
  delete env.ANALYZE_PASSCODE;
  delete env.ADMIN_PASSCODE;
  if (installAnalyzeCode) env.ANALYZE_PASSCODE = analyzeCode;
  if (installAdminCode) env.ADMIN_PASSCODE = adminCode;

  const child = spawn(process.execPath, ['src/server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'close');
  t.after(async () => {
    child.kill();
    await exited;
    const resolved = fs.realpathSync(dir);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    fs.rmSync(resolved, { recursive: true, force: true });
  });

  let output = '';
  child.stderr.on('data', (chunk) => { output += chunk; });
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server startup timed out: ' + output)), 10_000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('Server exited (' + code + '): ' + output));
    });
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/Listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
  });
  return { base, dir };
}

function jsonRequest(base, route, method, body) {
  return fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function oversizedChunked(base) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + '/api/analyze', { method: 'POST' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write(Buffer.alloc(256_000, 32));
    req.end(Buffer.alloc(256_001, 32));
  });
}

test('HTTP smoke tests with empty isolated store', { timeout: 60_000 }, async (t) => {
  const { base, dir } = await startServer(t);
  const indexPath = path.join(dir, 'index.json');

  await t.test('malformed URL, oversized bodies and invalid JSON leave server healthy', async () => {
    assert.equal((await fetch(base + '/%E0%A4%A')).status, 400);
    assert.equal((await jsonRequest(base, '/api/analyze', 'POST', { pgn: 'x'.repeat(512_000) })).status, 413);
    assert.equal(await oversizedChunked(base), 413);
    for (const body of [null, [], 'pgn', 1, false]) {
      assert.equal((await jsonRequest(base, '/api/analyze', 'POST', body)).status, 400);
    }
    assert.equal((await fetch(base + '/api/health')).status, 200);
  });

  await t.test('favicon, piece, sound and worker assets serve properly with CSP', async () => {
    for (const [route, expectedType] of [
      ['/favicon.svg', /image\/svg\+xml/],
      ['/favicon-32x32.png', /image\/png/],
      ['/favicon.ico', /image\/x-icon/],
      ['/apple-touch-icon.png', /image\/png/],
      ['/assets/pieces/wK.webp', /image\/webp/],
      ['/assets/sounds/move.mp3', /audio\/mpeg/],
    ]) {
      const resp = await fetch(base + route);
      assert.equal(resp.status, 200, route);
      assert.match(resp.headers.get('content-type') || '', expectedType, route);
    }
    for (const workerPath of ['/assets/vendor/sf-lite-worker.js', '/assets/vendor/stockfish-19-lite-single.js']) {
      const workerResp = await fetch(base + workerPath);
      assert.equal(workerResp.status, 200, workerPath);
      assert.match(workerResp.headers.get('content-security-policy') || '', /script-src 'self' 'wasm-unsafe-eval'/, workerPath);
    }
    for (const route of ['/', '/archive']) {
      const resp = await fetch(base + route);
      assert.match(resp.headers.get('content-security-policy') || '', /script-src 'self';/);
      const html = await resp.text();
      assert.match(html, /favicon\.svg\?v=[a-f0-9]+/);
    }
  });

  await t.test('default archive, dedup, high-depth upgrade, offline download and separate passcodes', async () => {
    const enq = await jsonRequest(base, '/api/analyze', 'POST', {
      passcode: analyzeCode,
      pgn: '[White "Alice"]\n[Black "Bob"]\n\n1.e4 *',
      depth: 14,
    });
    assert.equal(enq.status, 202);
    const { jobId } = await enq.json();
    const stream = await fetch(base + '/api/jobs/' + jobId + '/stream', { signal: AbortSignal.timeout(20_000) });
    assert.match(await stream.text(), /event: done\n/);
    const done = await (await fetch(base + '/api/jobs/' + jobId)).json();
    assert.equal(done.gameId.startsWith('u-'), true);

    // Nonce CSP on web review page (every script tag carries nonce)
    const pageResp = await fetch(base + '/game/' + done.gameId);
    assert.equal(pageResp.status, 200);
    const csp = pageResp.headers.get('content-security-policy') || '';
    const nonceMatch = csp.match(/script-src 'self' 'nonce-([^']+)'/);
    assert.ok(nonceMatch);
    const pageHtml = await pageResp.text();
    assert.ok(reviewScripts(pageHtml).every((s) => s.attrs.includes('nonce="' + nonceMatch[1] + '"')));

    // Standalone offline download includes embedded SVG favicon
    const dlResp = await fetch(base + '/api/games/' + done.gameId + '/download');
    assert.equal(dlResp.status, 200);
    const dlHtml = await dlResp.text();
    assert.match(dlHtml, /rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,/);

    // Dedup same/lower depth reuses existing ID immediately
    const reusedResp = await jsonRequest(base, '/api/analyze', 'POST', {
      passcode: analyzeCode,
      pgn: '[White "Alice"]\n[Black "Bob"]\n\n1. e4 {comment} *',
      depth: 14,
    });
    assert.equal(reusedResp.status, 200);
    assert.equal((await reusedResp.json()).gameId, done.gameId);

    // Dedup higher depth upgrades existing ID in place
    const upResp = await jsonRequest(base, '/api/analyze', 'POST', {
      passcode: analyzeCode,
      pgn: '[White "Alice"]\n[Black "Bob"]\n\n1.e4 *',
      depth: 18,
    });
    assert.equal(upResp.status, 202);
    const upJob = await upResp.json();
    assert.match(await (await fetch(base + '/api/jobs/' + upJob.jobId + '/stream', { signal: AbortSignal.timeout(30_000) })).text(), /event: done\n/);
    const upDone = await (await fetch(base + '/api/jobs/' + upJob.jobId)).json();
    assert.equal(upDone.gameId, done.gameId);
    const games = await (await fetch(base + '/api/games')).json();
    assert.equal(games.counts.all, 1);
    assert.equal(games.games[0].depth, 18);

    // Analyze passcode cannot delete or move; admin passcode can
    assert.equal((await jsonRequest(base, '/api/games/' + done.gameId, 'PATCH', { passcode: analyzeCode, category: 'study' })).status, 401);
    assert.equal((await jsonRequest(base, '/api/games/' + done.gameId, 'DELETE', { passcode: analyzeCode })).status, 401);
    assert.equal((await jsonRequest(base, '/api/games/' + done.gameId, 'PATCH', { passcode: adminCode, category: 'study' })).status, 200);
    assert.equal((await jsonRequest(base, '/api/games/' + done.gameId, 'DELETE', { passcode: adminCode })).status, 200);

    // Corrupt index fails closed
    const original = fs.readFileSync(indexPath);
    try {
      fs.writeFileSync(indexPath, '{"broken":');
      assert.equal((await fetch(base + '/api/health')).status, 503);
      assert.equal((await jsonRequest(base, '/api/analyze', 'POST', { passcode: analyzeCode, pgn: '1.d4 *', depth: 14 })).status, 500);
    } finally {
      fs.writeFileSync(indexPath, original);
    }
    assert.equal((await fetch(base + '/api/health')).status, 200);
  });
});

test('open mode allows analyze, archive, move and delete without passcodes', { timeout: 30_000 }, async (t) => {
  const { base } = await startServer(t, { installAnalyzeCode: false, installAdminCode: false });
  const gamesResp = await (await fetch(base + '/api/games')).json();
  assert.deepEqual(gamesResp.auth, { analyzeRequired: false, adminRequired: false });
  const homeHtml = await (await fetch(base + '/')).text();
  assert.match(homeHtml, /id="passcodeGroup" hidden/);

  const enq = await jsonRequest(base, '/api/analyze', 'POST', { pgn: '1.e4 *', depth: 14, saveToArchive: false });
  assert.equal(enq.status, 202);
  const { jobId } = await enq.json();
  const stream = await fetch(base + '/api/jobs/' + jobId + '/stream', { signal: AbortSignal.timeout(20_000) });
  assert.match(await stream.text(), /event: done\n/);
  const { gameId } = await (await fetch(base + '/api/jobs/' + jobId)).json();
  assert.ok(gameId.startsWith('t-'));

  const reviewHtml = await (await fetch(base + '/game/' + gameId)).text();
  assert.equal(reviewHtml.includes('id="dlgPass"'), false);
  assert.match(reviewHtml, /"bootUrl":"\/assets\/vendor\/sf-lite-worker\.js\?v=[a-f0-9]+"/);

  assert.equal((await jsonRequest(base, '/api/games/' + gameId + '/archive', 'POST', { category: 'study' })).status, 200);
  assert.equal((await jsonRequest(base, '/api/games/' + gameId, 'PATCH', { category: 'other' })).status, 200);
  assert.equal((await jsonRequest(base, '/api/games/' + gameId, 'DELETE', {})).status, 200);
});

test('commentary helpers normalize fenced JSON and filter invalid plies', { timeout: 30_000 }, async () => {
  assert.equal(buildCommentaryEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(buildCommentaryEndpoint('https://api.deepseek.com/'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(buildCommentaryEndpoint('https://example.com/v1'), 'https://example.com/v1/chat/completions');
  assert.equal(buildCommentaryEndpoint('https://generativelanguage.googleapis.com/v1beta/openai/'), 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');

  const sample = await analyzePgn('1.e4 e5 2.Nf3 Nc6 3.Bb5 a6 4.Ba4 Nf6 *', { depth: 14 });
  const key = selectKeyMoves(sample);
  assert.ok(key.length >= 6 && key.length <= 10);
  for (let i = 1; i < key.length; i++) assert.ok(key[i].ply > key[i - 1].ply);
  assert.ok(key[0].fenBefore && key[0].matBefore && key[0].phase);

  const raw = '```json\n' + JSON.stringify({
    vibe: '互送大礼',
    headline: '一场让人血压起伏的对局',
    summary: '前半盘还挺稳，后面突然上头。\n最后总算抓住了机会。',
    whiteNote: '白方抓机会果断',
    blackNote: '黑方顺手送了一波',
    whiteAdvice: {
      diagnosis: '中局优势时容易走急。',
      tips: ['优势局面先盯住对手的反击路线。', '动王前确认底线安全。'],
      focus: '落子前多做一次对手最强应手检查。',
    },
    blackAdvice: {
      diagnosis: '领先后防守不够耐心。',
      tips: ['优势时优先换子简化局面。'],
      focus: '别急着抓后，先把己方王安顿好。',
    },
    moves: [
      { ply: 0, title: 'bad', comment: 'invalid zero' },
      { ply: 9999, title: 'bad', comment: 'out of range' },
      { ply: key[0].ply, title: '关键转折', comment: '这里顺手一走亏大了。' },
      { ply: key[0].ply, title: 'dup', comment: 'should dedup' },
    ],
  }) + '\n```';
  const normalized = normalizeCommentary(raw, sample, 'mock-model');
  assert.equal(normalized.version, 2);
  assert.equal(normalized.vibe, '互送大礼');
  assert.equal(normalized.model, 'mock-model');
  assert.equal(normalized.whiteAdvice.tips.length, 2);
  assert.equal(normalized.blackAdvice.tips.length, 1);
  assert.equal(normalized.moves.length, 1);
  assert.equal(normalized.moves[0].ply, key[0].ply);
  assert.ok(normalized.moves[0].moveStr);
});

test('AI commentary runs in the background, deduplicates requests and guards depth upgrades', { timeout: 60_000 }, async (t) => {
  let calls = 0;
  const gates = new Map();
  function holdNextCall() {
    const call = calls + 1;
    let signalStarted;
    let release;
    const started = new Promise((resolve) => { signalStarted = resolve; });
    const response = new Promise((resolve) => { release = resolve; });
    gates.set(call, { signalStarted, response });
    return { call, started, release };
  }
  const mockLlm = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      const call = ++calls;
      const gate = gates.get(call);
      gates.delete(call);
      gate?.signalStarted();
      const fail = await gate?.response;
      if (fail) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'mock-deepseek',
        choices: [{
          message: {
            content: JSON.stringify({
              vibe: '轻松拿下',
              headline: `<script>alert(1)</script> 稳稳收工 #${call}`,
              summary: '开局很干脆。\n后面一路顺风。',
              whiteNote: '白方节奏很舒服',
              blackNote: '黑方有点跟不上',
              whiteAdvice: {
                diagnosis: '推进偏快但控场不错',
                tips: ['继续保持先出子 <script>alert(2)</script> 的习惯。'],
                focus: '注意残局王的活跃度',
              },
              blackAdvice: {
                diagnosis: '开局应对偏被动',
                tips: ['先解决王翼出子再考虑反击。'],
                focus: '前 10 回合别重复动同一个子',
              },
              moves: [{ ply: 1, title: '开局亮剑', comment: '直接 <img src=x onerror=alert(1)> 抢中心。' }],
            }),
          },
        }],
      }));
    });
  });
  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    mockLlm.close();
    mockLlm.closeAllConnections();
  });
  const llmBase = `http://127.0.0.1:${mockLlm.address().port}`;

  const { base } = await startServer(t, {
    installAnalyzeCode: false,
    installAdminCode: false,
    extraEnv: { LLM_BASE_URL: llmBase, LLM_API_KEY: 'test-key', LLM_MODEL_NAME: 'mock-deepseek' },
  });

  const health = await (await fetch(base + '/api/health')).json();
  assert.equal(health.commentaryEnabled, true);

  async function analyze(pgn, depth = 14) {
    const enq = await jsonRequest(base, '/api/analyze', 'POST', { pgn, depth });
    assert.equal(enq.status, 202);
    const { jobId } = await enq.json();
    const stream = await fetch(base + '/api/jobs/' + jobId + '/stream', { signal: AbortSignal.timeout(20_000) });
    const events = await stream.text();
    const done = events.match(/^event: done\ndata: (.+)$/m);
    assert.ok(done, events);
    assert.doesNotMatch(events, /"phase":"commentary"/);
    const job = JSON.parse(done[1]);
    assert.equal(job.status, 'done');
    return job.gameId;
  }

  const commentaryUrl = (id) => '/api/games/' + id + '/commentary';
  async function getCommentary(id) {
    const response = await fetch(base + commentaryUrl(id));
    assert.equal(response.status, 200);
    return response.json();
  }
  async function waitForCommentary(id, status) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = await getCommentary(id);
      if (state.status === status) return state;
      await delay(25);
    }
    assert.fail(`Commentary for ${id} did not reach ${status}`);
  }
  async function postCommentary(id, body = {}) {
    const response = await jsonRequest(base, commentaryUrl(id), 'POST', body);
    assert.equal(response.status, 200);
    return response.json();
  }

  assert.equal((await fetch(base + commentaryUrl('a'))).status, 400);
  assert.equal((await fetch(base + commentaryUrl('a%2Fb'))).status, 400);
  assert.equal((await fetch(base + commentaryUrl('missing'))).status, 404);
  assert.equal(calls, 0);

  const firstGate = holdNextCall();
  const gameId = await analyze('1.e4 e5 2.Nf3 Nc6 *');
  await firstGate.started;
  assert.deepEqual(await getCommentary(gameId), { ok: true, enabled: true, status: 'pending', commentary: null, error: null });
  const pendingHtml = await (await fetch(base + '/game/' + gameId)).text();
  assert.match(pendingHtml, /window\.__COMMENTARY_API__=\{[^\n]*"status":"pending"/);

  const joined = postCommentary(gameId);
  await Promise.race([delay(50), joined.then(() => assert.fail('POST resolved before the LLM gate opened'))]);
  firstGate.release();
  const generated = await joined;
  assert.equal(generated.cached, false);
  assert.equal(calls, 1);
  const ready = await getCommentary(gameId);
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.commentary, generated.commentary);

  for (const route of ['/game/' + gameId, '/api/games/' + gameId + '/download']) {
    const html = await (await fetch(base + route)).text();
    assert.doesNotMatch(html, /<script>alert\([12]\)<\/script>|<img src=x onerror=/);
    assert.equal(html.includes('window.__COMMENTARY_API__='), route.startsWith('/game/'));
    const [data] = readReviewData(html);
    assert.deepEqual(data.commentary, generated.commentary);
  }
  assert.equal(generated.commentary.version, 2);
  assert.equal(generated.commentary.vibe, '轻松拿下');
  assert.equal(generated.commentary.whiteAdvice.tips.length, 1);
  assert.equal(generated.commentary.blackAdvice.focus, '前 10 回合别重复动同一个子');

  const cached = await postCommentary(gameId);
  assert.equal(cached.cached, true);
  assert.deepEqual(cached.commentary, generated.commentary);
  assert.equal(calls, 1);

  const forceGate = holdNextCall();
  const forcing = postCommentary(gameId, { force: true });
  await forceGate.started;
  const refreshing = await getCommentary(gameId);
  assert.equal(refreshing.status, 'pending');
  assert.deepEqual(refreshing.commentary, generated.commentary);
  const latestForceGate = holdNextCall();
  const latestForce = postCommentary(gameId, { force: true });
  await latestForceGate.started;
  forceGate.release();
  await Promise.race([delay(50), forcing.then(() => assert.fail('Superseded POST resolved before the latest LLM gate opened'))]);
  latestForceGate.release();
  const forced = await latestForce;
  assert.equal(forced.cached, false);
  assert.ok(forced.commentary.headline.endsWith('#' + latestForceGate.call));
  assert.deepEqual(await forcing, forced);
  assert.equal(calls, 3);

  const failingGate = holdNextCall();
  const failedId = await analyze('1.d4 d5 2.c4 *');
  await failingGate.started;
  failingGate.release(true);
  const failed = await waitForCommentary(failedId, 'error');
  assert.equal(failed.commentary, null);
  assert.equal(failed.error, '点评生成失败，请稍后重试');
  const recovered = await postCommentary(failedId);
  assert.deepEqual(await getCommentary(failedId), {
    ok: true, enabled: true, status: 'ready', commentary: recovered.commentary, error: null,
  });

  const upgradePgn = '1.c4 e5 *';
  const oldGate = holdNextCall();
  const upgradeId = await analyze(upgradePgn);
  await oldGate.started;
  const oldPost = postCommentary(upgradeId);
  await Promise.race([delay(50), oldPost.then(() => assert.fail('POST resolved before the old LLM gate opened'))]);
  const newGate = holdNextCall();
  assert.equal(await analyze(upgradePgn, 18), upgradeId);
  await newGate.started;
  assert.equal((await getCommentary(upgradeId)).status, 'pending');
  newGate.release();
  const upgraded = await waitForCommentary(upgradeId, 'ready');
  assert.ok(upgraded.commentary.headline.endsWith('#' + newGate.call));
  oldGate.release();
  const superseded = await oldPost;
  assert.equal(superseded.cached, false);
  assert.deepEqual(superseded.commentary, upgraded.commentary);
  assert.deepEqual(await getCommentary(upgradeId), upgraded);
  assert.equal(calls, newGate.call);

  // Deleting a game clears commentary state without crashing
  assert.equal((await jsonRequest(base, '/api/games/' + upgradeId, 'DELETE', {})).status, 200);
  assert.equal((await fetch(base + commentaryUrl(upgradeId))).status, 404);
});
