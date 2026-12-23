'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const vm = require('node:vm');

const { parsePgn, analyzePgn, ALLOWED_DEPTHS, STANDARD_DEPTH } = require('../src/analyzer');
const { buildCommentaryEndpoint, parseTimeControl, buildMessages, selectKeyMoves, normalizeCommentary } = require('../src/commentary');
const { applyAliases, classifyGame, computeGameFingerprint, escapeJsonForScript, extractGameTimestamp } = require('../src/game-utils');
const { renderWebReviewPage, renderOfflineReviewPage } = require('../src/renderer');
const { resolveLang, normalizeLang, parseAcceptLanguage, t: serverT, translateError } = require('../src/i18n');

const root = path.resolve(__dirname, '..');
const analyzeCode = 'analyze-口令';
const adminCode = 'admin-口令';
const blackFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 12';

function makeScratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chess-smoke-'));
  t.after(() => {
    const resolved = fs.realpathSync(dir);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved), /^chess-smoke-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  return dir;
}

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

test('PGN parses [%clk] comments without affecting non-clock games or fingerprints', () => {
  const withClock = parsePgn([
    '[White "Alice"]',
    '[Black "Bob"]',
    '[TimeControl "600"]',
    '',
    '1. e4 {[%clk 0:09:58.4]} 1... e5 {[%clk 0:09:55]} 2. Nf3 {[%clk 0:00:12.3]} 2... Nc6 {[%clk 1:02:03]} *',
  ].join('\n'));
  const plain = parsePgn('[White "Alice"]\n[Black "Bob"]\n\n1. e4 e5 2. Nf3 Nc6 *');
  assert.deepEqual(withClock.plies.map((p) => [p.clk, p.clkSec]), [
    ['9:58', 598.4],
    ['9:55', 595],
    ['0:12.3', 12.3],
    ['1:02:03', 3723],
  ]);
  assert.equal(plain.plies.every((p) => !('clk' in p) && !('clkSec' in p)), true);
  assert.equal(
    computeGameFingerprint({ white: 'Alice', black: 'Bob', startFen: withClock.startFen, moves: withClock.plies }),
    computeGameFingerprint({ white: 'Alice', black: 'Bob', startFen: plain.startFen, moves: plain.plies })
  );
});

test('Stockfish analyzes claimable repetition and the continuing position', { timeout: 30_000 }, async () => {
  assert.equal(STANDARD_DEPTH, 18);
  assert.deepEqual([...ALLOWED_DEPTHS].sort((a, b) => a - b), [14, 18, 20]);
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

test('renderer substitutes once, escapes hostile data, and keeps offline HTML bilingual with LITE_SHIM', () => {
  const hostile = '$& __PIECES_JSON__ <script></script>\u2028\u2029';
  const safe = escapeJsonForScript({ hostile });
  assert.equal(safe, '{"hostile":"$& __PIECES_JSON__ \\u003cscript>\\u003c/script>\\u2028\\u2029"}');
  assert.deepEqual(JSON.parse(safe), { hostile });

  const meta = { id: 't-test', white: hostile, black: 'B', result: '*' };
  const data = { meta: { White: hostile, Black: 'B', Link: 'javascript:alert(1)', ECO: hostile } };
  const html = renderWebReviewPage(meta, data, 'example-nonce');
  const [rendered, pieces, sounds] = readReviewData(html);
  assert.deepEqual(rendered, data);
  assert.match(pieces.K, /^\/assets\/pieces\/wK\.webp\?v=[a-f0-9]+$/);
  assert.match(sounds.move, /\.mp3\?v=/);
  assert.match(html, /<title>\$&amp; __PIECES_JSON__ &lt;script&gt;/);
  assert.match(html, /id="webLangSwitch"/);
  assert.match(html, /id="webDownloadBtn"/);
  assert.match(html, /property="og:site_name" content="chess-review"/);
  for (const script of reviewScripts(html)) new vm.Script(script.code);
  const elements = runHeader(html, data.meta);
  assert.equal(elements.get('hWhite').textContent, hostile);
  assert.match(elements.get('hMeta').innerHTML, /&lt;script&gt;/);
  assert.equal(elements.get('origLink').href, undefined);
  assert.equal(runHeader(html, { Link: 'https://example.com/game/1' }).get('origLink').href, 'https://example.com/game/1');

  const offlineHtml = renderOfflineReviewPage({ meta: { White: 'Alice', Black: 'Bob', Result: '1-0' }, moves: [], positions: [] }, 'en');
  assert.match(offlineHtml, /^<!doctype html>\s*<html lang="en">/i);
  assert.match(offlineHtml, /const LITE_SHIM =/);
  assert.match(offlineHtml, /id="offlineLangSwitch"/);
  assert.equal(offlineHtml.includes('window.__COMMENTARY_API__='), false);
  assert.equal(offlineHtml.includes('id="webLangSwitch"'), false);
  assert.match(offlineHtml, /rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,/);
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
  delete env.LLM_API_KEY;
  delete env.LLM_BASE_URL;
  delete env.LLM_MODEL_NAME;
  if (installAnalyzeCode) env.ANALYZE_PASSCODE = analyzeCode;
  if (installAdminCode) env.ADMIN_PASSCODE = adminCode;
  Object.assign(env, extraEnv);

  const child = spawn(process.execPath, ['src/server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'close');
  t.after(async () => {
    child.kill('SIGKILL');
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
  return { base, dir, getOutput: () => output };
}

function jsonRequest(base, route, method, body, headers = {}) {
  return fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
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
      assert.match(resp.headers.get('vary') || '', /Accept-Language/i);
      const html = await resp.text();
      assert.match(html, /favicon\.svg\?v=[a-f0-9]+/);
      assert.match(html, /\/i18n\.js\?v=[a-f0-9]+/);
      assert.ok(reviewScripts(html).every((s) => /\bsrc=/.test(s.attrs) && !s.code.trim()));
    }
  });

  await t.test('default archive, dedup, high-depth upgrade, offline download and separate passcodes', async () => {
    const enq = await jsonRequest(base, '/api/analyze', 'POST', {
      passcode: analyzeCode,
      pgn: '[White "Alice"]\n[Black "Bob"]\n[TimeControl "180+2"]\n\n1.e4 *',
      depth: 14,
    });
    assert.equal(enq.status, 202);
    const { jobId } = await enq.json();
    const stream = await fetch(base + '/api/jobs/' + jobId + '/stream', { signal: AbortSignal.timeout(20_000) });
    assert.match(await stream.text(), /event: done\n/);
    const done = await (await fetch(base + '/api/jobs/' + jobId)).json();
    assert.equal(done.gameId.startsWith('u-'), true);

    const pageResp = await fetch(base + '/game/' + done.gameId);
    assert.equal(pageResp.status, 200);
    const csp = pageResp.headers.get('content-security-policy') || '';
    const nonceMatch = csp.match(/script-src 'self' 'nonce-([^']+)'/);
    assert.ok(nonceMatch);
    const pageHtml = await pageResp.text();
    assert.ok(reviewScripts(pageHtml).every((s) => s.attrs.includes('nonce="' + nonceMatch[1] + '"')));
    assert.match(pageHtml, /"statusByLang":/);

    const dlResp = await fetch(base + '/api/games/' + done.gameId + '/download?lang=en');
    assert.equal(dlResp.status, 200);
    const dlHtml = await dlResp.text();
    assert.match(dlHtml, /rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,/);
    assert.match(dlHtml, /^<!doctype html>\s*<html lang="en">/i);
    assert.match(dlHtml, /const LITE_SHIM =/);
    assert.equal(dlHtml.includes('window.__COMMENTARY_API__='), false);

    const reusedResp = await jsonRequest(base, '/api/analyze', 'POST', {
      passcode: analyzeCode,
      pgn: '[White "Alice"]\n[Black "Bob"]\n\n1. e4 {comment} *',
      depth: 14,
    });
    assert.equal(reusedResp.status, 200);
    assert.equal((await reusedResp.json()).gameId, done.gameId);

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
    assert.equal(games.games[0].timeControl, '180+2');

    assert.equal((await jsonRequest(base, '/api/games/' + done.gameId, 'PATCH', { passcode: analyzeCode, category: 'study' })).status, 401);
    assert.equal((await jsonRequest(base, '/api/games/' + done.gameId, 'DELETE', { passcode: analyzeCode })).status, 401);
    assert.equal((await jsonRequest(base, '/api/games/' + done.gameId, 'PATCH', { passcode: adminCode, category: 'study' })).status, 200);
    assert.equal((await jsonRequest(base, '/api/games/' + done.gameId, 'DELETE', { passcode: adminCode })).status, 200);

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

test('commentary helpers normalize fenced JSON, parse time controls and inject clock-pressure context', { timeout: 30_000 }, async () => {
  assert.equal(buildCommentaryEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(buildCommentaryEndpoint('https://generativelanguage.googleapis.com/v1beta/openai/'), 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');

  const sample = await analyzePgn('1.e4 e5 2.Nf3 Nc6 3.Bb5 a6 4.Ba4 Nf6 *', { depth: 14 });
  const key = selectKeyMoves(sample);
  assert.ok(key.length >= 6 && key.length <= 10);
  const raw = '```json\n' + JSON.stringify({
    vibe: '互送大礼',
    headline: '一场让人血压起伏的对局',
    summary: '前半盘还挺稳，后面突然上头。\n最后总算抓住了机会。',
    whiteNote: '白方抓机会果断',
    blackNote: '黑方顺手送了一波',
    whiteAdvice: { diagnosis: '中局优势时容易走急。', tips: ['先盯对手反击。'], focus: '检查最强应手。' },
    blackAdvice: { diagnosis: '防守不够耐心。', tips: ['优先简化局面。'], focus: '安顿王安全。' },
    moves: [
      { ply: 0, title: 'bad', comment: 'invalid zero' },
      { ply: key[0].ply, title: '关键转折', comment: '这里顺手一走亏大了。' },
    ],
  }) + '\n```';
  const normalized = normalizeCommentary(raw, sample, 'mock-model');
  assert.equal(normalized.version, 2);
  assert.equal(normalized.moves.length, 1);

  assert.deepEqual(
    ['60', '60+1', '180+2', '600', '1800', '1/86400'].map((tc) => parseTimeControl(tc, 'en').category),
    ['bullet', 'bullet', 'blitz', 'rapid', 'classical', 'daily']
  );

  const bulletGame = {
    meta: { White: 'Alice', Black: 'Bob', Result: '1/2-1/2', TimeControl: '60' },
    startFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    moves: [
      { ply: 1, moveNo: 1, color: 'w', san: 'e4', uci: 'e2e4', clk: '0:59', clkSec: 59 },
      { ply: 2, moveNo: 1, color: 'b', san: 'e5', uci: 'e7e5', clk: '0:58', clkSec: 58 },
      { ply: 3, moveNo: 2, color: 'w', san: 'Qh5', uci: 'd1h5', clk: '0:12', clkSec: 12 },
      { ply: 4, moveNo: 2, color: 'b', san: 'g6', uci: 'g7g6', clk: '0:50', clkSec: 50 },
    ],
    positions: [
      { fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', cpWhite: 20, bestmoveUci: 'e2e4', bestmoveSan: 'e4', pv: ['e4'] },
      { fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', cpWhite: 20, bestmoveUci: 'e7e5', bestmoveSan: 'e5', pv: ['e5'] },
      { fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2', cpWhite: 25, bestmoveUci: 'g1f3', bestmoveSan: 'Nf3', pv: ['Nf3'] },
      { fen: 'rnbqkbnr/pppp1ppp/8/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR b KQkq - 1 2', cpWhite: -350, bestmoveUci: 'b8c6', bestmoveSan: 'Nc6', pv: ['Nc6'] },
      { fen: 'rnbqkbnr/pppp1p1p/6p1/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR w KQkq - 0 3', cpWhite: -320, bestmoveUci: 'h5e5', bestmoveSan: 'Qxe5+', pv: ['Qxe5+'] },
    ],
  };
  for (const lang of ['zh', 'en']) {
    const [sys, usr] = buildMessages(bulletGame, selectKeyMoves(bulletGame, lang), lang);
    assert.match(sys.content, /inTimeTrouble/);
    const payload = JSON.parse(usr.content);
    assert.equal(payload.game.timeControlCategory, 'bullet');
    assert.equal(payload.game.whiteClock.lowTimeMoves, 1);
  }
});

test('bilingual AI commentary runs asynchronously, stores zh/en side-by-side and guards depth upgrades', { timeout: 60_000 }, async (t) => {
  const seenLangs = [];
  let calls = 0;
  const mockLlm = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      calls++;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const isEn = /conversational English/i.test(body.messages?.[0]?.content || '');
      seenLangs.push(isEn ? 'en' : 'zh');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'mock-bilingual',
        choices: [{
          message: {
            content: JSON.stringify(isEn ? {
              vibe: 'Clean Squeeze',
              headline: 'White converted cleanly',
              summary: 'Calm game.',
              whiteNote: 'Solid',
              blackNote: 'Passive',
              whiteAdvice: { diagnosis: 'Good.', tips: ['Keep it up.'], focus: 'Activity' },
              blackAdvice: { diagnosis: 'Slow.', tips: ['Develop faster.'], focus: 'King safety' },
              moves: [{ ply: 1, title: 'Opening', comment: 'Takes center.' }],
            } : {
              vibe: '稳扎稳打',
              headline: '白方稳稳拿下比赛',
              summary: '冷静对局。',
              whiteNote: '稳健',
              blackNote: '被动',
              whiteAdvice: { diagnosis: '不错。', tips: ['保持。'], focus: '活跃度' },
              blackAdvice: { diagnosis: '偏慢。', tips: ['快出子。'], focus: '王安全' },
              moves: [{ ply: 1, title: '起手', comment: '抢中心。' }],
            }),
          },
        }],
      }));
    });
  });
  await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
  t.after(() => { mockLlm.close(); mockLlm.closeAllConnections(); });

  const { base, dir } = await startServer(t, {
    installAnalyzeCode: false,
    installAdminCode: false,
    extraEnv: {
      LLM_BASE_URL: `http://127.0.0.1:${mockLlm.address().port}`,
      LLM_API_KEY: 'test-key',
      LLM_MODEL_NAME: 'mock-bilingual',
    },
  });

  const enq = await jsonRequest(base, '/api/analyze', 'POST', { pgn: '1.e4 e5 2.Nf3 Nc6 *', depth: 14, lang: 'zh' });
  assert.equal(enq.status, 202);
  const { jobId } = await enq.json();
  const events = await (await fetch(base + '/api/jobs/' + jobId + '/stream', { signal: AbortSignal.timeout(20_000) })).text();
  const job = JSON.parse(events.match(/^event: done\ndata: (.+)$/m)[1]);
  const gameId = job.gameId;

  const zhPost = await (await jsonRequest(base, `/api/games/${gameId}/commentary`, 'POST', { lang: 'zh' })).json();
  assert.equal(zhPost.commentary.lang, 'zh');
  const enPost = await (await jsonRequest(base, `/api/games/${gameId}/commentary`, 'POST', { lang: 'en' })).json();
  assert.equal(enPost.commentary.lang, 'en');

  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'games', `${gameId}.json`), 'utf8'));
  assert.equal(stored.commentaryByLang.zh.vibe, '稳扎稳打');
  assert.equal(stored.commentaryByLang.en.vibe, 'Clean Squeeze');
  assert.ok(seenLangs.includes('zh') && seenLangs.includes('en') && calls >= 2);

  assert.equal((await jsonRequest(base, `/api/games/${gameId}`, 'DELETE', {})).status, 200);
});

test('i18n resolves Accept-Language, OpenGraph SSR, local timezone and API errors', { timeout: 30_000 }, async (t) => {
  assert.equal(normalizeLang('en-US'), 'en');
  assert.equal(parseAcceptLanguage('en-IN,hi;q=0.8'), 'en');
  assert.equal(parseAcceptLanguage('zh-CN,zh;q=0.9,en;q=0.8'), 'zh');
  assert.equal(parseAcceptLanguage('zh;q=0.5,en;q=0.9'), 'en');
  assert.equal(resolveLang({ headers: { 'accept-language': 'en-US', cookie: 'chess_lang=zh' } }), 'zh');
  assert.equal(serverT('en', 'duplicate_reused', { depth: 18 }), 'This game is already archived (depth d18). Opening it directly.');
  assert.throws(() => parsePgn(''), (err) => err.i18nKey === 'pgn_empty' && /cannot be empty/.test(translateError(err, 'en')));

  const { base } = await startServer(t, { installAnalyzeCode: false, installAdminCode: false });
  for (const [route, re] of [
    ['/', /Online PGN Review · chess-review/],
    ['/archive', /Game Archive · chess-review/],
  ]) {
    const resp = await fetch(base + route, { headers: { 'Accept-Language': 'en-US,en;q=0.9' } });
    assert.match(resp.headers.get('vary') || '', /Accept-Language/i);
    const html = await resp.text();
    assert.match(html, /^<!doctype html>\s*<html lang="en">/i);
    assert.match(html, re);
    assert.match(html, /property="og:title"/);
  }
  const bad = await jsonRequest(base, '/api/analyze', 'POST', { pgn: '1. e4 (1. d4' }, { 'X-Lang': 'en' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /Unmatched parentheses/);
  const nf = await fetch(base + '/game/does-not-exist?lang=en');
  assert.equal(nf.status, 404);
  assert.match(await nf.text(), /404 · Not Found/);
});

test('mobile layout guards, Chess.com time-control pills, and archive upload-time sorting work cleanly', (t) => {
  const reviewHtml = renderWebReviewPage({ id: 't-mobile', white: 'W', black: 'B', result: '*' }, { meta: { White: 'W', Black: 'B', TimeControl: '60' } }, 'nonce');
  assert.match(reviewHtml, /overflow-x:clip/);
  assert.ok(reviewHtml.includes("if (type === 'lostpointercapture' && ev.target !== boardEl) return;"));
  assert.ok(reviewHtml.includes("if (type === 'lostpointercapture' && ev.target !== chartEl) return;"));
  assert.match(reviewHtml, /\.cm-lang-banner\{/);
  assert.match(reviewHtml, /id="arrowBtn" aria-pressed="false"/);
  const metaHtml = runHeader(reviewHtml, { White: 'W', Black: 'B', Result: '1-0', TimeControl: '60', Date: '2026.12.22' }).get('hMeta').innerHTML;
  assert.match(metaHtml, /^<span class="tc-pill tc-bullet">[\s\S]*超快棋 1\+0<\/span><\/span><span class="sep">•<\/span>/);

  const clientI18nCode = fs.readFileSync(path.join(root, 'public', 'i18n.js'), 'utf8');
  const loadClient = (lang) => {
    const win = {};
    const doc = { cookie: '', documentElement: { lang: '' }, body: { dataset: {} }, querySelectorAll: () => [], addEventListener: () => {} };
    vm.runInNewContext(clientI18nCode, {
      window: win, document: doc, navigator: { languages: lang === 'en' ? ['en-US'] : ['zh-CN'] },
      location: { search: `?lang=${lang}`, protocol: 'https:' }, URLSearchParams, CustomEvent: function () {},
    });
    return win.ChessI18n;
  };
  assert.equal(loadClient('zh').parseTimeControlBadge('20+1').text, '超快棋 20s+1');
  assert.equal(loadClient('en').parseTimeControlBadge('180+2').text, 'Blitz 3+2');
  assert.equal(loadClient('en').formatTermination('Alice 获胜，对手认输'), 'Alice won by resignation');

  const dir = makeScratch(t);
  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const store = require('./src/store');
    store.initStore();
    const base = {
      archived: true, category: 'match', source: 'test', expiresAt: null,
      white: 'Alice', black: 'Bob', result: '1-0', resultDisplay: '1-0',
      plies: 2, movesCount: 1, depth: 18, timeControl: '60',
    };
    fs.writeFileSync(path.join(store.DATA_DIR, 'index.json'), JSON.stringify([
      { ...base, id: 'u-old-play-new-up', playedAt: '2026-12-01T02:00:00.000Z', date: '2026-12-01', dateTime: '2026-12-01 10:00', createdAt: '2026-12-22T10:31:37.000Z' },
      { ...base, id: 'u-new-play-old-up', playedAt: '2026-12-22T07:37:15.000Z', date: '2026-12-22', dateTime: '2026-12-22 15:37', createdAt: '2026-12-22T08:05:45.000Z' },
    ], null, 2));
    const listed = store.listArchivedGames().games;
    assert.equal(listed[0].id, 'u-old-play-new-up');
    assert.equal(listed[0].uploadedAt, '2026-12-22 18:31');
    assert.equal(listed[1].id, 'u-new-play-old-up');
    console.log('SORT_OK');
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8', env: { ...process.env, DATA_DIR: dir } });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /SORT_OK/);
});

test('POST /api/analyze persists visitor log to analyze.log and rotates cleanly', async (t) => {
  const { base, dir, getOutput } = await startServer(t, { installAnalyzeCode: false, installAdminCode: false });
  const secretMarker = 'SECRET_PGN_DO_NOT_LOG';
  const resp = await jsonRequest(base, '/api/analyze', 'POST', {
    pgn: `[Event "${secretMarker}"]\n[White "Alice"]\n[Black "Bob"]\n\n1. e4 e5 *`,
    lang: 'en',
  }, {
    'X-Forwarded-For': '198.51.100.7, 203.0.113.42',
    'CF-IPCountry': 'us',
    'Accept-Language': 'en-US,en;q=0.9',
  });
  assert.equal(resp.status, 202);
  await delay(50);
  const line = getOutput().split(/\r?\n/).find((l) => l.startsWith('[analyze] '));
  assert.ok(line);
  assert.match(line, /ip=203\.0\.113\.42\b/);
  assert.match(line, /country=US\b/);
  assert.equal(line.includes(secretMarker), false);
  const persisted = fs.readFileSync(path.join(dir, 'analyze.log'), 'utf8');
  assert.ok(persisted.includes(line));

  const rotDir = makeScratch(t);
  const rotRes = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const store = require('./src/store');
    store.appendAnalyzeLog('[analyze] line-1 ' + 'a'.repeat(40), { maxBytes: 80 });
    store.appendAnalyzeLog('[analyze] line-2 ' + 'b'.repeat(40), { maxBytes: 80 });
    assert.match(fs.readFileSync(path.join(store.DATA_DIR, 'analyze.log.1'), 'utf8'), /line-1/);
    assert.match(fs.readFileSync(path.join(store.DATA_DIR, 'analyze.log'), 'utf8'), /line-2/);
    console.log('ROT_OK');
  `], { cwd: root, encoding: 'utf8', env: { ...process.env, DATA_DIR: rotDir } });
  assert.equal(rotRes.status, 0, rotRes.stderr || rotRes.stdout);
  assert.match(rotRes.stdout, /ROT_OK/);
});

test('soft graceful shutdown reports activeCommentary/draining, keeps reads alive, and returns 503 for new writes', (t) => {
  const dir = makeScratch(t);
  const script = `
    const assert = require('node:assert/strict');
    const http = require('node:http');
    const { setTimeout: delay } = require('node:timers/promises');
    (async () => {
      const store = require('./src/store');
      store.initStore();
      const saved = store.saveGame({
        meta: { White: 'Alice', Black: 'Bob', Result: '*' },
        engine: { name: 'Stockfish 19', depth: 18 },
        startFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
        moves: [{ ply: 1, moveNo: 1, color: 'w', san: 'e4', uci: 'e2e4' }],
        positions: [
          { fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', cpWhite: 20, bestmoveUci: 'e2e4', bestmoveSan: 'e4', pv: ['e4'] },
          { fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', cpWhite: 20, bestmoveUci: 'e7e5', bestmoveSan: 'e5', pv: ['e5'] },
        ],
      }, { archived: true });

      let releaseLlm, markStarted;
      const started = new Promise((r) => { markStarted = r; });
      const gate = new Promise((r) => { releaseLlm = r; });
      const mockLlm = http.createServer((req, res) => {
        req.resume();
        req.on('end', async () => {
          markStarted();
          await gate;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            model: 'mock-drain',
            choices: [{
              message: {
                content: JSON.stringify({
                  vibe: 'ok', headline: 'Drained', summary: 'Saved.',
                  whiteNote: 'a', blackNote: 'b',
                  whiteAdvice: { diagnosis: 'd', tips: ['t'], focus: 'f' },
                  blackAdvice: { diagnosis: 'd', tips: ['t'], focus: 'f' },
                  moves: [{ ply: 1, title: 'm', comment: 'c' }],
                }),
              },
            }],
          }));
        });
      });
      await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
      process.env.LLM_BASE_URL = 'http://127.0.0.1:' + mockLlm.address().port;
      process.env.LLM_API_KEY = 'drain-key';
      process.env.LLM_MODEL_NAME = 'mock-drain';

      const { server, beginGracefulShutdown } = require('./src/server');
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const base = 'http://127.0.0.1:' + server.address().port;

      const cPromise = fetch(base + '/api/games/' + saved.id + '/commentary', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang: 'en' }),
      });
      await started;
      const drainP = beginGracefulShutdown('SIGTERM', { exitProcess: false, timeoutMs: 10_000 });
      const h = await (await fetch(base + '/api/health')).json();
      assert.equal(h.draining, true);
      assert.equal(h.activeCommentary, 1);
      assert.equal((await fetch(base + '/api/games')).status, 200);
      const a = await fetch(base + '/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pgn: '1.e4 *', lang: 'en' }) });
      assert.equal(a.status, 503);
      assert.equal(a.headers.get('retry-after'), '5');
      const p = await fetch(base + '/api/games/' + saved.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ category: 'study' }) });
      assert.equal(p.status, 503);
      const d = await fetch(base + '/api/games/' + saved.id, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      assert.equal(d.status, 503);
      await delay(50);
      releaseLlm();
      assert.equal((await cPromise).status, 200);
      assert.equal((await drainP).reason, 'drained');
      mockLlm.close();
      mockLlm.closeAllConnections();
      console.log('DRAIN_OK');
    })().catch((err) => { console.error(err); process.exit(1); });
  `;
  const res = spawnSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8', env: { ...process.env, DATA_DIR: dir } });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /DRAIN_OK/);
});
