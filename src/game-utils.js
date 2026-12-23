'use strict';

const crypto = require('crypto');

const CATEGORIES = [
  { id: 'match', label: '实战对局', desc: '常规对战棋谱', labelEn: 'Matches', descEn: 'Standard competitive games' },
  { id: 'study', label: '重点研究', desc: '需要深入复盘的对局', labelEn: 'Studies', descEn: 'Games marked for deeper study' },
  { id: 'bot', label: '人机练习', desc: '与引擎或人机的练习局', labelEn: 'Bot Practice', descEn: 'Practice games against engines or bots' },
  { id: 'other', label: '其他对局', desc: '其他未分类对局', labelEn: 'Other', descEn: 'Other uncategorized games' },
];

const VALID_CATEGORY_IDS = new Set(CATEGORIES.map((c) => c.id));

const shanghaiFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatShanghaiMinute(dateObj) {
  if (!(dateObj instanceof Date) || Number.isNaN(dateObj.getTime())) return null;
  const parts = {};
  for (const p of shanghaiFmt.formatToParts(dateObj)) {
    parts[p.type] = p.value;
  }
  const hour = parts.hour === '24' ? '00' : parts.hour;
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    date,
    dateTime: `${date} ${hour}:${parts.minute}`,
    playedAt: dateObj.toISOString(),
  };
}

function parsePgnDateTime(dateRaw, timeRaw, defaultOffset) {
  const date = normalizeDate(dateRaw);
  const t = String(timeRaw || '').trim();
  if (!date || !t) return null;
  const m = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(?:GMT|UTC)?([+-]\d{2}):?(\d{2})|\s*(Z|UTC|GMT))?$/i);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3] || 0);
  if (hh > 23 || mm > 59 || ss > 59) return null;
  let offset = defaultOffset || '+00:00';
  if (m[4] && m[5]) {
    offset = `${m[4]}:${m[5]}`;
  } else if (m[6]) {
    offset = 'Z';
  }
  const iso = `${date}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}${offset === 'Z' ? 'Z' : offset}`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function extractGameTimestamp(meta, fallbackDate) {
  const m = meta || {};
  const headerDate = normalizeDate(m.Date || m.EndDate || m.UTCDate);
  const fallbackObj = fallbackDate instanceof Date && !Number.isNaN(fallbackDate.getTime())
    ? fallbackDate
    : (fallbackDate ? new Date(fallbackDate) : null);
  const validFallback = fallbackObj && !Number.isNaN(fallbackObj.getTime()) ? fallbackObj : null;

  let parsed = null;
  if (m.UTCDate && m.UTCTime) {
    parsed = parsePgnDateTime(m.UTCDate, m.UTCTime, 'Z');
  }
  if (!parsed && m.EndTime) {
    const tz = /^utc$/i.test(String(m.Timezone || '').trim()) ? 'Z' : '+00:00';
    parsed = parsePgnDateTime(m.EndDate || m.Date || m.UTCDate, m.EndTime, tz);
  }
  if (!parsed && m.StartTime) {
    const tz = /^utc$/i.test(String(m.Timezone || '').trim()) ? 'Z' : '+00:00';
    parsed = parsePgnDateTime(m.Date || m.UTCDate || m.EndDate, m.StartTime, tz);
  }
  if (!parsed && m.UTCTime) {
    parsed = parsePgnDateTime(m.UTCDate || m.Date || m.EndDate, m.UTCTime, 'Z');
  }

  if (parsed) {
    return formatShanghaiMinute(parsed);
  }

  if (validFallback) {
    const fb = formatShanghaiMinute(validFallback);
    if (!headerDate || fb.date === headerDate) {
      return fb;
    }
  }

  if (headerDate) {
    return { date: headerDate, dateTime: headerDate, playedAt: null };
  }
  return { date: '', dateTime: '', playedAt: null };
}

function normalizeDate(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/);
  if (!m) return '';
  return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
}

function normalizeResult(raw) {
  const s = String(raw || '').trim();
  if (s === '1/2-1/2' || s === '0.5-0.5') return '1/2-1/2';
  if (s === '1-0' || s === '0-1') return s;
  return s || '*';
}

function displayResult(raw) {
  return normalizeResult(raw) === '1/2-1/2' ? '½-½' : normalizeResult(raw);
}

function applyAliases(meta, aliases) {
  if (!meta || !aliases || typeof aliases !== 'object') return meta;
  const map = aliases;
  const lowerAliases = {};
  for (const [k, v] of Object.entries(map)) {
    if (typeof v === 'string') lowerAliases[k.toLowerCase()] = v;
  }
  const replaceName = (name) => {
    const trimmed = String(name || '').trim();
    return lowerAliases[trimmed.toLowerCase()] || name;
  };
  const replaceInText = (text) => {
    let out = String(text);
    for (const [k, v] of Object.entries(map)) {
      if (typeof v === 'string' && k) out = out.split(k).join(v);
    }
    return out;
  };
  const out = { ...meta };
  for (const key of ['White', 'Black']) {
    if (out[key]) out[key] = replaceName(out[key]);
  }
  if (out.Termination) out.Termination = replaceInText(out.Termination);
  return out;
}

function classifyGame(meta) {
  const m = meta || {};
  const hay = [m.Event, m.White, m.Black, m.Link].filter(Boolean).join(' ').toLowerCase();
  if (/\b(bot|computer|stockfish|ai)\b|\/computer\/|人机/.test(hay)) return 'bot';
  return 'match';
}

function winPct(pos) {
  if (!pos) return 50;
  if (pos.scoreType === 'mate' || Math.abs(pos.cpWhite) >= 90000) {
    return pos.cpWhite > 0 ? 100 : 0;
  }
  const cp = Number(pos.cpWhite) || 0;
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

function canonicalPlayerName(name) {
  return String(name || '').trim().toLowerCase();
}

function computeGameFingerprint({ white, black, startFen, moves, uciMoves } = {}) {
  const w = canonicalPlayerName(white);
  const b = canonicalPlayerName(black);
  const fen = String(startFen || '').trim();
  const uciSeq = Array.isArray(uciMoves)
    ? uciMoves.map((u) => String(u || '').trim().toLowerCase()).join(' ')
    : (Array.isArray(moves)
      ? moves.map((m) => String((m && m.uci) || '').trim().toLowerCase()).join(' ')
      : '');
  return crypto.createHash('sha256')
    .update([w, b, fen, uciSeq].join('\n'), 'utf8')
    .digest('hex')
    .slice(0, 32);
}

function computeGameSummary(data, fallbackDate) {
  const meta = (data && data.meta) || {};
  const moves = Array.isArray(data && data.moves) ? data.moves : [];
  const positions = Array.isArray(data && data.positions) ? data.positions : [];

  const W = positions.map(winPct);
  let wAccSum = 0;
  let wCount = 0;
  let bAccSum = 0;
  let bCount = 0;
  let wBlunders = 0;
  let bBlunders = 0;

  for (let i = 0; i < moves.length; i++) {
    const mv = moves[i];
    const before = W[i];
    const after = W[i + 1];
    if (before === undefined || after === undefined) continue;
    const loss = mv.color === 'w' ? (before - after) : (after - before);
    const clampedLoss = Math.max(0, loss);
    const acc = clampedLoss <= 0 ? 100 : Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * clampedLoss) - 3.1669));
    if (mv.color === 'w') {
      wAccSum += acc;
      wCount++;
      if (clampedLoss >= 20) wBlunders++;
    } else {
      bAccSum += acc;
      bCount++;
      if (clampedLoss >= 20) bBlunders++;
    }
  }

  const plies = moves.length;
  const movesCount = Math.ceil(plies / 2);
  const white = String(meta.White || '白方').trim();
  const black = String(meta.Black || '黑方').trim();
  const result = normalizeResult(meta.Result || data.result);
  const ts = extractGameTimestamp(meta, fallbackDate);
  const autoCategory = classifyGame({ ...meta, White: white, Black: black });
  const fingerprint = computeGameFingerprint({
    white,
    black,
    startFen: data && data.startFen,
    moves,
  });

  return {
    fingerprint,
    date: ts.date,
    dateTime: ts.dateTime,
    playedAt: ts.playedAt,
    white,
    black,
    whiteElo: meta.WhiteElo ? String(meta.WhiteElo).trim() : '',
    blackElo: meta.BlackElo ? String(meta.BlackElo).trim() : '',
    result,
    resultDisplay: displayResult(result),
    plies,
    movesCount,
    whiteAccuracy: wCount ? Math.round((wAccSum / wCount) * 10) / 10 : null,
    blackAccuracy: bCount ? Math.round((bAccSum / bCount) * 10) / 10 : null,
    whiteBlunders: wBlunders,
    blackBlunders: bBlunders,
    eco: meta.ECO ? String(meta.ECO).trim() : '',
    timeControl: meta.TimeControl ? String(meta.TimeControl).trim() : '',
    termination: meta.Termination ? String(meta.Termination).trim() : '',
    site: meta.Site ? String(meta.Site).trim() : '',
    event: meta.Event ? String(meta.Event).trim() : '',
    link: meta.Link ? String(meta.Link).trim() : '',
    depth: data && data.engine && data.engine.depth ? Number(data.engine.depth) : 18,
    autoCategory,
  };
}

function sanitizeFilename(s) {
  return String(s || 'game')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function escapeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function isValidGameId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{2,40}$/.test(id);
}

module.exports = {
  CATEGORIES,
  VALID_CATEGORY_IDS,
  formatShanghaiMinute,
  extractGameTimestamp,
  normalizeDate,
  normalizeResult,
  displayResult,
  applyAliases,
  classifyGame,
  computeGameFingerprint,
  computeGameSummary,
  sanitizeFilename,
  escapeJsonForScript,
  isValidGameId,
};
