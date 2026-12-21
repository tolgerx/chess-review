'use strict';

const fs = require('fs');
const { spawn } = require('child_process');
const { parentPort, workerData } = require('worker_threads');
const { Chess } = require('chess.js');
const sfInit = require('stockfish');

const ENGINE_FLAVOR = workerData.flavor || 'single';
const DEPTH = Number(workerData.depth || 18);
const HASH_MB = Math.max(16, Math.min(256, Number(workerData.hashMb || 64)));
const SF_BIN = String(workerData.sfBin || '').trim();
const MOVETIME_BY_DEPTH = { 14: 6000, 18: 12000, 20: 25000 };
const rawMovetime = Number(workerData.movetimeMs);
const MOVETIME_MS = Number.isFinite(rawMovetime) && rawMovetime >= 100
  ? Math.floor(rawMovetime)
  : (MOVETIME_BY_DEPTH[DEPTH] || 12000);
const ANALYZE_TIMEOUT_MS = Math.max(45_000, MOVETIME_MS * 3);

let banner = '';
let onEngineLine = null;
let engine;
let stopping = false;

function handleLine(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line) return;
  if (/^Stockfish \d+/.test(line)) banner = line;
  onEngineLine?.(line);
}

function createNativeEngine(binPath) {
  const child = spawn(binPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const l of lines) handleLine(l);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    const msg = String(chunk || '').trim();
    if (msg && !stopping) {
      for (const l of msg.split(/\r?\n/)) {
        if (/error|illegal|invalid|unknown/i.test(l)) handleLine(l);
      }
    }
  });
  child.on('error', (err) => {
    if (!stopping) reportError(err);
  });
  child.on('exit', (code, signal) => {
    if (!stopping) {
      reportError(new Error(`原生 Stockfish 进程异常退出 (code=${code}, signal=${signal || 'none'})`));
    }
  });

  return {
    async processCommand(cmd) {
      if (stopping || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
      try {
        child.stdin.write(cmd + '\n');
        return true;
      } catch {
        return false;
      }
    },
    terminate() {
      stopping = true;
      try {
        if (child.stdin && child.stdin.writable) child.stdin.write('quit\n');
      } catch {}
      try { child.kill(); } catch {}
    },
  };
}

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
    // Send outside callbacks to avoid WASM re-entry.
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
  const goCmd = 'go depth ' + DEPTH + ' movetime ' + MOVETIME_MS;
  let result;
  let fallbackResult;
  return waitForEngine([position, goCmd], '局面分析', ANALYZE_TIMEOUT_MS, (line) => {
    if (line.startsWith('info ')) {
      const score = line.match(/ score (cp|mate) (-?\d+)/);
      const depth = Number(line.match(/ depth (\d+)/)?.[1]);
      if (!score || !depth) return;
      const entry = {
        score: { type: score[1], value: Number(score[2]) },
        depth,
        nodes: Number(line.match(/ nodes (\d+)/)?.[1] || 0),
        timeMs: Number(line.match(/ time (\d+)/)?.[1] || 0),
        pvUci: line.match(/ pv (.+)$/)?.[1].trim().split(/\s+/) || [],
      };
      if (/\b(?:upperbound|lowerbound)\b/.test(line)) {
        fallbackResult = entry;
      } else {
        result = entry;
      }
    }
    if (line.startsWith('bestmove ')) {
      const bestmove = line.split(/\s+/)[1];
      const chosen = result || fallbackResult;
      if (!chosen || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(bestmove)) {
        throw new Error('Stockfish 未返回有效的局面评分或首选着法');
      }
      return { ...chosen, bestmove };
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
  const useNative = Boolean(SF_BIN && fs.existsSync(SF_BIN));
  if (useNative) {
    engine = createNativeEngine(SF_BIN);
  } else {
    engine = sfInit(ENGINE_FLAVOR, (data) => {
      for (const part of String(data).split(/\r?\n/)) {
        handleLine(part);
      }
    });
  }
  await waitForEngine(['uci'], 'uciok', 15_000, (line) => line === 'uciok' ? true : undefined);
  parentPort.postMessage({ initializing: true });
  await waitForEngine([
    'setoption name Hash value ' + HASH_MB,
    'setoption name Threads value 1',
    'isready',
  ], 'readyok', 15_000, (line) => line === 'readyok' ? true : undefined);
  parentPort.postMessage({ ready: true, banner, mode: useNative ? 'native' : 'wasm' });

  parentPort.on('message', (m) => {
    if (m.job) {
      analyzeJob(m.job)
        .then(() => parentPort.postMessage({ ready: true }))
        .catch(reportError);
    } else if (m.stop) {
      stopping = true;
      try { engine.terminate(); } catch {}
      parentPort.close();
    }
  });
})().catch(reportError);
