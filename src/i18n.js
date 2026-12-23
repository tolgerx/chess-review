'use strict';

const DEFAULT_LANG = 'zh';
const SUPPORTED_LANGS = new Set(['zh', 'en']);

function normalizeLang(val) {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'en' || s.startsWith('en-')) return 'en';
  if (s === 'zh' || s.startsWith('zh-')) return 'zh';
  return '';
}

function parseCookieLang(cookieHeader) {
  const raw = String(cookieHeader || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k !== 'chess_lang') continue;
    try {
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      const norm = normalizeLang(v);
      if (norm) return norm;
    } catch {}
  }
  return '';
}

function parseAcceptLanguage(header) {
  const raw = String(header || '').trim();
  if (!raw) return '';
  const items = [];
  let idx = 0;
  for (const part of raw.split(',')) {
    const segs = part.split(';').map((s) => s.trim()).filter(Boolean);
    if (!segs.length) continue;
    const tag = segs[0].toLowerCase();
    if (!tag || tag === '*') continue;
    let q = 1;
    for (let i = 1; i < segs.length; i++) {
      const m = segs[i].match(/^q=([0-9.]+)$/i);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q <= 0) continue;
    items.push({ tag, q, idx: idx++ });
  }
  if (!items.length) return '';
  items.sort((a, b) => (b.q - a.q) || (a.idx - b.idx));
  for (const item of items) {
    if (item.tag === 'zh' || item.tag.startsWith('zh-')) return 'zh';
    if (item.tag === 'en' || item.tag.startsWith('en-')) return 'en';
  }
  return 'en';
}

function resolveLang(req, explicitLang) {
  const explicit = normalizeLang(explicitLang);
  if (explicit) return explicit;
  const header = req && req.headers ? normalizeLang(req.headers['x-lang']) : '';
  if (header) return header;
  const cookie = req && req.headers ? parseCookieLang(req.headers.cookie) : '';
  if (cookie) return cookie;
  const accept = req && req.headers ? parseAcceptLanguage(req.headers['accept-language']) : '';
  if (accept) return accept;
  return DEFAULT_LANG;
}

const MESSAGES = {
  zh: {
    // API & Server errors
    storage_unavailable: '对局存储不可用',
    body_too_large: '请求体过大（上限 512 KB）',
    body_must_be_json: '请求体必须为 JSON 对象',
    invalid_auth_scope: '无效的口令验证范围',
    auth_rate_limited: '口令错误次数过多，请 10 分钟后再试',
    passcode_required: '请输入口令',
    passcode_invalid: '口令不正确',
    analyze_rate_limited: '提交过于频繁，请稍后再试',
    pgn_required: '请粘贴 PGN 棋谱或上传 .pgn 文件',
    pgn_too_large: 'PGN 内容过大（上限 256 KB）',
    pgn_parse_failed: 'PGN 解析失败',
    duplicate_reused: '档案中已存在相同对局（深度 d{depth}），直接为你打开',
    queue_full: '当前排队任务已满，请稍后再试',
    job_missing: '任务不存在或已过期',
    job_listeners_full: '任务进度连接已满',
    invalid_game_id: '无效的对局 ID',
    invalid_category: '无效的目录分类',
    game_not_found: '未找到该对局',
    game_not_found_review: '未找到该复盘对局，可能已过期或已被删除。',
    game_missing_expired: '对局不存在或已过期',
    commentary_unconfigured: '服务器尚未配置点评 API',
    commentary_rate_limited: '点评生成过于频繁，请稍后再试',
    commentary_failed: '点评生成失败，请稍后重试',
    api_not_found: 'API 接口不存在',
    page_not_found: '页面不存在。',
    internal_error: '服务器内部错误',
    server_draining: '服务器正在更新重启，请几秒后重试',

    // Analyzer errors
    pgn_empty: 'PGN 内容不能为空',
    pgn_invalid_token: 'PGN 注释、标签或着法格式无效',
    pgn_unmatched_parens: 'PGN 变着括号不匹配',
    pgn_no_moves: '未在 PGN 中解析到有效着法，请检查格式',
    pgn_too_long: '着法过长（{count} 半回合），单局最多支持 {max} 半回合',
    pgn_invalid_fen: 'PGN 中的起始 FEN 无效：{fen}',
    pgn_invalid_move: '无法解析着法 "{san}"（第 {ply} 半回合），请确认 PGN 完整且合法',
    pgn_illegal_move: '非法着法 "{san}"（第 {ply} 半回合）',
    analyze_timeout: '分析超时（超过 10 分钟）',
    analyze_failed: '分析失败',
    worker_timeout: 'Stockfish {label} 超时',
    worker_exit: '分析线程异常退出 (code {code})',

    // 404 Page
    not_found_title: '未找到 · 国际象棋复盘',
    not_found_heading: '404 · 未找到',
    not_found_default_msg: '该对局可能已过期或被删除。',
    not_found_back_home: '返回在线分析',
    not_found_open_archive: '打开历史档案',

    // Review Web Nav & Temp Banner
    nav_aria_label: '站点导航',
    nav_analyze: '← 在线分析',
    nav_archive: '历史档案',
    copy_link: '复制分享链接',
    link_copied: '已复制链接',
    copy_prompt: '复制此链接：',
    download_html: '下载离线 HTML',
    lang_group_label: '语言切换',
    temp_banner_html: '当前为<strong>即时临时复盘</strong>（未收录到历史档案，7 天后自动清理；可收录到档案长期保存或下载离线 HTML）',
    save_to_archive: '收录到历史档案',
    saving: '正在收录…',
    archive_dlg_title: '收录到历史对局档案',
    archive_dlg_desc: '选择目标目录后收录到历史档案。',
    archive_cat_label: '归档目录',
    archive_dlg_pass_label: '操作口令',
    archive_dlg_pass_placeholder: '输入分析口令',
    cancel: '取消',
    confirm_save: '确认收录',
    save_failed: '收录失败',
    network_error: '网络错误，请稍后重试',
    upgraded_redirect: '已用更高深度更新档案中的同一对局，正在跳转…',
    duplicate_redirect: '档案中已存在相同对局，正在跳转…',
    saved_banner: '已收录到历史档案！',
    saved_auto_banner: '已自动分类并收录到历史档案！',
    view_archive: '前往查看 →',
    review_title_suffix: '胜率复盘',
    home_title: '在线 PGN 复盘 · chess-review',
    home_desc: '使用 Stockfish 19 逐手分析国际象棋 PGN 棋谱，后台自动生成中英双语 AI 棋友深度点评，支持胜率曲线、分支试走与离线 HTML 导出。',
    archive_title: '历史对局档案 · chess-review',
    archive_desc: '浏览全部历史国际象棋复盘对局，支持按棋手、开局代码和棋钟时制筛选搜索。',
    review_og_desc: 'Stockfish 19 实时胜率复盘与 AI 深度点评。',
  },
  en: {
    // API & Server errors
    storage_unavailable: 'Game storage is unavailable',
    body_too_large: 'Request body too large (max 512 KB)',
    body_must_be_json: 'Request body must be a JSON object',
    invalid_auth_scope: 'Invalid passcode verification scope',
    auth_rate_limited: 'Too many failed passcode attempts. Please try again in 10 minutes.',
    passcode_required: 'Please enter the passcode',
    passcode_invalid: 'Incorrect passcode',
    analyze_rate_limited: 'Too many submissions. Please try again shortly.',
    pgn_required: 'Please paste PGN text or upload a .pgn file',
    pgn_too_large: 'PGN content is too large (max 256 KB)',
    pgn_parse_failed: 'Failed to parse PGN',
    duplicate_reused: 'This game is already archived (depth d{depth}). Opening it directly.',
    queue_full: 'The analysis queue is full. Please try again shortly.',
    job_missing: 'Job not found or expired',
    job_listeners_full: 'Too many live progress connections for this job',
    invalid_game_id: 'Invalid game ID',
    invalid_category: 'Invalid category',
    game_not_found: 'Game not found',
    game_not_found_review: 'Review not found. It may have expired or been removed.',
    game_missing_expired: 'Game not found or expired',
    commentary_unconfigured: 'AI commentary API is not configured on this server',
    commentary_rate_limited: 'Too many commentary requests. Please try again shortly.',
    commentary_failed: 'Failed to generate commentary. Please try again later.',
    api_not_found: 'API endpoint not found',
    page_not_found: 'Page not found.',
    internal_error: 'Internal server error',
    server_draining: 'Server is updating and restarting. Please try again in a few seconds.',

    // Analyzer errors
    pgn_empty: 'PGN content cannot be empty',
    pgn_invalid_token: 'Invalid PGN comment, tag, or move format',
    pgn_unmatched_parens: 'Unmatched parentheses in PGN variations',
    pgn_no_moves: 'No valid moves found in PGN. Please check the format.',
    pgn_too_long: 'Game too long ({count} plies). Maximum supported is {max} plies.',
    pgn_invalid_fen: 'Invalid starting FEN in PGN: {fen}',
    pgn_invalid_move: 'Could not parse move "{san}" (ply {ply}). Please ensure the PGN is complete and legal.',
    pgn_illegal_move: 'Illegal move "{san}" (ply {ply})',
    analyze_timeout: 'Analysis timed out (exceeded 10 minutes)',
    analyze_failed: 'Analysis failed',
    worker_timeout: 'Stockfish {label} timed out',
    worker_exit: 'Analysis worker exited unexpectedly (code {code})',

    // 404 Page
    not_found_title: 'Not Found · Chess Review',
    not_found_heading: '404 · Not Found',
    not_found_default_msg: 'This game may have expired or been removed.',
    not_found_back_home: 'Back to Analyzer',
    not_found_open_archive: 'Open Archive',

    // Review Web Nav & Temp Banner
    nav_aria_label: 'Site navigation',
    nav_analyze: '← Analyzer',
    nav_archive: 'Archive',
    copy_link: 'Copy link',
    link_copied: 'Link copied',
    copy_prompt: 'Copy this link:',
    download_html: 'Download HTML',
    lang_group_label: 'Language switcher',
    temp_banner_html: 'This is a <strong>temporary review</strong> (not archived, auto-deleted after 7 days; save it to the archive or download the offline HTML to keep it).',
    save_to_archive: 'Save to Archive',
    saving: 'Saving…',
    archive_dlg_title: 'Save to Game Archive',
    archive_dlg_desc: 'Choose a category to save this game to the archive.',
    archive_cat_label: 'Category',
    archive_dlg_pass_label: 'Passcode',
    archive_dlg_pass_placeholder: 'Enter analysis passcode',
    cancel: 'Cancel',
    confirm_save: 'Save',
    save_failed: 'Failed to save',
    network_error: 'Network error. Please try again later.',
    upgraded_redirect: 'Updated the archived game with deeper analysis. Redirecting…',
    duplicate_redirect: 'This game is already archived. Redirecting…',
    saved_banner: 'Saved to archive!',
    saved_auto_banner: 'Auto-categorized and saved to archive!',
    view_archive: 'View Archive →',
    review_title_suffix: 'Win-Rate Review',
    home_title: 'Online PGN Review · chess-review',
    home_desc: 'Analyze chess PGN games move-by-move with Stockfish 19, bilingual AI coach commentary, interactive win-rate chart, variation analysis, and offline HTML export.',
    archive_title: 'Game Archive · chess-review',
    archive_desc: 'Browse archived chess reviews by player, ECO code, or time control.',
    review_og_desc: 'Interactive Stockfish 19 win-rate review and AI coach commentary.',
  },
};

function t(lang, key, vars) {
  const dict = MESSAGES[normalizeLang(lang) || DEFAULT_LANG] || MESSAGES.zh;
  const template = dict[key] ?? MESSAGES.zh[key] ?? key;
  if (!vars || typeof vars !== 'object') return template;
  return String(template).replace(/\{(\w+)\}/g, (_, name) => (
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : ''
  ));
}

function translateError(err, lang) {
  if (err && err.i18nKey) {
    const params = err.i18nParams ? { ...err.i18nParams } : undefined;
    if (lang === 'en' && params && params.label === '局面分析') {
      params.label = 'position analysis';
    }
    return t(lang, err.i18nKey, params);
  }
  return (err && err.message) ? String(err.message) : t(lang, 'internal_error');
}

module.exports = {
  DEFAULT_LANG,
  SUPPORTED_LANGS,
  MESSAGES,
  normalizeLang,
  parseCookieLang,
  parseAcceptLanguage,
  resolveLang,
  t,
  translateError,
};
