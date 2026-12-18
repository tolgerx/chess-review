// Analyze every position of the game with Stockfish 19 (WASM) and export analysis.json
// Single engine flavor is single-threaded; positions are analyzed in parallel with worker_threads (default 4, env WORKERS to override).
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Chess } = require('chess.js');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const DEPTH = Number(process.env.DEPTH || 18);
const MAX_PLIES = Number(process.env.MAX_PLIES || 0);
const WORKERS = Math.max(1, Number(process.env.WORKERS || Math.min(4, Math.max(1, os.cpus().length - 2))));
const ENGINE_FLAVOR = process.env.SF_FLAVOR || 'single';

// --- engine (Stockfish 19 WASM, full NNUE, single-threaded) ---
const sfInit = require('stockfish');

function startEngine() {
  return new Promise((resolve, reject) => {
    const listeners = new Set();
    let banner = '';
    let done = false;
    let raw;
    const emit = (line) => { for (const fn of [...listeners]) fn(line); };
    try {
      raw = sfInit(ENGINE_FLAVOR, (line) => {
        const s = typeof line === 'string' ? line : String(line);
        for (const part of s.split(/\r?\n/)) {
          if (!part) continue;
          if (/^Stockfish \d+/.test(part)) banner = part.trim();
          emit(part);
        }
      });
    } catch (e) { return reject(e); }
    const wrapper = {
      get name(){ return banner; },
      on(fn){ listeners.add(fn); },
      off(fn){ listeners.delete(fn); },
      send(cmd){ raw.processCommand(cmd); },
      quit(){ try { raw.terminate(); } catch (e) {} },
    };
    listeners.add((s) => {
      if (!done && s === 'uciok') { done = true; resolve(wrapper); }
    });
    raw.processCommand('uci');
  });
}

function analyzePosition(en, fen, depth) {
  return new Promise((resolve) => {
    let lastInfo = null;
    let lastScoreInfo = null;
    const listener = (s) => {
      if (s.startsWith('info ') && s.includes(' score ') && s.includes(' pv ')) {
        lastInfo = s;
        const m = s.match(/score (cp|mate) (-?\d+)/);
        if (m) lastScoreInfo = { type: m[1], value: Number(m[2]) };
      }
      if (s.startsWith('bestmove')) {
        en.off(listener);
        const bm = s.split(/\s+/)[1];
        let depthReached = 0;
        let nodes = 0, timeMs = 0, pvUci = [];
        if (lastInfo) {
          const dm = lastInfo.match(/ depth (\d+)/); if (dm) depthReached = Number(dm[1]);
          const nm = lastInfo.match(/ nodes (\d+)/); if (nm) nodes = Number(nm[1]);
          const tm = lastInfo.match(/ time (\d+)/); if (tm) timeMs = Number(tm[1]);
          const pm = lastInfo.match(/ pv (.*)$/); if (pm) pvUci = pm[1].trim().split(/\s+/);
        }
        resolve({ score: lastScoreInfo, bestmove: bm, depth: depthReached, nodes, timeMs, pvUci });
      }
    };
    en.on(listener);
    en.send('position fen ' + fen);
    en.send('go depth ' + depth);
  });
}

function uciToSan(fen, pvUci, maxMoves) {
  const c = new Chess(fen);
  const out = [];
  for (const u of pvUci.slice(0, maxMoves)) {
    try {
      const mv = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u.length > 4 ? u[4] : undefined });
      if (!mv) break;
      out.push({ san: mv.san, uci: u });
    } catch (e) { break; }
  }
  return out;
}

// white-perspective centipawns (mate -> ±100000)
function whiteScore(score, turn) {
  if (!score) return null;
  let v = score.value;
  if (score.type === 'mate') v = v > 0 ? 100000 - Math.abs(v) : -(100000 - Math.abs(v));
  return turn === 'w' ? v : -v;
}

// --- worker thread: pulls jobs from the main thread (dynamic queue, one engine per worker) ---
if (!isMainThread) {
  const { depth } = workerData;
  let en = null;
  async function analyzeJob(job) {
    const { fen, turn, ply } = job;
    const res = await analyzePosition(en, fen, depth);
    const rawScore = res.score;
    const cpWhite = whiteScore(rawScore, turn);
    const pv = uciToSan(fen, res.pvUci, 8);
    const probe = new Chess(fen);
    parentPort.postMessage({ ply, pos: {
      ply, fen, turn, depth: res.depth,
      scoreType: rawScore ? rawScore.type : 'cp',
      scoreRaw: rawScore ? rawScore.value : 0, // side-to-move perspective
      cpWhite,                                  // white perspective
      bestmoveUci: res.bestmove,
      bestmoveSan: pv.length ? pv[0].san : res.bestmove,
      pv: pv.map((x) => x.san),
      nodes: res.nodes,
      timeMs: res.timeMs,
      inCheck: probe.inCheck(),
      mate: false,
    }});
  }
  (async () => {
    en = await startEngine();
    en.send('setoption name Hash value 128');
    en.send('setoption name Threads value 1');
    parentPort.postMessage({ ready: true, banner: en.name });
    parentPort.on('message', (m) => {
      if (m && m.job) {
        analyzeJob(m.job)
          .then(() => parentPort.postMessage({ ready: true }))
          .catch((e) => parentPort.postMessage({ error: String((e && e.stack) || e) }));
      } else if (m && m.stop) {
        try { en.quit(); } catch (e) {}
        try { parentPort.close(); } catch (e) {}
      }
    });
  })().catch((e) => { parentPort.postMessage({ error: String((e && e.stack) || e) }); });
  return;
}

// ---------- main thread ----------
const pgnPath = path.resolve(process.argv[2] || path.join(__dirname, 'game.pgn'));
const outJsonPath = path.resolve(process.argv[3] || path.join(__dirname, 'analysis.json'));
const raw = fs.readFileSync(pgnPath, 'utf8');

// --- headers ---
const headers = {};
for (const m of raw.matchAll(/^\[(\w+)\s+"([^"]*)"\]/gm)) headers[m[1]] = m[2];

// --- nickname -> display name mapping (aliases.json, e.g. king_murat -> 阿依木拉提) ---
let ALIASES = {};
try { ALIASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'aliases.json'), 'utf8')); } catch (e) {}
const lowerAliases = {};
for (const [k, v] of Object.entries(ALIASES)) lowerAliases[k.toLowerCase()] = v;
const applyAlias = (name) => lowerAliases[String(name).trim().toLowerCase()] || name;
const applyAliasInText = (s) => { let out = String(s); for (const [k, v] of Object.entries(ALIASES)) out = out.split(k).join(v); return out; };
for (const key of ['White', 'Black']) if (headers[key]) headers[key] = applyAlias(headers[key]);
if (headers.Termination) headers.Termination = applyAliasInText(headers.Termination);

// --- mainline movetext: strip comments & variations ---
let text = raw.replace(/^\[[^\]]*\]\s*$/gm, '');
let prev;
do {
  prev = text;
  text = text.replace(/\{[^}]*\}/g, ' ');
} while (text !== prev);
do {
  prev = text;
  text = text.replace(/\([^()]*\)/g, ' ');
} while (text !== prev);

const tokens = text.split(/\s+/).filter(Boolean);
const sanMoves = [];
for (const t of tokens) {
  if (/^\d+\.+$/.test(t)) continue;        // "12." / "12..."
  if (/^\d+\.\.\./.test(t)) continue;      // "12..."
  if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t)) continue;
  if (/^\$/.test(t)) continue;             // NAG like $6
  if (/^[!?]+$/.test(t)) continue;         // symbolic NAGs like ?!, ??, !
  if (/^\{/.test(t)) continue;
  sanMoves.push(t);
}

const chess = new Chess();
const plies = [];
for (const san of sanMoves) {
  const mv = chess.move(san);
  if (!mv) throw new Error('Illegal move in PGN: ' + san);
  const inCheck = chess.inCheck();
  const mate = chess.isCheckmate();
  plies.push({
    ply: plies.length + 1,
    moveNo: Math.floor(plies.length / 2) + 1,
    color: mv.color, // 'w' | 'b'
    san: mv.san,
    from: mv.from,
    to: mv.to,
    piece: mv.piece,
    captured: mv.captured || null,
    promotion: mv.promotion || null,
    flags: mv.flags,
    uci: mv.from + mv.to + (mv.promotion || ''),
    fen: chess.fen(),
    inCheck,
    mate,
  });
}
console.log(`Parsed ${plies.length} plies from PGN. Final FEN: ${chess.fen()}`);

(async () => {
  const startFen = new Chess().fen();
  const list = [{ fen: startFen, turn: 'w' }];
  for (const p of plies) {
    const turn = p.color === 'w' ? 'b' : 'w';
    list.push({ fen: p.fen, turn });
  }
  const total = MAX_PLIES ? Math.min(list.length, MAX_PLIES) : list.length;
  const positions = new Array(total);
  const jobs = [];
  let banner = '';
  let engineName = 'Stockfish 19';

  // terminal positions (checkmate / stalemate / draw): engine cannot search them
  for (let i = 0; i < total; i++) {
    const { fen, turn } = list[i];
    const probe = new Chess(fen);
    if (probe.isCheckmate() || probe.isStalemate() || probe.isInsufficientMaterial() || probe.isThreefoldRepetition() || probe.isDraw()) {
      const mate = probe.isCheckmate();
      const stalemate = probe.isStalemate();
      const cpWhite = mate ? (turn === 'w' ? -100000 : 100000) : 0;
      positions[i] = {
        ply: i, fen, turn, depth: 0,
        scoreType: mate ? 'mate' : 'cp', scoreRaw: 0, cpWhite,
        bestmoveUci: null, bestmoveSan: '—', pv: [],
        nodes: 0, timeMs: 0,
        inCheck: mate, mate,
        terminal: mate ? 'checkmate' : stalemate ? 'stalemate' : 'draw',
      };
      console.log(`[${i + 1}/${total}] terminal: ${mate ? 'checkmate' : stalemate ? 'stalemate' : 'draw'}`);
      continue;
    }
    jobs.push({ ply: i, fen, turn });
  }

  const t0 = Date.now();
  let doneJobs = 0;
  const W = Math.min(WORKERS, jobs.length);

  if (W <= 1) {
    const en = await startEngine();
    banner = en.name;
    engineName = (banner.match(/^Stockfish \d+/) || ['Stockfish 19'])[0];
    console.log('Engine:', banner, '| flavor:', ENGINE_FLAVOR, '| depth:', DEPTH, '| workers: 1');
    en.send('setoption name Hash value 128');
    en.send('setoption name Threads value 1');
    for (const job of jobs) {
      const probe = new Chess(job.fen);
      const res = await analyzePosition(en, job.fen, DEPTH);
      const rawScore = res.score;
      const cpWhite = whiteScore(rawScore, job.turn);
      const pv = uciToSan(job.fen, res.pvUci, 8);
      positions[job.ply] = {
        ply: job.ply, fen: job.fen, turn: job.turn, depth: res.depth,
        scoreType: rawScore ? rawScore.type : 'cp',
        scoreRaw: rawScore ? rawScore.value : 0,
        cpWhite,
        bestmoveUci: res.bestmove,
        bestmoveSan: pv.length ? pv[0].san : res.bestmove,
        pv: pv.map((x) => x.san),
        nodes: res.nodes, timeMs: res.timeMs,
        inCheck: probe.inCheck(), mate: false,
      };
      doneJobs++;
      if (job.ply % 10 === 0 || doneJobs === jobs.length) {
        const el = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`[${job.ply + 1}/${total}] d${res.depth} score=${rawScore ? rawScore.type + ' ' + rawScore.value : '?'} best=${res.bestmove} (${el}s)`);
      }
    }
    en.quit();
  } else {
    let printed = false;
    let nextJob = 0;
    await new Promise((resolve, reject) => {
      let finishedWorkers = 0;
      for (let w = 0; w < W; w++) {
        const wrk = new Worker(__filename, { workerData: { depth: DEPTH } });
        wrk.on('message', (m) => {
          if (m.banner) {
            if (!banner) banner = m.banner;
            if (!printed) { printed = true; console.log('Engine:', banner, '| flavor:', ENGINE_FLAVOR, '| depth:', DEPTH, '| workers:', W); }
          }
          if (m.ready) {
            if (nextJob < jobs.length) wrk.postMessage({ job: jobs[nextJob++] });
            else wrk.postMessage({ stop: true });
          }
          if (m.ply !== undefined) {
            positions[m.ply] = m.pos;
            doneJobs++;
            if (doneJobs % 25 === 0 || doneJobs === jobs.length) {
              console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] ${doneJobs}/${jobs.length}`);
            }
            if (doneJobs === jobs.length) resolve();
          }
          if (m.error) reject(new Error(m.error));
        });
        wrk.on('error', reject);
        wrk.on('exit', () => { finishedWorkers++; if (finishedWorkers === W) resolve(); });
      }
    });
    engineName = (banner.match(/^Stockfish \d+/) || ['Stockfish 19'])[0];
  }

  const out = {
    meta: headers,
    engine: { name: engineName, detail: banner, flavor: ENGINE_FLAVOR, depth: DEPTH },
    startFen,
    result: headers.Result,
    moves: plies,
    positions,
  };
  fs.writeFileSync(outJsonPath, JSON.stringify(out));
  console.log('Wrote', outJsonPath, 'positions:', positions.length, 'total time', ((Date.now() - t0) / 1000).toFixed(1) + 's');
  process.exit(0);
})();
