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
function materialFromFen(fen) {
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
  return {
    white: wm,
    black: bm,
    diff,
    label: diff === 0 ? '子力均等' : (diff > 0 ? `白多${diff}分` : `黑多${-diff}分`),
    counts: `白(${fmt(w)}) vs 黑(${fmt(b)})`,
  };
}

function moveNumberForPly(plyIndex, startsBlack, startMoveNo) {
  return startMoveNo + Math.floor((plyIndex + startsBlack) / 2);
}

function formatMoveStr(mv, plyIndex, startsBlack, startMoveNo) {
  const no = mv.moveNo || moveNumberForPly(plyIndex, startsBlack, startMoveNo);
  return mv.color === 'w' ? `${no}. ${mv.san}` : `${no}... ${mv.san}`;
}

function classifyLoss(loss, isBest) {
  if (loss >= 20) return { cls: 'blunder', label: '漏着' };
  if (loss >= 10) return { cls: 'mistake', label: '失误' };
  if (loss >= 5) return { cls: 'inaccuracy', label: '不精确' };
  if (isBest) return { cls: 'best', label: '最佳' };
  return { cls: 'ok', label: '稳健' };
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
  opening: '开局',
  middlegame: '中局',
  endgame: '残局',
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

function computeStatsAndMoves(analysisData) {
  const moves = Array.isArray(analysisData && analysisData.moves) ? analysisData.moves : [];
  const positions = Array.isArray(analysisData && analysisData.positions) ? analysisData.positions : [];
  const startFen = String((analysisData && analysisData.startFen) || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  const fields = startFen.split(/\s+/);
  const startsBlack = fields[1] === 'b' ? 1 : 0;
  const startMoveNo = Math.max(1, Number(fields[5]) || 1);
  const W = positions.map(winPct);
  const boundaries = getPhaseBoundaries(moves.length);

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
    const { cls, label } = classifyLoss(loss, isBest);
    const acc = loss <= 0 ? 100 : Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669));
    const phaseKey = phaseForPly(i, boundaries);
    const pb = phaseBuckets[mv.color === 'w' ? 'w' : 'b'][phaseKey];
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
    const matBefore = materialFromFen(pBefore.fen);
    const matAfter = materialFromFen(pAfter.fen);
    const actualCont = [];
    for (let j = i; j < Math.min(moves.length, i + 3); j++) {
      actualCont.push(formatMoveStr(moves[j], j, startsBlack, startMoveNo));
    }

    const item = {
      ply: i,
      moveStr,
      phase: PHASE_LABEL[phaseKey],
      phaseKey,
      side: mv.color === 'w' ? '白方' : '黑方',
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
    };
    detailed.push(item);

    if (loss >= 5) {
      allErrors.push({
        ply: i,
        moveStr,
        phase: PHASE_LABEL[phaseKey],
        side: item.side,
        loss: item.loss,
        tag: label,
        bestSan: item.bestSan,
      });
    }
  }

  return {
    W,
    startsBlack,
    startMoveNo,
    detailed,
    allErrors,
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
      rounds: moves.length ? Math.ceil((moves.length + startsBlack) / 2) : 0,
    },
  };
}

function selectKeyMoves(analysisData) {
  const { detailed } = computeStatsAndMoves(analysisData);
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

function buildMessages(analysisData, keyMoves) {
  const meta = (analysisData && analysisData.meta) || {};
  const whiteName = String(meta.White || '白方').trim();
  const blackName = String(meta.Black || '黑方').trim();
  const { detailed, allErrors, stats, W } = computeStatsAndMoves(analysisData);

  const pgnParts = [];
  for (let i = 0; i < detailed.length; i++) {
    const d = detailed[i];
    if (d.color === 'w' || i === 0) pgnParts.push(d.moveStr);
    else pgnParts.push(d.san);
  }

  // Win% snapshots every 3 rounds (6 plies) and at the end
  const snapshots = [];
  for (let i = 0; i < W.length; i += 6) {
    if (i === 0) snapshots.push(`开局: ${W[0].toFixed(0)}%`);
    else snapshots.push(`${detailed[i - 1].moveStr}: ${W[i].toFixed(0)}%`);
  }
  if (detailed.length && (W.length - 1) % 6 !== 0) {
    snapshots.push(`终局(${detailed[detailed.length - 1].moveStr}): ${W[W.length - 1].toFixed(0)}%`);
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
  }));

  const systemPrompt = [
    '你是一个懂棋、嘴皮子利索、刚在棋盘边认真复完朋友整盘国际象棋的老棋友兼私教。',
    '说话要像真人聊天：口语化、短句、干脆、带点恰到好处的幽默和精准吐槽，能点破实战心理（比如「顺手一走」「怕换后」「贪了个兵」「对手送上门没接住」），但别阴阳怪气、别居高临下。',
    '同时要有真东西：结合阶段准确率、子力变化、引擎首选后续（bestPv）和实战后续（actualContinuation），把每步为啥伤/为啥妙、哪里是结构性毛病讲透。',
    '绝对禁止使用 AI 八股文和套话：禁止出现「值得注意的是」「总而言之」「总的来说」「总体而言」「可谓」「堪称」「由此可见」「不难发现」「精彩纷呈」「跌宕起伏」「扣人心弦」「双方你来我往」「展现出了」「奠定了基础」等表达。',
    '事实红线：所有提到的着法（SAN）、胜率变化、子力差、替代走法必须严格来自我提供的 Stockfish 数据，严禁编造任何数据里没出现的着法或情节。',
    '只输出严格合法的 JSON 对象，不要 markdown 代码块，不要多余解释；字符串内部如果需要引号请用「」或“”，不要使用英文双引号 "。',
  ].join('\n');

  const userPayload = {
    game: {
      white: whiteName,
      black: blackName,
      whiteElo: meta.WhiteElo || '',
      blackElo: meta.BlackElo || '',
      result: meta.Result || analysisData.result || '*',
      termination: meta.Termination || '',
      eco: meta.ECO || '',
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
    },
    winPctSnapshotsWhiteView: snapshots,
    moves: pgnParts.join(' '),
    allErrors: [...allErrors].sort((a, b) => b.loss - a.loss).slice(0, 30),
    keyMoves: keyPayload,
    outputSchema: {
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
    },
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

function normalizeAdvice(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const diagnosis = clampStr(raw.diagnosis, 260);
  const focus = clampStr(raw.focus, 140);
  const tips = Array.isArray(raw.tips)
    ? raw.tips.map((t) => clampStr(t, 260)).filter(Boolean).slice(0, 4)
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

function normalizeCommentary(rawText, analysisData, modelName) {
  const parsed = extractJsonObject(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('模型返回 JSON 结构无效');
  }

  const moves = Array.isArray(analysisData && analysisData.moves) ? analysisData.moves : [];
  const startFen = String((analysisData && analysisData.startFen) || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  const fields = startFen.split(/\s+/);
  const startsBlack = fields[1] === 'b' ? 1 : 0;
  const startMoveNo = Math.max(1, Number(fields[5]) || 1);

  const vibe = clampStr(parsed.vibe, 24);
  const headline = clampStr(parsed.headline, 120);
  const summary = clampStr(parsed.summary, 1600);
  const whiteNote = clampStr(parsed.whiteNote, 200);
  const blackNote = clampStr(parsed.blackNote, 200);
  const whiteAdvice = normalizeAdvice(parsed.whiteAdvice);
  const blackAdvice = normalizeAdvice(parsed.blackAdvice);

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
      const comment = clampStr(item.comment, 420);
      if (!comment) continue;
      seenPlies.add(ply);
      const mv = moves[ply - 1];
      normalizedMoves.push({
        ply,
        moveStr: formatMoveStr(mv, ply - 1, startsBlack, startMoveNo),
        title: clampStr(item.title, 36),
        comment,
      });
    }
  }
  normalizedMoves.sort((a, b) => a.ply - b.ply);

  return {
    version: 2,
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

async function generateGameCommentary(analysisData) {
  const cfg = getConfig();
  if (!cfg.apiKey) {
    throw new Error('未配置点评 API');
  }
  const keyMoves = selectKeyMoves(analysisData);
  const messages = buildMessages(analysisData, keyMoves);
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
      return normalizeCommentary(content, analysisData, data.model || cfg.model);
    } catch (err) {
      lastErr = new Error(finishReason === 'length' ? `点评 JSON 被截断：${err.message}` : err.message);
    }
  }
  throw lastErr || new Error('点评生成失败');
}

module.exports = {
  isCommentaryEnabled,
  buildCommentaryEndpoint,
  selectKeyMoves,
  normalizeCommentary,
  generateGameCommentary,
};
