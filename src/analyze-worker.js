'use strict';

const { parentPort, workerData } = require('worker_threads');
const { Chess } = require('chess.js');
const sfInit = require('stockfish');

const ENGINE_FLAVOR = workerData.flavor || 'single';
const DEPTH = Number(workerData.depth || 18);
const HASH_MB = Math.max(16, Math.min(256, Number(workerData.hashMb || 64)));

let banner = '';
let onEngineLine = null;
let engine;

function waitForEngine(commands, label, timeoutMs, onLine) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(dispatch);
      onEngineLine = null;
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('Stockfish ' + label + ' 超时')), timeoutMs);
    // Send outside WASM callbacks to avoid re-entry.
    const dispatch = setTimeout(async () => {
      try {
        for (const command of commands) {
          if (settled) break;
          if (await engine.processCommand(command) === false) {
            throw new Error('Stockfish 命令失败：' + command.split(' ')[0]);
          }
        }
      } catch (err) {
        finish(err);
      }
    }, 0);
    onEngineLine = (line) => {
      try {
        if (/^(?:info string\s+)?(?:unknown command|illegal move|invalid fen|error\b)/i.test(line)) {
          throw new Error('Stockfish: ' + line);
        }
        const value = onLine(line);
        if (value !== undefined) finish(null, value);
      } catch (err) {
        finish(err);
      }
    };
  });
}

function analyzePosition(job) {
  const position = 'position fen ' + job.startFen + (job.moves.length ? ' moves ' + job.moves.join(' ') : '');
  let result;
  return waitForEngine([position, 'go depth ' + DEPTH], '局面分析', 90_000, (line) => {
    if (line.startsWith('info ')) {
      const score = line.match(/ score (cp|mate) (-?\d+)/);
      const depth = Number(line.match(/ depth (\d+)/)?.[1]);
      if (!score || !depth || /\b(?:upperbound|lowerbound)\b/.test(line)) return;
      result = {
        score: { type: score[1], value: Number(score[2]) },
        depth,
        nodes: Number(line.match(/ nodes (\d+)/)?.[1] || 0),
        timeMs: Number(line.match(/ time (\d+)/)?.[1] || 0),
        pvUci: line.match(/ pv (.+)$/)?.[1].trim().split(/\s+/) || [],
      };
    }
    if (line.startsWith('bestmove ')) {
      const bestmove = line.split(/\s+/)[1];
      if (!result || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(bestmove)) {
        throw new Error('Stockfish 未返回有效的局面评分或首选着法');
      }
      return { ...result, bestmove };
    }
  });
}

function uciToSan(fen, pvUci, maxMoves) {
  const c = new Chess(fen);
  const out = [];
  for (const u of pvUci.slice(0, maxMoves)) {
    if (!u || u.length < 4) break;
    try {
      const mv = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      out.push(mv.san);
    } catch {
      break;
    }
  }
  return out;
}

async function analyzeJob(job) {
  const { fen, turn, ply, inCheck, drawClaim } = job;
  const res = await analyzePosition(job);
  const { type: scoreType, value: scoreRaw } = res.score;
  const cp = scoreType === 'mate' ? Math.sign(scoreRaw) * (100000 - Math.abs(scoreRaw)) : scoreRaw;
  const pv = uciToSan(fen, res.pvUci, 8);
  const [bestmoveSan] = uciToSan(fen, [res.bestmove], 1);
  if (!bestmoveSan) throw new Error('Stockfish 返回的首选着法非法');
  parentPort.postMessage({
    ply,
    pos: {
      ply, fen, turn, scoreType, scoreRaw, inCheck, drawClaim,
      depth: res.depth,
      cpWhite: turn === 'w' ? cp : -cp,
      bestmoveUci: res.bestmove,
      bestmoveSan,
      pv,
      nodes: res.nodes,
      timeMs: res.timeMs,
      mate: false,
    },
  });
}

function reportError(err) {
  parentPort.postMessage({ error: err.message || String(err) });
}

(async () => {
  engine = sfInit(ENGINE_FLAVOR, (data) => {
    for (const part of String(data).split(/\r?\n/)) {
      const line = part.trim();
      if (/^Stockfish \d+/.test(line)) banner = line;
      onEngineLine?.(line);
    }
  });
  await waitForEngine(['uci'], 'uciok', 15_000, (line) => line === 'uciok' ? true : undefined);
  parentPort.postMessage({ initializing: true });
  await waitForEngine([
    'setoption name Hash value ' + HASH_MB,
    'setoption name Threads value 1',
    'isready',
  ], 'readyok', 15_000, (line) => line === 'readyok' ? true : undefined);
  parentPort.postMessage({ ready: true, banner });

  parentPort.on('message', (m) => {
    if (m.job) {
      analyzeJob(m.job)
        .then(() => parentPort.postMessage({ ready: true }))
        .catch(reportError);
    } else if (m.stop) {
      try { engine.terminate(); } catch {}
      parentPort.close();
    }
  });
})().catch(reportError);
