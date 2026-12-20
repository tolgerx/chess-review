'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test } = require('node:test');
const vm = require('node:vm');

const { parsePgn, analyzePgn } = require('../src/analyzer');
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

async function startServer(t, { installAnalyzeCode = true, installAdminCode = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chess-smoke-'));
  const env = { ...process.env, HOST: '127.0.0.1', PORT: '0', DATA_DIR: dir };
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

    // Nonce CSP on web review page
    const pageResp = await fetch(base + '/game/' + done.gameId);
    assert.equal(pageResp.status, 200);
    assert.match(pageResp.headers.get('content-security-policy') || '', /script-src 'self' 'nonce-/);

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
