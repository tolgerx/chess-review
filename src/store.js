'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  CATEGORIES,
  VALID_CATEGORY_IDS,
  applyAliases,
  computeGameFingerprint,
  computeGameSummary,
  formatShanghaiMinute,
  isValidGameId,
} = require('./game-utils');

const REPO_ROOT = path.resolve(__dirname, '..');
const ALIASES_PATH = path.join(REPO_ROOT, 'aliases.json');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(REPO_ROOT, 'data'));
const GAMES_DIR = path.join(DATA_DIR, 'games');
const INDEX_PATH = path.join(DATA_DIR, 'index.json');
const TEMP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    unlinkFile(tmpPath);
    throw err;
  }
}

function initStore() {
  try {
    fs.statSync(INDEX_PATH);
    return;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  fs.mkdirSync(GAMES_DIR, { recursive: true });
  if (fs.readdirSync(GAMES_DIR).length) {
    throw new Error('已有对局文件，但缺少对局索引');
  }
  writeFileAtomic(INDEX_PATH, '[]\n');
}

function readIndex(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed) || parsed.some((g) => !g || !isValidGameId(g.id))) {
    throw new Error('对局索引格式无效');
  }
  return parsed;
}

function loadIndex() {
  return readIndex(INDEX_PATH);
}

function isExpired(game, now = Date.now()) {
  return !game.archived && game.expiresAt && Date.parse(game.expiresAt) <= now;
}

function saveIndex(items) {
  writeFileAtomic(INDEX_PATH, JSON.stringify(items, null, 2));
}

function loadAliases() {
  try {
    const parsed = JSON.parse(fs.readFileSync(ALIASES_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    return {};
  }
}

function normalizeEntry(entry, aliases) {
  if (!entry || typeof entry !== 'object') return entry;
  const out = { ...entry };
  const mapped = applyAliases({ White: out.white, Black: out.black, Termination: out.termination }, aliases);
  out.white = mapped.White || out.white;
  out.black = mapped.Black || out.black;
  if (mapped.Termination) out.termination = mapped.Termination;
  if (!out.dateTime && out.playedAt) {
    const ts = formatShanghaiMinute(new Date(out.playedAt));
    if (ts) {
      out.date = out.date || ts.date;
      out.dateTime = ts.dateTime;
    }
  } else if (!out.dateTime && out.date) {
    out.dateTime = out.date;
  }
  return out;
}

function sortGames(items) {
  return [...items].sort((a, b) => {
    const ka = a.playedAt || a.dateTime || a.createdAt || a.date || '';
    const kb = b.playedAt || b.dateTime || b.createdAt || b.date || '';
    if (kb !== ka) return kb.localeCompare(ka);
    return String(b.id).localeCompare(String(a.id));
  });
}

function listArchivedGames() {
  const aliases = loadAliases();
  const archived = sortGames(loadIndex().filter((g) => g.archived === true).map((g) => normalizeEntry(g, aliases)));
  const counts = { all: archived.length };
  for (const c of CATEGORIES) counts[c.id] = 0;
  for (const g of archived) {
    counts[g.category] = (counts[g.category] || 0) + 1;
  }
  return {
    categories: CATEGORIES,
    counts,
    games: archived,
  };
}

function getGameMeta(id) {
  if (!isValidGameId(id)) return null;
  const items = loadIndex();
  const game = items.find((g) => g.id === id);
  return game && !isExpired(game) ? normalizeEntry(game, loadAliases()) : null;
}

function getGame(id) {
  if (!isValidGameId(id)) return null;
  const aliases = loadAliases();
  const items = loadIndex();
  const rawMeta = items.find((g) => g.id === id);
  if (!rawMeta || isExpired(rawMeta)) return null;
  const meta = normalizeEntry(rawMeta, aliases);
  const gamePath = path.join(GAMES_DIR, `${id}.json`);
  if (!fs.existsSync(gamePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(gamePath, 'utf8'));
    if (data && data.meta) data.meta = applyAliases(data.meta, aliases);
    return { meta, data };
  } catch (err) {
    console.error(`[store] Failed to read game ${id}:`, err.message);
    return null;
  }
}

function generateId(prefix) {
  return `${prefix}${crypto.randomBytes(5).toString('hex')}`;
}

function resolveCategory(inputCategory, autoCategory) {
  if (inputCategory && inputCategory !== 'auto' && VALID_CATEGORY_IDS.has(inputCategory)) {
    return inputCategory;
  }
  return VALID_CATEGORY_IDS.has(autoCategory) ? autoCategory : 'other';
}

function ensureEntryFingerprint(entry, aliases) {
  if (entry && typeof entry.fingerprint === 'string' && entry.fingerprint) {
    return entry.fingerprint;
  }
  if (!entry || !isValidGameId(entry.id)) return null;
  const gamePath = path.join(GAMES_DIR, `${entry.id}.json`);
  if (!fs.existsSync(gamePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(gamePath, 'utf8'));
    const meta = data && data.meta ? applyAliases(data.meta, aliases) : {};
    return computeGameFingerprint({
      white: meta.White || entry.white,
      black: meta.Black || entry.black,
      startFen: data && data.startFen,
      moves: data && data.moves,
    });
  } catch (err) {
    return null;
  }
}

function findArchivedByFingerprint(fingerprint) {
  if (!fingerprint) return null;
  const aliases = loadAliases();
  const items = loadIndex();
  let best = null;
  for (const raw of items) {
    if (raw.archived !== true) continue;
    const fp = ensureEntryFingerprint(raw, aliases);
    if (fp !== fingerprint) continue;
    const candidate = { ...normalizeEntry(raw, aliases), fingerprint: fp };
    if (!best || (candidate.depth || 0) > (best.depth || 0)) {
      best = candidate;
    }
  }
  return best;
}

function saveGame(data, options = {}) {
  const items = loadIndex();
  const aliases = loadAliases();
  const normalizedData = data && data.meta ? { ...data, meta: applyAliases(data.meta, aliases) } : data;
  const now = new Date();
  const summary = computeGameSummary(normalizedData, now);
  const fallbackTs = formatShanghaiMinute(now);

  if (options.replaceId && isValidGameId(options.replaceId)) {
    const idx = items.findIndex((g) => g.id === options.replaceId);
    if (idx !== -1) {
      const existing = items[idx];
      const upgradedEntry = {
        ...existing,
        archived: true,
        expiresAt: null,
        fingerprint: summary.fingerprint,
        date: existing.date || summary.date || fallbackTs.date,
        dateTime: (existing.dateTime && existing.dateTime.includes(' ')) ? existing.dateTime : (summary.dateTime || existing.date || fallbackTs.dateTime),
        playedAt: existing.playedAt || summary.playedAt || now.toISOString(),
        white: summary.white,
        black: summary.black,
        whiteElo: summary.whiteElo || existing.whiteElo,
        blackElo: summary.blackElo || existing.blackElo,
        result: summary.result,
        resultDisplay: summary.resultDisplay,
        plies: summary.plies,
        movesCount: summary.movesCount,
        whiteAccuracy: summary.whiteAccuracy,
        blackAccuracy: summary.blackAccuracy,
        whiteBlunders: summary.whiteBlunders,
        blackBlunders: summary.blackBlunders,
        eco: summary.eco || existing.eco,
        termination: summary.termination || existing.termination,
        site: summary.site || existing.site,
        event: summary.event || existing.event,
        link: summary.link || existing.link,
        depth: summary.depth,
      };
      const gamePath = path.join(GAMES_DIR, `${existing.id}.json`);
      const prevData = fs.existsSync(gamePath) ? fs.readFileSync(gamePath, 'utf8') : null;
      writeFileAtomic(gamePath, JSON.stringify(normalizedData));
      items[idx] = upgradedEntry;
      try {
        saveIndex(items);
      } catch (err) {
        if (prevData !== null) writeFileAtomic(gamePath, prevData);
        throw err;
      }
      return { ...upgradedEntry, upgraded: true };
    }
  }

  const archived = Boolean(options.archived);
  const category = resolveCategory(options.category, summary.autoCategory);
  const id = generateId(archived ? 'u-' : 't-');
  const expiresAt = archived ? null : new Date(now.getTime() + TEMP_RETENTION_MS).toISOString();

  const entry = {
    id,
    archived,
    category,
    source: options.source || 'upload',
    createdAt: now.toISOString(),
    expiresAt,
    fingerprint: summary.fingerprint,
    date: summary.date || fallbackTs.date,
    dateTime: summary.dateTime || fallbackTs.dateTime,
    playedAt: summary.playedAt || now.toISOString(),
    white: summary.white,
    black: summary.black,
    whiteElo: summary.whiteElo,
    blackElo: summary.blackElo,
    result: summary.result,
    resultDisplay: summary.resultDisplay,
    plies: summary.plies,
    movesCount: summary.movesCount,
    whiteAccuracy: summary.whiteAccuracy,
    blackAccuracy: summary.blackAccuracy,
    whiteBlunders: summary.whiteBlunders,
    blackBlunders: summary.blackBlunders,
    eco: summary.eco,
    termination: summary.termination,
    site: summary.site,
    event: summary.event,
    link: summary.link,
    depth: summary.depth,
  };

  const gamePath = path.join(GAMES_DIR, `${id}.json`);
  writeFileAtomic(gamePath, JSON.stringify(normalizedData));
  items.unshift(entry);
  try {
    saveIndex(items);
  } catch (err) {
    unlinkFile(gamePath);
    throw err;
  }
  return entry;
}

function promoteTempGame(id, requestedCategory) {
  if (!isValidGameId(id)) return null;
  const aliases = loadAliases();
  const items = loadIndex();
  const idx = items.findIndex((g) => g.id === id);
  if (idx === -1) return null;
  const current = items[idx];
  if (isExpired(current)) return null;

  const fp = ensureEntryFingerprint(current, aliases);
  if (fp) {
    let existing = null;
    for (const raw of items) {
      if (raw.id === id || raw.archived !== true) continue;
      const otherFp = ensureEntryFingerprint(raw, aliases);
      if (otherFp === fp && (!existing || (raw.depth || 0) > (existing.depth || 0))) {
        existing = { ...normalizeEntry(raw, aliases), fingerprint: otherFp };
      }
    }
    if (existing) {
      if ((existing.depth || 0) >= (current.depth || 0)) {
        deleteGame(id);
        return { game: existing, duplicate: true, upgraded: false };
      }
      const tempDataPath = path.join(GAMES_DIR, `${id}.json`);
      if (fs.existsSync(tempDataPath)) {
        const tempData = JSON.parse(fs.readFileSync(tempDataPath, 'utf8'));
        const upgraded = saveGame(tempData, { archived: true, replaceId: existing.id });
        deleteGame(id);
        return { game: upgraded, duplicate: true, upgraded: true };
      }
    }
  }

  const category = resolveCategory(requestedCategory, current.category);
  const updated = { ...current, archived: true, category, expiresAt: null, ...(fp ? { fingerprint: fp } : {}) };
  items[idx] = updated;
  saveIndex(items);
  return { game: normalizeEntry(updated, aliases), duplicate: false, upgraded: false };
}

function updateGameCategory(id, requestedCategory) {
  if (!isValidGameId(id)) return null;
  if (!VALID_CATEGORY_IDS.has(requestedCategory)) return null;
  const items = loadIndex();
  const idx = items.findIndex((g) => g.id === id);
  if (idx === -1 || isExpired(items[idx])) return null;
  const updated = { ...items[idx], category: requestedCategory };
  items[idx] = updated;
  saveIndex(items);
  return updated;
}

function saveGameCommentary(id, commentary) {
  if (!isValidGameId(id)) return null;
  const items = loadIndex();
  const meta = items.find((g) => g.id === id);
  if (!meta || isExpired(meta)) return null;
  const gamePath = path.join(GAMES_DIR, `${id}.json`);
  if (!fs.existsSync(gamePath)) return null;
  const data = JSON.parse(fs.readFileSync(gamePath, 'utf8'));
  data.commentary = commentary;
  writeFileAtomic(gamePath, JSON.stringify(data));
  return commentary;
}

function deleteGame(id) {
  if (!isValidGameId(id)) return false;
  const items = loadIndex();
  const idx = items.findIndex((g) => g.id === id);
  if (idx === -1) return false;
  items.splice(idx, 1);
  saveIndex(items);
  unlinkFile(path.join(GAMES_DIR, `${id}.json`));
  return true;
}

function unlinkFile(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[store] Failed to unlink ${filePath}:`, err.message);
  }
}

function cleanupExpiredTempGames() {
  const now = Date.now();
  const items = loadIndex();
  const kept = [];
  const expired = [];

  for (const g of items) {
    if (isExpired(g, now)) expired.push(g);
    else kept.push(g);
  }

  if (expired.length) {
    saveIndex(kept);
    for (const g of expired) unlinkFile(path.join(GAMES_DIR, `${g.id}.json`));
    console.log(`[store] Cleaned up ${expired.length} expired temp game(s)`);
  }
  return expired.length;
}

function countArchivedGames() {
  return loadIndex().filter((g) => g.archived === true).length;
}

module.exports = {
  DATA_DIR,
  initStore,
  listArchivedGames,
  countArchivedGames,
  findArchivedByFingerprint,
  getGameMeta,
  getGame,
  saveGame,
  saveGameCommentary,
  promoteTempGame,
  updateGameCategory,
  deleteGame,
  cleanupExpiredTempGames,
};
