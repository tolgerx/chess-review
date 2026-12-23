'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Chess } = require('chess.js');
const { Worker } = require('worker_threads');

const ALIASES_PATH = path.resolve(__dirname, '..', 'aliases.json');
const WORKER_PATH = path.join(__dirname, 'analyze-worker.js');
const MAX_PLIES = 400;
const STANDARD_DEPTH = 18;
const ALLOWED_DEPTHS = new Set([14, 18, 20]);
const DEFAULT_WORKERS = Math.max(1, Math.min(8, Math.floor(Number(process.env.WORKERS) || Math.min(2, os.cpus().length || 1))));
const DEFAULT_HASH_MB = Math.max(16, Math.min(256, Number(process.env.SF_HASH_MB || 64)));
const ENGINE_FLAVOR = process.env.SF_FLAVOR || 'single';
const SF_BIN = String(process.env.SF_BIN || '').trim();
const MOVETIME_BY_DEPTH = { 14: 6000, 18: 12000, 20: 25000 };
const JOB_TIMEOUT_MS = 10 * 60 * 1000;

function i18nError(zhMsg, i18nKey, i18nParams) {
  const err = new Error(zhMsg);
  err.i18nKey = i18nKey;
  if (i18nParams) err.i18nParams = i18nParams;
  return err;
}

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
  if (!raw) throw i18nError('PGN 内容不能为空', 'pgn_empty');

  // Read only the first game's headers and main line. Comments consume their
  // delimiters before any variation or result is interpreted.
  const headers = Object.create(null);
  const sanMoves = [];
  const moveClocks = new Map();
  const token = /\s+|[;%][^\r\n]*|\{[^}]*\}|\[([A-Za-z0-9_]+)\s+"((?:\\["\\]|[^"\\])*)"\s*\]|[()]|\$\d+|\d+\.+|[!?]+|[^\s{}[\]();%$!?]+/y;
  let variationDepth = 0;
  let movetextStarted = false;
  let canAttachClock = false;
  let movetextResult;
  function parseClockComment(comment) {
    const m = comment.match(/\[%clk\s+(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)\]/i);
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    const sec = Number(m[3]);
    if (!Number.isFinite(h) || !Number.isFinite(min) || !Number.isFinite(sec) || min >= 60 || sec >= 60) return null;
    const totalTenths = Math.round((h * 3600 + min * 60 + sec) * 10);
    if (!Number.isSafeInteger(totalTenths) || totalTenths < 0) return null;
    const clkSec = totalTenths / 10;
    const wholeSec = Math.floor(totalTenths / 10);
    const remTenths = totalTenths % 10;
    const hours = Math.floor(wholeSec / 3600);
    const mins = Math.floor(wholeSec / 60) % 60;
    const secs = wholeSec % 60;
    const hasFrac = clkSec < 60 && remTenths !== 0;
    const secStr = hasFrac ? `${String(secs).padStart(2, '0')}.${remTenths}` : String(secs).padStart(2, '0');
    const clk = hours > 0
      ? `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
      : `${mins}:${secStr}`;
    return { clk, clkSec };
  }
  while (token.lastIndex < raw.length) {
    const part = token.exec(raw);
    if (!part) throw i18nError('PGN 注释、标签或着法格式无效', 'pgn_invalid_token');
    const [value, tag, tagValue] = part;
    if (value[0] === '{') {
      if (!variationDepth && canAttachClock && sanMoves.length > 0 && !moveClocks.has(sanMoves.length - 1)) {
        const parsedClk = parseClockComment(value);
        if (parsedClk) moveClocks.set(sanMoves.length - 1, parsedClk);
      }
      continue;
    }
    if (/^[\s;%]/.test(value)) continue;
    if (tag) {
      if (variationDepth) continue;
      if (movetextStarted) break;
      headers[tag] = tagValue.replace(/\\(["\\])/g, '$1');
      continue;
    }
    if (value === '(') { variationDepth++; continue; }
    if (value === ')') {
      if (!variationDepth) throw i18nError('PGN 变着括号不匹配', 'pgn_unmatched_parens');
      variationDepth--;
      continue;
    }
    if (variationDepth) continue;
    movetextStarted = true;
    if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(value)) {
      movetextResult = value;
      break;
    }
    if (/^\d+\.+$/.test(value)) {
      canAttachClock = false;
      continue;
    }
    if (/^(?:\$\d+|[!?]+)$/.test(value)) continue;
    sanMoves.push(value);
    canAttachClock = true;
  }
  if (variationDepth) throw i18nError('PGN 变着括号不匹配', 'pgn_unmatched_parens');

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
    throw i18nError('未在 PGN 中解析到有效着法，请检查格式', 'pgn_no_moves');
  }
  if (sanMoves.length > MAX_PLIES) {
    throw i18nError(`着法过长（${sanMoves.length} 半回合），单局最多支持 ${MAX_PLIES} 半回合`, 'pgn_too_long', { count: sanMoves.length, max: MAX_PLIES });
  }

  let chess;
  if (headers.FEN) {
    try {
      chess = new Chess(headers.FEN);
    } catch (e) {
      throw i18nError('PGN 中的起始 FEN 无效：' + headers.FEN, 'pgn_invalid_fen', { fen: headers.FEN });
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
      throw i18nError(`无法解析着法 "${san}"（第 ${plies.length + 1} 半回合），请确认 PGN 完整且合法`, 'pgn_invalid_move', { san, ply: plies.length + 1 });
    }
    if (!mv) {
      throw i18nError(`非法着法 "${san}"（第 ${plies.length + 1} 半回合）`, 'pgn_illegal_move', { san, ply: plies.length + 1 });
    }
    const clkInfo = moveClocks.get(plies.length);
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
      ...(clkInfo ? { clk: clkInfo.clk, clkSec: clkInfo.clkSec } : {}),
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
  const rawDepth = Number(options.depth);
  const depth = Number.isInteger(rawDepth) && rawDepth > 0 ? rawDepth : STANDARD_DEPTH;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const workersCount = Math.max(1, Math.min(8, Math.floor(Number(options.workers) || DEFAULT_WORKERS)));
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
      // Partition into contiguous slices and pop in reverse order so each worker keeps TT/Hash locality.
      const slices = Array.from({ length: W }, (_, idx) => ({
        start: Math.floor((idx * jobs.length) / W),
        end: Math.floor(((idx + 1) * jobs.length) / W),
      }));
      function takeNextJob(workerIdx) {
        const own = slices[workerIdx];
        if (own && own.start < own.end) {
          return jobs[--own.end];
        }
        let victim = null;
        let maxRemaining = 0;
        for (const s of slices) {
          const rem = s.end - s.start;
          if (rem > maxRemaining) {
            maxRemaining = rem;
            victim = s;
          }
        }
        if (victim && victim.start < victim.end) {
          return jobs[victim.start++];
        }
        return null;
      }
      let finishedJobs = 0;
      let settled = false;

      await new Promise((resolve, reject) => {
        const deadlines = new Map();
        const timeout = setTimeout(() => {
          if (!settled) {
            settled = true;
            clearDeadlines();
            reject(i18nError('分析超时（超过 10 分钟）', 'analyze_timeout'));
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
          deadlines.set(worker, setTimeout(() => doneErr(i18nError('Stockfish ' + label + ' 超时', 'worker_timeout', { label })), ms));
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
              const job = takeNextJob(w);
              if (job) {
                setDeadline(wrk, '局面分析', posDeadlineMs);
                wrk.postMessage({ job });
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
              doneErr(i18nError(`分析线程异常退出 (code ${code})`, 'worker_exit', { code }));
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
  STANDARD_DEPTH,
  ALLOWED_DEPTHS,
  MAX_PLIES,
};
