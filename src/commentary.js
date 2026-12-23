'use strict';

function getConfig() {
  const apiKey = String(process.env.LLM_API_KEY || '').trim();
  const baseUrl = String(process.env.LLM_BASE_URL || 'https://api.deepseek.com').trim();
  const model = String(process.env.LLM_MODEL_NAME || 'deepseek-flash').trim() || 'deepseek-flash';
  const rawTimeout = Number(process.env.LLM_TIMEOUT_MS || 90000);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 1000 ? rawTimeout : 90000;
  return { apiKey, baseUrl, model, timeoutMs };
}

function isCommentaryEnabled() {
  return Boolean(getConfig().apiKey);
}

function buildCommentaryEndpoint(baseUrl) {
  const trimmed = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://api.deepseek.com/v1/chat/completions';
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  if (/\/(?:v1|openai)$/i.test(trimmed)) return trimmed + '/chat/completions';
  return trimmed + '/v1/chat/completions';
}

function winPct(pos) {
  if (!pos) return 50;
  if (pos.scoreType === 'mate' || Math.abs(pos.cpWhite) >= 90000) {
    return pos.cpWhite > 0 ? 100 : 0;
  }
  const cp = Number(pos.cpWhite) || 0;
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

function scoreText(pos) {
  if (!pos) return '0.0';
  if (pos.scoreType === 'mate' || Math.abs(pos.cpWhite) >= 90000) {
    const n = pos.cpWhite > 0 ? Math.max(0, 100000 - pos.cpWhite) : Math.max(0, 100000 + pos.cpWhite);
    const sign = pos.cpWhite >= 0 ? '+' : '-';
    return n === 0 ? `${sign}M0` : `${sign}M${n}`;
  }
  const pawns = (Number(pos.cpWhite) || 0) / 100;
  return (pawns >= 0 ? '+' : '') + pawns.toFixed(1);
}

const PIECE_VAL = { p: 1, n: 3, b: 3, r: 5, q: 9 };
function normalizeCommentaryLang(lang) {
  const s = String(lang || '').trim().toLowerCase();
  return s === 'en' || s.startsWith('en-') ? 'en' : 'zh';
}

function materialFromFen(fen, lang = 'zh') {
  if (!fen) return { white: 0, black: 0, diff: 0, counts: '' };
  const board = String(fen).split(' ')[0] || '';
  const w = { q: 0, r: 0, b: 0, n: 0, p: 0 };
  const b = { q: 0, r: 0, b: 0, n: 0, p: 0 };
  let wm = 0, bm = 0;
  for (const ch of board) {
    const lo = ch.toLowerCase();
    if (!(lo in PIECE_VAL)) continue;
    if (ch === ch.toUpperCase()) {
      w[lo]++; wm += PIECE_VAL[lo];
    } else {
      b[lo]++; bm += PIECE_VAL[lo];
    }
  }
  const fmt = (c) => `Q${c.q}R${c.r}B${c.b}N${c.n}P${c.p}`;
  const diff = wm - bm;
  const isEn = normalizeCommentaryLang(lang) === 'en';
  return {
    white: wm,
    black: bm,
    diff,
    label: isEn
      ? (diff === 0 ? 'Equal' : (diff > 0 ? `White +${diff}` : `Black +${-diff}`))
      : (diff === 0 ? '子力均等' : (diff > 0 ? `白多${diff}分` : `黑多${-diff}分`)),
    counts: isEn ? `White(${fmt(w)}) vs Black(${fmt(b)})` : `白(${fmt(w)}) vs 黑(${fmt(b)})`,
  };
}

function moveNumberForPly(plyIndex, startsBlack, startMoveNo) {
  return startMoveNo + Math.floor((plyIndex + startsBlack) / 2);
}

function formatMoveStr(mv, plyIndex, startsBlack, startMoveNo) {
  const no = mv.moveNo || moveNumberForPly(plyIndex, startsBlack, startMoveNo);
  return mv.color === 'w' ? `${no}. ${mv.san}` : `${no}... ${mv.san}`;
}

function classifyLoss(loss, isBest, lang = 'zh') {
  const isEn = normalizeCommentaryLang(lang) === 'en';
  if (loss >= 20) return { cls: 'blunder', label: isEn ? 'Blunder' : '漏着' };
  if (loss >= 10) return { cls: 'mistake', label: isEn ? 'Mistake' : '失误' };
  if (loss >= 5) return { cls: 'inaccuracy', label: isEn ? 'Inaccuracy' : '不精确' };
  if (isBest) return { cls: 'best', label: isEn ? 'Best' : '最佳' };
  return { cls: 'ok', label: isEn ? 'Solid' : '稳健' };
}

function getPhaseBoundaries(totalPlies) {
  const openEnd = Math.min(30, Math.max(2, Math.round(totalPlies * 0.25)));
  const midEnd = Math.min(80, Math.round(totalPlies * (80 / 120)));
  return { openEnd, midEnd };
}

function phaseForPly(ply, boundaries) {
  if (ply <= boundaries.openEnd) return 'opening';
  if (boundaries.midEnd > boundaries.openEnd && ply <= boundaries.midEnd) return 'middlegame';
  if (boundaries.midEnd >= boundaries.openEnd && boundaries.midEnd < ply) return 'endgame';
  return 'middlegame';
}

const PHASE_LABEL = {
  zh: { opening: '开局', middlegame: '中局', endgame: '残局' },
  en: { opening: 'Opening', middlegame: 'Middlegame', endgame: 'Endgame' },
};

function makePhaseBucket() {
  return { accSum: 0, moves: 0, blunders: 0, mistakes: 0, inaccuracies: 0 };
}

function finalizePhaseBucket(b) {
  return {
    moves: b.moves,
    accuracy: b.moves ? Number((b.accSum / b.moves).toFixed(1)) : null,
    blunders: b.blunders,
    mistakes: b.mistakes,
    inaccuracies: b.inaccuracies,
  };
}

function parseTimeControl(raw, lang = 'zh') {
  const isEn = normalizeCommentaryLang(lang) === 'en';
  const s = String(raw || '').trim();
  if (!s || s === '-' || s === '?') {
    return { raw: s, display: '', baseSec: null, incSec: null, hasIncrement: null, category: 'unknown', label: '' };
  }
  const daily = s.match(/^(\d+)\/(\d+)$/);
  if (daily) {
    const sec = Number(daily[2]);
    if (Number.isFinite(sec) && sec >= 3600) {
      const days = Math.round((sec / 86400) * 10) / 10;
      const display = sec % 86400 === 0 ? `${Math.round(sec / 86400)}d` : `${days}d`;
      return {
        raw: s,
        display,
        baseSec: sec,
        incSec: 0,
        hasIncrement: false,
        category: 'daily',
        label: isEn ? `Daily (${display} per move)` : `每日棋 Daily（每步 ${display}）`,
      };
    }
  }
  const m = s.match(/^(\d+)(?:\+(\d+))?$/);
  if (!m) {
    return { raw: s, display: s, baseSec: null, incSec: null, hasIncrement: null, category: 'unknown', label: s };
  }
  const baseSec = Number(m[1]);
  const incSec = Number(m[2] || 0);
  const display = baseSec < 60
    ? (incSec > 0 ? `${baseSec}s+${incSec}` : `${baseSec}s`)
    : `${baseSec % 60 === 0 ? baseSec / 60 : Number((baseSec / 60).toFixed(1))}+${incSec}`;
  const estSec = baseSec + 40 * incSec;
  let category = 'classical';
  let catZh = '慢棋 Classical';
  let catEn = 'Classical';
  if (estSec < 180) {
    category = 'bullet';
    catZh = '超快棋 Bullet';
    catEn = 'Bullet';
  } else if (estSec < 600) {
    category = 'blitz';
    catZh = '快棋 Blitz';
    catEn = 'Blitz';
  } else if (estSec < 1800) {
    category = 'rapid';
    catZh = '中速棋 Rapid';
    catEn = 'Rapid';
  }
  const hasIncrement = incSec > 0;
  const label = isEn
    ? `${catEn} (${display}, ${hasIncrement ? `+${incSec}s increment` : 'no increment'})`
    : `${catZh}（${display}，${hasIncrement ? `每步+${incSec}秒` : '无加秒'}）`;
  return { raw: s, display, baseSec, incSec, hasIncrement, category, label };
}

function lowTimeThreshold(category) {
  if (category === 'bullet') return 15;
  if (category === 'blitz') return 30;
  if (category === 'rapid' || category === 'classical') return 60;
  if (category === 'daily') return 0;
  return 20;
}

function makeClockBucket() {
  return {
    hasClk: false,
    finalClk: null,
    minClkSec: Infinity,
    spentSum: 0,
    spentCnt: 0,
    maxSpentSec: 0,
    maxSpentMove: '',
    lowTimeMoves: 0,
    lowTimeErrors: 0,
  };
}

function finalizeClockBucket(b) {
  if (!b.hasClk) return null;
  return {
    finalClk: b.finalClk,
    minClkSec: Number.isFinite(b.minClkSec) ? b.minClkSec : null,
    avgSpentSec: b.spentCnt ? Number((b.spentSum / b.spentCnt).toFixed(1)) : null,
    maxSpentSec: b.spentCnt ? b.maxSpentSec : null,
    maxSpentMove: b.spentCnt ? b.maxSpentMove : '',
    lowTimeMoves: b.lowTimeMoves,
    lowTimeErrors: b.lowTimeErrors,
  };
}

function computeStatsAndMoves(analysisData, lang = 'zh') {
  const normalizedLang = normalizeCommentaryLang(lang);
  const isEn = normalizedLang === 'en';
  const phaseLabels = PHASE_LABEL[normalizedLang];
  const moves = Array.isArray(analysisData && analysisData.moves) ? analysisData.moves : [];
  const positions = Array.isArray(analysisData && analysisData.positions) ? analysisData.positions : [];
  const startFen = String((analysisData && analysisData.startFen) || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  const fields = startFen.split(/\s+/);
  const startsBlack = fields[1] === 'b' ? 1 : 0;
  const startMoveNo = Math.max(1, Number(fields[5]) || 1);
  const W = positions.map(winPct);
  const boundaries = getPhaseBoundaries(moves.length);
  const timeControl = parseTimeControl(analysisData && analysisData.meta && analysisData.meta.TimeControl, normalizedLang);
  const lowThreshold = lowTimeThreshold(timeControl.category);
  const prevClk = { w: null, b: null };
  const clockBuckets = { w: makeClockBucket(), b: makeClockBucket() };

  let wAccSum = 0, wCnt = 0, bAccSum = 0, bCnt = 0, wBlunders = 0, bBlunders = 0;
  let wMistakes = 0, bMistakes = 0, wInacc = 0, bInacc = 0;
  const phaseBuckets = {
    w: { opening: makePhaseBucket(), middlegame: makePhaseBucket(), endgame: makePhaseBucket() },
    b: { opening: makePhaseBucket(), middlegame: makePhaseBucket(), endgame: makePhaseBucket() },
  };
  const detailed = [];
  const allErrors = [];

  for (let i = 1; i <= moves.length; i++) {
    const mv = moves[i - 1];
    const pBefore = positions[i - 1];
    const pAfter = positions[i];
    if (!pBefore || !pAfter) continue;
    const beforeW = W[i - 1];
    const afterW = W[i];
    const wpBefore = mv.color === 'w' ? beforeW : (100 - beforeW);
    const wpAfter = mv.color === 'w' ? afterW : (100 - afterW);
    const loss = Math.max(0, wpBefore - wpAfter);
    const isBest = Boolean(pBefore.bestmoveUci && mv.uci && pBefore.bestmoveUci.toLowerCase() === mv.uci.toLowerCase());
    const { cls, label } = classifyLoss(loss, isBest, normalizedLang);
    const acc = loss <= 0 ? 100 : Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669));
    const phaseKey = phaseForPly(i, boundaries);
    const sideKey = mv.color === 'w' ? 'w' : 'b';
    const pb = phaseBuckets[sideKey][phaseKey];
    pb.accSum += acc;
    pb.moves++;
    if (loss >= 20) pb.blunders++;
    else if (loss >= 10) pb.mistakes++;
    else if (loss >= 5) pb.inaccuracies++;

    if (mv.color === 'w') {
      wAccSum += acc; wCnt++;
      if (loss >= 20) wBlunders++;
      else if (loss >= 10) wMistakes++;
      else if (loss >= 5) wInacc++;
    } else {
      bAccSum += acc; bCnt++;
      if (loss >= 20) bBlunders++;
      else if (loss >= 10) bMistakes++;
      else if (loss >= 5) bInacc++;
    }

    const moveStr = formatMoveStr(mv, i - 1, startsBlack, startMoveNo);
    const matBefore = materialFromFen(pBefore.fen, normalizedLang);
    const matAfter = materialFromFen(pAfter.fen, normalizedLang);
    const actualCont = [];
    for (let j = i; j < Math.min(moves.length, i + 3); j++) {
      actualCont.push(formatMoveStr(moves[j], j, startsBlack, startMoveNo));
    }

    let moveClk = null;
    let moveClkSec = null;
    let spentSec = null;
    let inTimeTrouble = false;
    if (Number.isFinite(mv.clkSec)) {
      const cb = clockBuckets[sideKey];
      cb.hasClk = true;
      moveClkSec = mv.clkSec;
      moveClk = mv.clk || null;
      cb.finalClk = moveClk;
      if (moveClkSec < cb.minClkSec) cb.minClkSec = moveClkSec;
      if (prevClk[sideKey] !== null && timeControl.incSec !== null) {
        const calcSpent = Math.round((prevClk[sideKey] - moveClkSec + (timeControl.incSec || 0)) * 10) / 10;
        if (calcSpent >= 0) {
          spentSec = calcSpent;
          cb.spentSum += calcSpent;
          cb.spentCnt++;
          if (calcSpent > cb.maxSpentSec) {
            cb.maxSpentSec = calcSpent;
            cb.maxSpentMove = moveStr;
          }
        }
      }
      prevClk[sideKey] = moveClkSec;
      inTimeTrouble = lowThreshold > 0 && moveClkSec <= lowThreshold;
      if (inTimeTrouble) {
        cb.lowTimeMoves++;
        if (loss >= 10) cb.lowTimeErrors++;
      }
    }

    const item = {
      ply: i,
      moveStr,
      phase: phaseLabels[phaseKey],
      phaseKey,
      side: mv.color === 'w' ? (isEn ? 'White' : '白方') : (isEn ? 'Black' : '黑方'),
      color: mv.color,
      san: mv.san,
      tag: label,
      cls,
      isBest,
      wpBefore: Number(wpBefore.toFixed(1)),
      wpAfter: Number(wpAfter.toFixed(1)),
      loss: Number(loss.toFixed(1)),
      swing: Number(Math.abs(afterW - beforeW).toFixed(1)),
      beforeW: Number(beforeW.toFixed(1)),
      afterW: Number(afterW.toFixed(1)),
      scoreBefore: scoreText(pBefore),
      scoreAfter: scoreText(pAfter),
      matBefore: `${matBefore.label} (${matBefore.counts})`,
      matAfter: `${matAfter.label} (${matAfter.counts})`,
      bestSan: pBefore.bestmoveSan || '',
      bestPv: Array.isArray(pBefore.pv) ? pBefore.pv.slice(0, 6) : [],
      actualContinuation: actualCont,
      captured: Boolean(mv.captured),
      inCheck: Boolean(mv.inCheck),
      mate: Boolean(mv.mate || pAfter.terminal === 'checkmate'),
      fenBefore: pBefore.fen || '',
      ...(moveClkSec !== null ? {
        clk: moveClk,
        clkSec: moveClkSec,
        ...(spentSec !== null ? { spentSec } : {}),
        ...(inTimeTrouble ? { inTimeTrouble: true } : {}),
      } : {}),
    };
    detailed.push(item);

    if (loss >= 5) {
      allErrors.push({
        ply: i,
        moveStr,
        phase: phaseLabels[phaseKey],
        side: item.side,
        loss: item.loss,
        tag: label,
        bestSan: item.bestSan,
        ...(moveClk ? { clk: moveClk } : {}),
        ...(inTimeTrouble ? { inTimeTrouble: true } : {}),
      });
    }
  }

  const whiteClock = finalizeClockBucket(clockBuckets.w);
  const blackClock = finalizeClockBucket(clockBuckets.b);

  return {
    W,
    startsBlack,
    startMoveNo,
    detailed,
    allErrors,
    timeControl,
    stats: {
      whiteAccuracy: wCnt ? Number((wAccSum / wCnt).toFixed(1)) : null,
      blackAccuracy: bCnt ? Number((bAccSum / bCnt).toFixed(1)) : null,
      whiteBlunders: wBlunders,
      whiteMistakes: wMistakes,
      whiteInaccuracies: wInacc,
      blackBlunders: bBlunders,
      blackMistakes: bMistakes,
      blackInaccuracies: bInacc,
      whitePhases: {
        opening: finalizePhaseBucket(phaseBuckets.w.opening),
        middlegame: finalizePhaseBucket(phaseBuckets.w.middlegame),
        endgame: finalizePhaseBucket(phaseBuckets.w.endgame),
      },
      blackPhases: {
        opening: finalizePhaseBucket(phaseBuckets.b.opening),
        middlegame: finalizePhaseBucket(phaseBuckets.b.middlegame),
        endgame: finalizePhaseBucket(phaseBuckets.b.endgame),
      },
      ...(whiteClock ? { whiteClock } : {}),
      ...(blackClock ? { blackClock } : {}),
      rounds: moves.length ? Math.ceil((moves.length + startsBlack) / 2) : 0,
    },
  };
}

function selectKeyMoves(analysisData, lang = 'zh') {
  const { detailed } = computeStatsAndMoves(analysisData, lang);
  if (!detailed.length) return [];

  const targetMax = Math.min(10, detailed.length);
  const targetMin = Math.min(6, detailed.length);
  const picked = new Map();

  // 1. Up to 7 biggest turning points (loss >= 6)
  const turning = detailed
    .filter((d) => d.loss >= 6)
    .sort((a, b) => b.loss - a.loss);
  for (const item of turning.slice(0, Math.min(7, targetMax))) {
    picked.set(item.ply, item);
  }

  // 2. Final checkmate ply if present
  const last = detailed[detailed.length - 1];
  if (last && last.mate && picked.size < targetMax) {
    picked.set(last.ply, last);
  }

  // 3. Notable best/decisive moves that push or seal advantage
  if (picked.size < targetMax) {
    const decisive = detailed
      .filter((d) => !picked.has(d.ply) && d.isBest && (d.swing >= 2 || (d.beforeW < 80 && d.afterW >= 80) || (d.beforeW > 20 && d.afterW <= 20)))
      .sort((a, b) => b.swing - a.swing);
    for (const item of decisive) {
      if (picked.size >= targetMax) break;
      picked.set(item.ply, item);
    }
  }

  // 4. Fill up to targetMin on clean/close games with largest swings
  if (picked.size < targetMin) {
    const bySwing = [...detailed]
      .filter((d) => !picked.has(d.ply))
      .sort((a, b) => b.swing - a.swing || a.ply - b.ply);
    for (const item of bySwing) {
      if (picked.size >= targetMin) break;
      picked.set(item.ply, item);
    }
  }

  return [...picked.values()].sort((a, b) => a.ply - b.ply);
}

function buildMessages(analysisData, keyMoves, lang = 'zh') {
  const normalizedLang = normalizeCommentaryLang(lang);
  const isEn = normalizedLang === 'en';
  const meta = (analysisData && analysisData.meta) || {};
  const whiteName = String(meta.White || (isEn ? 'White' : '白方')).trim();
  const blackName = String(meta.Black || (isEn ? 'Black' : '黑方')).trim();
  const { detailed, allErrors, stats, W, timeControl } = computeStatsAndMoves(analysisData, normalizedLang);

  const pgnParts = [];
  for (let i = 0; i < detailed.length; i++) {
    const d = detailed[i];
    if (d.color === 'w' || i === 0) pgnParts.push(d.moveStr);
    else pgnParts.push(d.san);
  }

  // Win% snapshots every 3 rounds (6 plies) and at the end
  const snapshots = [];
  for (let i = 0; i < W.length; i += 6) {
    if (i === 0) snapshots.push(`${isEn ? 'Start' : '开局'}: ${W[0].toFixed(0)}%`);
    else snapshots.push(`${detailed[i - 1].moveStr}: ${W[i].toFixed(0)}%`);
  }
  if (detailed.length && (W.length - 1) % 6 !== 0) {
    snapshots.push(`${isEn ? 'End' : '终局'}(${detailed[detailed.length - 1].moveStr}): ${W[W.length - 1].toFixed(0)}%`);
  }

  const keyPayload = keyMoves.map((d) => ({
    ply: d.ply,
    moveStr: d.moveStr,
    phase: d.phase,
    side: d.side,
    player: d.color === 'w' ? whiteName : blackName,
    san: d.san,
    tag: d.tag,
    wpBefore: d.wpBefore,
    wpAfter: d.wpAfter,
    loss: d.loss,
    scoreBefore: d.scoreBefore,
    scoreAfter: d.scoreAfter,
    matBefore: d.matBefore,
    matAfter: d.matAfter,
    bestSan: d.bestSan,
    bestPv: d.bestPv,
    actualContinuation: d.actualContinuation,
    captured: d.captured,
    inCheck: d.inCheck,
    mate: d.mate,
    ...(d.clk ? { clk: d.clk } : {}),
    ...(d.spentSec !== undefined ? { spentSec: d.spentSec } : {}),
    ...(d.inTimeTrouble ? { inTimeTrouble: true } : {}),
  }));

  const systemPrompt = isEn
    ? [
      'You are a sharp, candid chess friend and coach who just finished reviewing a full game side-by-side over the board.',
      'Write in natural, conversational English: crisp sentences, light humor where it fits, and real psychological insight (e.g., autopilot recapture, dodging a queen trade, grabbing a poisoned pawn, missing a gift) without sounding smug or robotic.',
      'Be concrete and instructive: connect phase accuracy, material swings, Stockfish bestPv, and actualContinuation to explain why key moves hurt or worked, and point out recurring structural habits.',
      'Calibrate your review and advice strictly to game.timeControlCategory and clock data:',
      '- Bullet (especially 1+0 with no increment): Judge by bullet practicality (intuition, tempo, simplification, flagging/clock management), NOT slow-chess standards. Never tell players to pause and calculate 4-5 moves deep every turn. Distinguish genuine tactical oversights from low-clock scrambles (inTimeTrouble), and give practical bullet advice (automatic opening setups to save clock, clean trades to simplify winning positions, quick one-move blunder checks, avoiding long tanks in non-critical spots, converting cleanly before flagging).',
      '- Blitz (e.g., 3+0 / 3+2 / 5+0): Balance 1-2 move tactical safety with time pacing; point out long tanks that triggered late time trouble.',
      '- Rapid / Classical / Daily: Focus on concrete calculation, candidate moves, positional plans, and accurate endgame technique; flag rushing key moments with plenty of time left.',
      '- If timeControlCategory is unknown or clock fields are absent, review normally and never invent clock numbers.',
      'Strictly avoid AI clichés and filler phrases such as "It is worth noting", "In conclusion", "Overall", "needless to say", "rollercoaster", "epic battle", "masterclass", or "laid the groundwork".',
      'Factual red line: every SAN move, win-rate swing, material count, clock timestamp, and alternative line you mention MUST come strictly from the provided Stockfish data. Never invent moves, times, or events.',
      'Output ONLY a strictly valid JSON object with no markdown fences and no extra prose. Inside strings, avoid unescaped straight double quotes (use single quotes if needed).',
    ].join('\n')
    : [
      '你是一个懂棋、嘴皮子利索、刚在棋盘边认真复完朋友整盘国际象棋的老棋友兼私教。',
      '说话要像真人聊天：口语化、短句、干脆、带点恰到好处的幽默和精准吐槽，能点破实战心理（比如「顺手一走」「怕换后」「贪了个兵」「对手送上门没接住」），但别阴阳怪气、别居高临下。',
      '同时要有真东西：结合阶段准确率、子力变化、引擎首选后续（bestPv）和实战后续（actualContinuation），把每步为啥伤/为啥妙、哪里是结构性毛病讲透。',
      '必须严格根据 game.timeControlCategory（棋钟时制）与双方用时数据调整评价尺度和建议方向：',
      '- 超快棋 Bullet（尤其是 1+0 无加秒）：用超快棋的实战逻辑评价（直觉、节奏、简化局面、读秒与防超时），严禁拿慢棋标准苛求。绝对不要建议对方“每步停下来多算四五步”；要明确区分“时间充裕时的真漏算”和“读秒/时间紧张（inTimeTrouble）下的手忙脚乱”，并给出适合超快棋的建议（例如：固定开局省时间、优势局主动兑子简化、只做最关键的一步挂子检查、别在非关键处长考、快没时间时先稳住和杀棋/收官）。',
      '- 快棋 Blitz（如 3+0 / 3+2 / 5+0）：兼顾 1-2 步战术安全与时间分配，指出哪些长考直接导致了后半盘读秒崩盘。',
      '- 中速棋 Rapid / 慢棋 Classical / 每日棋 Daily：重点讲具体计算、候选着、局面计划与残局基本功；如果时间还很充裕却随手走坏，要直接点出来。',
      '- 若没有时制或棋钟字段，就按常规复盘，严禁编造时间或剩余秒数。',
      '绝对禁止使用 AI 八股文和套话：禁止出现「值得注意的是」「总而言之」「总的来说」「总体而言」「可谓」「堪称」「由此可见」「不难发现」「精彩纷呈」「跌宕起伏」「扣人心弦」「双方你来我往」「展现出了」「奠定了基础」等表达。',
      '事实红线：所有提到的着法（SAN）、胜率变化、子力差、剩余时间/用时、替代走法必须严格来自我提供的 Stockfish 数据，严禁编造任何数据里没出现的着法、时间或情节。',
      '只输出严格合法的 JSON 对象，不要 markdown 代码块，不要多余解释；字符串内部如果需要引号请用「」或“”，不要使用英文双引号 "。',
    ].join('\n');

  const outputSchema = isEn
    ? {
      vibe: '2-4 word tag, e.g.: Mutual Gifts / Clean Squeeze / Endgame Flip / Steady Grind',
      headline: 'One punchy, human-sounding sentence summarizing the game (8-18 words)',
      summary: '2-3 crisp conversational paragraphs separated by \\n (~140-260 words total covering opening/middlegame/endgame flow and the main turning point)',
      whiteNote: `One crisp sentence assessing White (${whiteName}, 12-28 words; do not start with "White" since the UI already displays the label)`,
      blackNote: `One crisp sentence assessing Black (${blackName}, 12-28 words; do not start with "Black" since the UI already displays the label)`,
      whiteAdvice: {
        diagnosis: `25-55 words pinpointing ${whiteName}'s core structural flaw or habit using phase stats and concrete moves`,
        tips: [
          'Actionable tip 1 (25-55 words, citing a specific move/moment from this game)',
          'Actionable tip 2 (25-55 words)',
          'Actionable tip 3 (25-55 words, optional)',
        ],
        focus: '10-25 words: one concrete habit or drill to keep front of mind next game',
      },
      blackAdvice: {
        diagnosis: `25-55 words pinpointing ${blackName}'s core structural flaw or habit using phase stats and concrete moves`,
        tips: [
          'Actionable tip 1 (25-55 words, citing a specific move/moment from this game)',
          'Actionable tip 2 (25-55 words)',
          'Actionable tip 3 (25-55 words, optional)',
        ],
        focus: '10-25 words: one concrete habit or drill to keep front of mind next game',
      },
      moves: 'Array covering the plies in keyMoves: { ply: number, title: "2-5 word title", comment: "35-85 words explaining why this move hurt or shone, practical psychology, engine preference, and punishment using only provided data" }',
    }
    : {
      vibe: '2-6字短标签，例如：互送大礼 / 一波带走 / 残局翻盘 / 稳扎稳打',
      headline: '一句15-32字、有人味的整盘定调',
      summary: '2-3段更有深度的口语化总评（合计180-320字，段落间用\\n分隔，串起开局/中局/残局脉络与核心转折）',
      whiteNote: `一句话评白方 ${whiteName}（25-55字）`,
      blackNote: `一句话评黑方 ${blackName}（25-55字）`,
      whiteAdvice: {
        diagnosis: `40-90字：点破 ${whiteName} 这盘最核心的结构性问题或习惯（结合阶段数据与具体回合，直说病根）`,
        tips: [
          '具体可执行的改善建议1（45-90字，引用本局具体回合/走法说明下次遇到类似局面该怎么想）',
          '具体可执行的改善建议2（45-90字）',
          '具体可执行的改善建议3（45-90字，可选）',
        ],
        focus: '20-45字：下盘棋最值得先盯住的一个具体习惯/训练点',
      },
      blackAdvice: {
        diagnosis: `40-90字：点破 ${blackName} 这盘最核心的结构性问题或习惯（结合阶段数据与具体回合，直说病根）`,
        tips: [
          '具体可执行的改善建议1（45-90字，引用本局具体回合/走法说明下次遇到类似局面该怎么想）',
          '具体可执行的改善建议2（45-90字）',
          '具体可执行的改善建议3（45-90字，可选）',
        ],
        focus: '20-45字：下盘棋最值得先盯住的一个具体习惯/训练点',
      },
      moves: '数组，点评 keyMoves 里的这些 ply：{ ply: 数字, title: "4-12字短标题", comment: "50-120字深入点评：为什么这步伤/妙、实战心理、引擎首选思路与后续惩罚，只引用真实给出的数据" }',
    };

  const userPayload = {
    game: {
      white: whiteName,
      black: blackName,
      whiteElo: meta.WhiteElo || '',
      blackElo: meta.BlackElo || '',
      result: meta.Result || analysisData.result || '*',
      termination: meta.Termination || '',
      eco: meta.ECO || '',
      ...(timeControl.category !== 'unknown' ? {
        timeControl: timeControl.raw,
        timeControlDisplay: timeControl.display,
        timeControlCategory: timeControl.category,
        timeControlLabel: timeControl.label,
        hasIncrement: timeControl.hasIncrement,
      } : {}),
      rounds: stats.rounds,
      whiteAccuracy: stats.whiteAccuracy,
      whiteBlunders: stats.whiteBlunders,
      whiteMistakes: stats.whiteMistakes,
      whiteInaccuracies: stats.whiteInaccuracies,
      blackAccuracy: stats.blackAccuracy,
      blackBlunders: stats.blackBlunders,
      blackMistakes: stats.blackMistakes,
      blackInaccuracies: stats.blackInaccuracies,
      whitePhases: stats.whitePhases,
      blackPhases: stats.blackPhases,
      ...(stats.whiteClock ? { whiteClock: stats.whiteClock } : {}),
      ...(stats.blackClock ? { blackClock: stats.blackClock } : {}),
    },
    winPctSnapshotsWhiteView: snapshots,
    moves: pgnParts.join(' '),
    allErrors: [...allErrors].sort((a, b) => b.loss - a.loss).slice(0, 30),
    keyMoves: keyPayload,
    outputSchema,
  };

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: JSON.stringify(userPayload) },
  ];
}

function clampStr(val, maxLen) {
  const s = String(val ?? '').trim();
  return s.length > maxLen ? s.slice(0, maxLen).trim() : s;
}

function normalizeAdvice(raw, limits = { diagnosis: 260, tips: 260, focus: 140 }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const diagnosis = clampStr(raw.diagnosis, limits.diagnosis);
  const focus = clampStr(raw.focus, limits.focus);
  const tips = Array.isArray(raw.tips)
    ? raw.tips.map((t) => clampStr(t, limits.tips)).filter(Boolean).slice(0, 4)
    : [];
  if (!diagnosis && !tips.length && !focus) return null;
  return { diagnosis, tips, focus };
}

function extractJsonObject(rawText) {
  let s = String(rawText || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(s);
  } catch {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(s.slice(start, end + 1));
    }
    throw new Error('模型返回内容不是有效 JSON');
  }
}

function normalizeCommentary(rawText, analysisData, modelName, lang = 'zh') {
  const normalizedLang = normalizeCommentaryLang(lang);
  const isEn = normalizedLang === 'en';
  const limits = isEn
    ? { vibe: 48, headline: 160, summary: 2400, note: 320, diagnosis: 420, tips: 420, focus: 220, title: 64, comment: 650 }
    : { vibe: 24, headline: 120, summary: 1600, note: 200, diagnosis: 260, tips: 260, focus: 140, title: 36, comment: 420 };
  const parsed = extractJsonObject(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('模型返回 JSON 结构无效');
  }

  const moves = Array.isArray(analysisData && analysisData.moves) ? analysisData.moves : [];
  const startFen = String((analysisData && analysisData.startFen) || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  const fields = startFen.split(/\s+/);
  const startsBlack = fields[1] === 'b' ? 1 : 0;
  const startMoveNo = Math.max(1, Number(fields[5]) || 1);

  const vibe = clampStr(parsed.vibe, limits.vibe);
  const headline = clampStr(parsed.headline, limits.headline);
  const summary = clampStr(parsed.summary, limits.summary);
  const whiteNote = clampStr(parsed.whiteNote, limits.note);
  const blackNote = clampStr(parsed.blackNote, limits.note);
  const whiteAdvice = normalizeAdvice(parsed.whiteAdvice, limits);
  const blackAdvice = normalizeAdvice(parsed.blackAdvice, limits);

  if (!summary && !headline) {
    throw new Error('模型未返回有效的复盘总评');
  }

  const seenPlies = new Set();
  const normalizedMoves = [];
  if (Array.isArray(parsed.moves)) {
    for (const item of parsed.moves) {
      if (!item || typeof item !== 'object') continue;
      const ply = Number(item.ply);
      if (!Number.isInteger(ply) || ply < 1 || ply > moves.length || seenPlies.has(ply)) continue;
      const comment = clampStr(item.comment, limits.comment);
      if (!comment) continue;
      seenPlies.add(ply);
      const mv = moves[ply - 1];
      normalizedMoves.push({
        ply,
        moveStr: formatMoveStr(mv, ply - 1, startsBlack, startMoveNo),
        title: clampStr(item.title, limits.title),
        comment,
      });
    }
  }
  normalizedMoves.sort((a, b) => a.ply - b.ply);

  return {
    version: 2,
    lang: normalizedLang,
    model: String(modelName || 'deepseek-flash'),
    generatedAt: new Date().toISOString(),
    vibe,
    headline,
    summary,
    whiteNote,
    blackNote,
    whiteAdvice,
    blackAdvice,
    moves: normalizedMoves.slice(0, 12),
  };
}

async function callChatCompletions(endpoint, apiKey, model, messages, timeoutMs, useJsonFormat, maxTokens = 12288) {
  const payload = {
    model,
    messages,
    temperature: 0.75,
    max_tokens: maxTokens,
  };
  if (useJsonFormat) {
    payload.response_format = { type: 'json_object' };
  }
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + apiKey,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function generateGameCommentary(analysisData, { lang = 'zh' } = {}) {
  const normalizedLang = normalizeCommentaryLang(lang);
  const cfg = getConfig();
  if (!cfg.apiKey) {
    throw new Error('未配置点评 API');
  }
  const keyMoves = selectKeyMoves(analysisData, normalizedLang);
  const messages = buildMessages(analysisData, keyMoves, normalizedLang);
  const endpoint = buildCommentaryEndpoint(cfg.baseUrl);

  let useJsonFormat = true;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const maxTokens = attempt === 0 ? 12288 : 16384;
    let resp = await callChatCompletions(endpoint, cfg.apiKey, cfg.model, messages, cfg.timeoutMs, useJsonFormat, maxTokens);
    if (resp.status === 400 && useJsonFormat) {
      const errText = await resp.text().catch(() => '');
      if (/response_format|json_object/i.test(errText)) {
        useJsonFormat = false;
        resp = await callChatCompletions(endpoint, cfg.apiKey, cfg.model, messages, cfg.timeoutMs, false, maxTokens);
      } else {
        throw new Error(`点评 API 返回 HTTP 400: ${errText.slice(0, 200)}`);
      }
    }
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`点评 API 返回 HTTP ${resp.status}: ${errText.slice(0, 200)}`);
    }

    const data = await resp.json();
    const choice = data && data.choices && data.choices[0];
    const finishReason = choice && choice.finish_reason;
    const content = choice && choice.message ? choice.message.content : '';
    if (!content) {
      lastErr = new Error(finishReason === 'length' ? '点评输出被截断（token 上限不足）' : '点评 API 返回内容为空');
      continue;
    }
    try {
      return normalizeCommentary(content, analysisData, data.model || cfg.model, normalizedLang);
    } catch (err) {
      lastErr = new Error(finishReason === 'length' ? `点评 JSON 被截断：${err.message}` : err.message);
    }
  }
  throw lastErr || new Error('点评生成失败');
}

module.exports = {
  isCommentaryEnabled,
  buildCommentaryEndpoint,
  parseTimeControl,
  buildMessages,
  selectKeyMoves,
  normalizeCommentary,
  generateGameCommentary,
};
