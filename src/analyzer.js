'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Chess } = require('chess.js');
const { Worker } = require('worker_threads');

const ALIASES_PATH = path.resolve(__dirname, '..', 'aliases.json');
const WORKER_PATH = path.join(__dirname, 'analyze-worker.js');
const MAX_PLIES = 400;
const ALLOWED_DEPTHS = new Set([14, 18, 20]);
const DEFAULT_WORKERS = Math.max(1, Math.min(8, Number(process.env.WORKERS || Math.min(2, os.cpus().length || 1))));
const DEFAULT_HASH_MB = Math.max(16, Math.min(256, Number(process.env.SF_HASH_MB || 64)));
const ENGINE_FLAVOR = process.env.SF_FLAVOR || 'single';
const SF_BIN = String(process.env.SF_BIN || '').trim();
const MOVETIME_BY_DEPTH = { 14: 6000, 18: 12000, 20: 25000 };
const JOB_TIMEOUT_MS = 10 * 60 * 1000;

function movetimeForDepth(depth, overrideMs) {
  const n = Number(overrideMs);
  if (Number.isFinite(n) && n >= 100) return Math.floor(n);
  return MOVETIME_BY_DEPTH[depth] || 12000;
}

function loadAliases() {
  try {
    return JSON.parse(fs.readFileSync(ALIASES_PATH, 'utf8'));
  } catch (e) {
    return {};
  }
}

function positionState(chess) {
  const mate = chess.isCheckmate();
  const terminal = mate ? 'checkmate' : chess.isStalemate() ? 'stalemate' :
    chess.isInsufficientMaterial() ? 'draw' : null;
  return {
    inCheck: chess.inCheck(),
    mate,
    terminal,
    drawClaim: terminal ? null : chess.isThreefoldRepetition() ? 'threefold' :
      chess.isDrawByFiftyMoves() ? 'fifty-move' : null,
  };
}

function parsePgn(rawPgn) {
  const raw = String(rawPgn || '').replace(/^\uFEFF/, '').trim();
  if (!raw) throw new Error('PGN 内容不能为空');

  // Read only the first game's headers and main line. Comments consume their
  // delimiters before any variation or result is interpreted.
  const headers = Object.create(null);
  const sanMoves = [];
  const token = /\s+|[;%][^\r\n]*|\{[^}]*\}|\[([A-Za-z0-9_]+)\s+"((?:\\["\\]|[^"\\])*)"\s*\]|[()]|\$\d+|\d+\.+|[!?]+|[^\s{}[\]();%$!?]+/y;
  let variationDepth = 0;
  let movetextStarted = false;
  let movetextResult;
  while (token.lastIndex < raw.length) {
    const part = token.exec(raw);
    if (!part) throw new Error('PGN 注释、标签或着法格式无效');
    const [value, tag, tagValue] = part;
    if (/^[\s{;%]/.test(value)) continue;
    if (tag) {
      if (variationDepth) continue;
      if (movetextStarted) break;
      headers[tag] = tagValue.replace(/\\(["\\])/g, '$1');
      continue;
    }
    if (value === '(') { variationDepth++; continue; }
    if (value === ')') {
      if (!variationDepth) throw new Error('PGN 变着括号不匹配');
      variationDepth--;
      continue;
    }
    if (variationDepth) continue;
    movetextStarted = true;
    if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(value)) {
      movetextResult = value;
      break;
    }
    if (/^(?:\d+\.+|\$\d+|[!?]+)$/.test(value)) continue;
    sanMoves.push(value);
  }
  if (variationDepth) throw new Error('PGN 变着括号不匹配');

  const aliases = loadAliases();
  const lowerAliases = Object.create(null);
  for (const [k, v] of Object.entries(aliases)) {
    lowerAliases[k.toLowerCase()] = v;
  }
  const applyAlias = (name) => lowerAliases[String(name).trim().toLowerCase()] || name;
  const applyAliasInText = (s) => {
    let out = String(s);
    for (const [k, v] of Object.entries(aliases)) {
      out = out.split(k).join(v);
    }
    return out;
  };
  for (const key of ['White', 'Black']) {
    if (headers[key]) headers[key] = applyAlias(headers[key]);
  }
  if (headers.Termination) {
    headers.Termination = applyAliasInText(headers.Termination);
  }

  if (sanMoves.length === 0) {
    throw new Error('未在 PGN 中解析到有效着法，请检查格式');
  }
  if (sanMoves.length > MAX_PLIES) {
    throw new Error(`着法过长（${sanMoves.length} 半回合），单局最多支持 ${MAX_PLIES} 半回合`);
  }

  let chess;
  if (headers.FEN) {
    try {
      chess = new Chess(headers.FEN);
    } catch (e) {
      throw new Error('PGN 中的起始 FEN 无效：' + headers.FEN);
    }
  } else {
    chess = new Chess();
  }
  const startFen = chess.fen();
  const startState = positionState(chess);

  const plies = [];
  let moveNo = Number(startFen.split(' ')[5]);
  for (const san of sanMoves) {
    let mv = null;
    try {
      mv = chess.move(san);
    } catch (e) {
      throw new Error(`无法解析着法 "${san}"（第 ${plies.length + 1} 半回合），请确认 PGN 完整且合法`);
    }
    if (!mv) {
      throw new Error(`非法着法 "${san}"（第 ${plies.length + 1} 半回合）`);
    }
    plies.push({
      ply: plies.length + 1,
      moveNo,
      color: mv.color,
      san: mv.san,
      from: mv.from,
      to: mv.to,
      piece: mv.piece,
      captured: mv.captured || null,
      promotion: mv.promotion || null,
      flags: mv.flags,
      uci: mv.from + mv.to + (mv.promotion || ''),
      fen: chess.fen(),
      ...positionState(chess),
    });
    if (mv.color === 'b') moveNo++;
  }

  if ((!headers.Result || headers.Result === '*') && movetextResult) {
    headers.Result = movetextResult;
  } else if (!headers.Result) {
    if (chess.isCheckmate()) {
      headers.Result = chess.turn() === 'w' ? '0-1' : '1-0';
    } else if (plies.at(-1).terminal) {
      headers.Result = '1/2-1/2';
    } else {
      headers.Result = '*';
    }
  }

  return { headers, startFen, plies, startState };
}

async function analyzePgn(rawPgn, options = {}) {
  const depth = ALLOWED_DEPTHS.has(Number(options.depth)) ? Number(options.depth) : 18;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const workersCount = Math.max(1, Number(options.workers || DEFAULT_WORKERS));
  const movetimeMs = movetimeForDepth(depth, options.movetimeMs);
  const posDeadlineMs = Math.max(60_000, movetimeMs * 3);

  const { headers, startFen, plies, startState } = parsePgn(rawPgn);
  const startTurn = startFen.split(' ')[1] === 'b' ? 'b' : 'w';

  const list = [{ fen: startFen, turn: startTurn, ...startState }];
  for (const p of plies) {
    list.push({ ...p, turn: p.color === 'w' ? 'b' : 'w' });
  }

  const total = list.length;
  const positions = new Array(total);
  const jobs = [];
  const history = plies.map((p) => p.uci);
  let donePositions = 0;

  for (let i = 0; i < total; i++) {
    const { fen, turn, terminal, inCheck, mate, drawClaim } = list[i];
    if (terminal) {
      const cpWhite = mate ? (turn === 'w' ? -100000 : 100000) : 0;
      positions[i] = {
        ply: i,
        fen,
        turn,
        depth: 0,
        scoreType: mate ? 'mate' : 'cp',
        scoreRaw: 0,
        cpWhite,
        bestmoveUci: null,
        bestmoveSan: '—',
        pv: [],
        nodes: 0,
        timeMs: 0,
        inCheck,
        mate,
        terminal,
      };
      donePositions++;
      continue;
    }
    jobs.push({ ply: i, fen, turn, startFen, moves: history.slice(0, i), inCheck, drawClaim });
  }

  const t0 = Date.now();
  onProgress({ done: donePositions, total, plies: plies.length, depth, elapsedMs: 0, phase: 'starting' });

  let banner = '';
  let engineMode = SF_BIN ? 'native' : 'wasm';
  const activeWorkers = [];

  try {
    if (jobs.length > 0) {
      const W = Math.min(workersCount, jobs.length);
      let nextJob = 0;
      let finishedJobs = 0;
      let settled = false;

      await new Promise((resolve, reject) => {
        const deadlines = new Map();
        const timeout = setTimeout(() => {
          if (!settled) {
            settled = true;
            clearDeadlines();
            reject(new Error('分析超时（超过 10 分钟）'));
          }
        }, JOB_TIMEOUT_MS);

        const doneOk = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            clearDeadlines();
            resolve();
          }
        };
        const doneErr = (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            clearDeadlines();
            reject(err);
          }
        };

        function clearDeadlines() {
          for (const deadline of deadlines.values()) clearTimeout(deadline);
          deadlines.clear();
        }
        function setDeadline(worker, label, ms) {
          clearTimeout(deadlines.get(worker));
          deadlines.set(worker, setTimeout(() => doneErr(new Error('Stockfish ' + label + ' 超时')), ms));
        }

        for (let w = 0; w < W; w++) {
          const wrk = new Worker(WORKER_PATH, {
            workerData: {
              depth,
              flavor: ENGINE_FLAVOR,
              hashMb: DEFAULT_HASH_MB,
              sfBin: SF_BIN,
              movetimeMs,
            },
          });
          activeWorkers.push(wrk);
          setDeadline(wrk, 'uciok', 15_000);

          wrk.on('message', (m) => {
            if (settled) return;
            if (m.initializing) setDeadline(wrk, 'readyok', 15_000);
            if (m.banner && !banner) banner = m.banner;
            if (m.mode) engineMode = m.mode;
            if (m.error) {
              doneErr(new Error(m.error));
              return;
            }
            if (m.ply !== undefined) {
              positions[m.ply] = m.pos;
              finishedJobs++;
              donePositions++;
              onProgress({
                done: donePositions,
                total,
                plies: plies.length,
                depth,
                elapsedMs: Date.now() - t0,
                phase: 'analyzing',
              });
              if (finishedJobs === jobs.length) {
                doneOk();
                return;
              }
            }
            if (m.ready) {
              if (nextJob < jobs.length) {
                setDeadline(wrk, '局面分析', posDeadlineMs);
                wrk.postMessage({ job: jobs[nextJob++] });
              } else {
                clearTimeout(deadlines.get(wrk));
                deadlines.delete(wrk);
                wrk.postMessage({ stop: true });
              }
            }
          });

          wrk.on('error', (err) => doneErr(err));
          wrk.on('exit', (code) => {
            if (!settled && (code !== 0 || deadlines.has(wrk))) {
              doneErr(new Error(`分析线程异常退出 (code ${code})`));
            }
          });
        }
      });
    }
  } finally {
    await Promise.all(
      activeWorkers.map(async (wrk) => {
        try { wrk.postMessage({ stop: true }); } catch (e) {}
        try { await wrk.terminate(); } catch (e) {}
      })
    );
  }

  const engineName = (banner.match(/^Stockfish \d+/) || ['Stockfish 19'])[0];
  return {
    meta: headers,
    engine: {
      name: engineName,
      detail: banner || (engineMode === 'native' ? 'Stockfish 19 Native' : 'Stockfish 19 WASM'),
      flavor: ENGINE_FLAVOR,
      mode: engineMode,
      depth,
    },
    startFen,
    result: headers.Result,
    moves: plies,
    positions,
  };
}

module.exports = {
  parsePgn,
  analyzePgn,
  ALLOWED_DEPTHS,
  MAX_PLIES,
};
