'use strict';

(function () {
  const COOKIE_NAME = 'chess_lang';
  const STORAGE_KEY = 'chess_lang';
  const DEFAULT_LANG = 'zh';
  const listeners = new Set();

  function normalizeLang(val) {
    const s = String(val || '').trim().toLowerCase();
    if (s === 'en' || s.startsWith('en-')) return 'en';
    if (s === 'zh' || s.startsWith('zh-')) return 'zh';
    return '';
  }

  function readCookieLang() {
    const raw = String(document.cookie || '');
    if (!raw) return '';
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      if (part.slice(0, idx).trim() !== COOKIE_NAME) continue;
      try {
        const v = decodeURIComponent(part.slice(idx + 1).trim());
        const norm = normalizeLang(v);
        if (norm) return norm;
      } catch {}
    }
    return '';
  }

  function readStoredLang() {
    try {
      return normalizeLang(localStorage.getItem(STORAGE_KEY));
    } catch {
      return '';
    }
  }

  function readQueryLang() {
    try {
      return normalizeLang(new URLSearchParams(location.search).get('lang'));
    } catch {
      return '';
    }
  }

  function persistLang(lang) {
    try { localStorage.setItem(STORAGE_KEY, lang); } catch {}
    if (/^https?:$/.test(location.protocol)) {
      try {
        document.cookie = `${COOKIE_NAME}=${lang}; path=/; max-age=31536000; samesite=lax`;
      } catch {}
    }
  }

  function detectBrowserLang() {
    try {
      const nav = typeof navigator !== 'undefined' ? navigator : null;
      const list = nav && Array.isArray(nav.languages) && nav.languages.length
        ? nav.languages
        : (nav && nav.language ? [nav.language] : []);
      for (const raw of list) {
        const norm = normalizeLang(raw);
        if (norm) return norm;
      }
      if (list.length) return 'en';
    } catch {}
    return '';
  }

  function formatLocalDateTime(iso, fallback) {
    if (iso) {
      const d = new Date(iso);
      if (!Number.isNaN(d.getTime())) {
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
      }
    }
    return String(fallback || '');
  }

  let currentLang = readQueryLang() || readStoredLang() || readCookieLang() || detectBrowserLang() || DEFAULT_LANG;
  if (readQueryLang()) persistLang(currentLang);

  const MESSAGES = {
    zh: {
      brand_subtitle: '国际象棋复盘站',
      nav_aria: '主导航',
      nav_analyze: '在线上传复盘',
      nav_archive: '历史对局档案',
      lang_group_label: '语言切换',

      home_title: '在线 PGN 复盘 · chess-review',
      analyze_heading: '上传 PGN 即时复盘',
      analyze_desc_html: 'Stockfish 19 逐手分析，附 <strong>AI 棋友深度点评</strong>、胜率曲线、分支试走与离线 HTML 导出。',
      passcode_label_html: '分析口令 <span aria-hidden="true">*</span>',
      passcode_placeholder: '输入站长提供的口令',
      passcode_show: '显示',
      passcode_hide: '隐藏',
      passcode_show_aria: '显示口令',
      passcode_hide_aria: '隐藏口令',
      passcode_hint: '浏览历史档案与分享链接免口令，仅提交服务器引擎分析需要口令。',
      remember_pass: '在此浏览器记住口令',
      pgn_label_html: 'PGN 棋谱 <span aria-hidden="true">*</span>',
      drop_hint_html: '支持直接粘贴文本，或拖入 / 选择 <code>.pgn</code> 文件',
      pick_file: '选择文件',
      clear_pgn: '清空',
      pgn_placeholder: '[Event "Live Chess"]\n[White "WhitePlayer"]\n[Black "BlackPlayer"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 ...',
      pgn_hint: '支持 Chess.com / Lichess 标准 PGN。',
      depth_legend: 'Stockfish 分析深度',
      depth_14_label: '快速 · d14',
      depth_14_hint: '约 5–15 秒',
      depth_18_label: '标准 · d18',
      depth_18_hint: '推荐，约 20–50 秒',
      depth_20_label: '精细 · d20',
      depth_20_hint: '约 1–2 分钟',
      category_label: '归档目录',
      category_auto: '自动分类（默认）',
      temp_only_label: '一次性临时分析（不收录到历史档案）',
      temp_only_hint: '临时分析保留 7 天，可随时在复盘页补录或下载离线 HTML。',
      submit_start: '开始 Stockfish 19 分析',
      submit_submitting: '正在提交任务…',
      submit_analyzing: '引擎分析中…',
      submit_opening: '正在打开复盘…',
      progress_preparing: '正在准备分析任务…',
      progress_waiting_engine: '等待引擎启动',
      progress_queued_next: '排队中（当前有 1 局正在分析，下一局即轮到你）',
      progress_queued_pos: '排队中（当前有 1 局正在分析，前方还有 {ahead} 局等待）',
      progress_wait_slot: '等待服务器释放 Stockfish 引擎',
      progress_running_title: 'Stockfish 19 分析中（深度 d{depth}）',
      progress_running_detail: '已完成 {done} / {total} 个局面',
      progress_starting_title: '正在启动 Stockfish 19（深度 d{depth}）…',
      progress_starting_detail: '加载引擎与初始化局面',
      progress_done_title: '分析完成，正在打开复盘页…',
      progress_redirecting: '跳转中',
      progress_dup_fallback: '档案中已存在相同对局，正在打开…',
      progress_dup_detail: '免重复计算，直接跳转',
      progress_joined_detail: '已有相同对局正在分析，已同步实时进度',
      err_file_too_large: '文件过大（上限 256 KB）',
      err_file_read: '读取文件失败',
      err_passcode_required: '请输入分析口令',
      err_pgn_required: '请粘贴 PGN 棋谱或选择 .pgn 文件',
      err_open_review: '无法打开复盘页',
      err_job_missing: '任务不存在或已过期',
      err_stream_lost: '进度连接中断，正在重试…',
      err_submit_http: '提交失败（HTTP {status}）',
      err_network: '网络错误，无法连接服务器',
      archive_summary_heading: '历史对局复盘档案',
      archive_entry_label: '进入全部对局档案 →',
      archive_entry_sub: '浏览全部对局，支持按棋手、开局与时制搜索',
      cat_match_label: '实战对局',
      cat_study_label: '重点研究',
      cat_bot_label: '人机练习',
      cat_other_label: '其他对局',
      recent_head: '最近收录',
      recent_loading: '正在读取档案…',
      recent_empty: '暂无收录对局',
      uploaded_label: '上传',
      played_label: '对局',
      uploaded_short: '上传 {time}',
      played_short: '对局 {time}',
      recent_time_title: '上传时间：{uploaded} · 对局时间：{played}',

      archive_title: '历史对局档案 · chess-review',
      archive_h1: '历史对局复盘档案',
      archive_desc_html: '按上传时间排序',
      search_label: '搜索对局',
      search_placeholder: '搜索棋手、日期、开局代码…',
      cat_tabs_aria: '对局分类',
      cat_all_label: '全部对局',
      archive_loading: '正在加载历史对局…',
      archive_empty_filter: '没有匹配筛选条件的对局。',
      archive_empty_dir: '当前目录暂无对局。',
      archive_load_err: '加载历史对局失败，请刷新重试。',
      unknown_date: '未知时间',
      moves_count: '{n} 回合',
      eco_tag: '开局 {eco}',
      accuracy_summary: '估算准确率 白 {w}% / 黑 {b}%',
      action_review: '复盘',
      download_btn: '下载',
      admin_manage: '管理档案',
      admin_exit: '退出管理',
      admin_move: '移动',
      admin_delete: '删除',
      admin_dlg_title: '解锁档案管理',
      admin_pass_label: '管理口令',
      admin_pass_placeholder: '输入口令',
      admin_cancel: '取消',
      admin_unlock: '解锁',
      admin_pass_required: '请输入口令',
      admin_invalid_pass: '口令错误',
      admin_update_failed: '更新失败',
      admin_delete_failed: '删除失败',
      admin_confirm_delete: '确定永久删除「{date} {white} vs {black}」吗？',
      side_white: '白方',
      side_black: '黑方',
      tc_bullet: '超快棋',
      tc_blitz: '快棋',
      tc_rapid: '中速棋',
      tc_daily: '每日棋',
    },
    en: {
      brand_subtitle: 'Chess Review Hub',
      nav_aria: 'Main navigation',
      nav_analyze: 'Analyze PGN',
      nav_archive: 'Game Archive',
      lang_group_label: 'Language switcher',

      home_title: 'Online PGN Review · chess-review',
      analyze_heading: 'Upload PGN for Instant Review',
      analyze_desc_html: 'Move-by-move Stockfish 19 analysis with <strong>AI coach commentary</strong>, win-rate chart, variations, and offline HTML export.',
      passcode_label_html: 'Passcode <span aria-hidden="true">*</span>',
      passcode_placeholder: 'Enter the site passcode',
      passcode_show: 'Show',
      passcode_hide: 'Hide',
      passcode_show_aria: 'Show passcode',
      passcode_hide_aria: 'Hide passcode',
      passcode_hint: 'Browsing the archive and shared links is free; only server-side engine analysis requires a passcode.',
      remember_pass: 'Remember passcode in this browser',
      pgn_label_html: 'PGN <span aria-hidden="true">*</span>',
      drop_hint_html: 'Paste PGN text, or drop / select a <code>.pgn</code> file',
      pick_file: 'Choose File',
      clear_pgn: 'Clear',
      pgn_placeholder: '[Event "Live Chess"]\n[White "WhitePlayer"]\n[Black "BlackPlayer"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 ...',
      pgn_hint: 'Supports standard Chess.com and Lichess PGNs.',
      depth_legend: 'Stockfish Depth',
      depth_14_label: 'Fast · d14',
      depth_14_hint: '~5–15 sec',
      depth_18_label: 'Standard · d18',
      depth_18_hint: 'Recommended, ~20–50 sec',
      depth_20_label: 'Deep · d20',
      depth_20_hint: '~1–2 min',
      category_label: 'Category',
      category_auto: 'Auto-classify (default)',
      temp_only_label: 'Temporary analysis only (do not add to archive)',
      temp_only_hint: 'Temporary reviews stay for 7 days and can be archived or downloaded anytime.',
      submit_start: 'Start Stockfish 19 Analysis',
      submit_submitting: 'Submitting job…',
      submit_analyzing: 'Analyzing…',
      submit_opening: 'Opening review…',
      progress_preparing: 'Preparing analysis job…',
      progress_waiting_engine: 'Waiting for engine to start',
      progress_queued_next: 'Queued (1 game running now — you are next)',
      progress_queued_pos: 'Queued (1 game running now, {ahead} ahead of you)',
      progress_wait_slot: 'Waiting for a Stockfish engine slot',
      progress_running_title: 'Stockfish 19 Analyzing (depth d{depth})',
      progress_running_detail: 'Completed {done} / {total} positions',
      progress_starting_title: 'Starting Stockfish 19 (depth d{depth})…',
      progress_starting_detail: 'Loading engine and initializing positions',
      progress_done_title: 'Analysis complete — opening review…',
      progress_redirecting: 'Redirecting',
      progress_dup_fallback: 'This game is already in the archive. Opening…',
      progress_dup_detail: 'Skipping duplicate analysis',
      progress_joined_detail: 'Synced live progress with an identical running job',
      err_file_too_large: 'File too large (max 256 KB)',
      err_file_read: 'Failed to read file',
      err_passcode_required: 'Please enter the analysis passcode',
      err_pgn_required: 'Please paste PGN text or choose a .pgn file',
      err_open_review: 'Could not open review page',
      err_job_missing: 'Job not found or expired',
      err_stream_lost: 'Progress connection interrupted. Retrying…',
      err_submit_http: 'Submission failed (HTTP {status})',
      err_network: 'Network error. Could not reach the server.',
      archive_summary_heading: 'Game Review Archive',
      archive_entry_label: 'Open All-Games Archive →',
      archive_entry_sub: 'Browse all games by player, opening, or time control',
      cat_match_label: 'Matches',
      cat_study_label: 'Studies',
      cat_bot_label: 'Bot Practice',
      cat_other_label: 'Other',
      recent_head: 'Recently Added',
      recent_loading: 'Loading archive…',
      recent_empty: 'No archived games yet',
      uploaded_label: 'Uploaded',
      played_label: 'Played',
      uploaded_short: 'Uploaded {time}',
      played_short: 'Played {time}',
      recent_time_title: 'Uploaded: {uploaded} · Played: {played}',

      archive_title: 'Game Archive · chess-review',
      archive_h1: 'Game Review Archive',
      archive_desc_html: 'Sorted by upload time',
      search_label: 'Search games',
      search_placeholder: 'Search player, date, ECO…',
      cat_tabs_aria: 'Game categories',
      cat_all_label: 'All Games',
      archive_loading: 'Loading archived games…',
      archive_empty_filter: 'No games match your search.',
      archive_empty_dir: 'No games in this category yet.',
      archive_load_err: 'Failed to load archive. Please refresh and try again.',
      unknown_date: 'Unknown date',
      moves_count: '{n} moves',
      eco_tag: 'ECO {eco}',
      accuracy_summary: 'Est. Accuracy W {w}% / B {b}%',
      action_review: 'Review',
      download_btn: 'Download',
      admin_manage: 'Manage Archive',
      admin_exit: 'Exit Manage',
      admin_move: 'Move',
      admin_delete: 'Delete',
      admin_dlg_title: 'Unlock Archive Management',
      admin_pass_label: 'Admin Passcode',
      admin_pass_placeholder: 'Enter passcode',
      admin_cancel: 'Cancel',
      admin_unlock: 'Unlock',
      admin_pass_required: 'Please enter the passcode',
      admin_invalid_pass: 'Incorrect passcode',
      admin_update_failed: 'Failed to update',
      admin_delete_failed: 'Failed to delete',
      admin_confirm_delete: 'Permanently delete "{date} {white} vs {black}"?',
      side_white: 'White',
      side_black: 'Black',
      tc_bullet: 'Bullet',
      tc_blitz: 'Blitz',
      tc_rapid: 'Rapid',
      tc_daily: 'Daily',
    },
  };

  function getLang() {
    return currentLang;
  }

  function t(key, vars) {
    const dict = MESSAGES[currentLang] || MESSAGES.zh;
    const template = dict[key] ?? MESSAGES.zh[key] ?? key;
    if (!vars || typeof vars !== 'object') return template;
    return String(template).replace(/\{(\w+)\}/g, (_, name) => (
      Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : ''
    ));
  }

  function categoryLabel(cat) {
    if (!cat) return '';
    if (cat.id === 'all') return t('cat_all_label');
    if (currentLang === 'en' && cat.labelEn) return cat.labelEn;
    if (cat.id === 'match') return t('cat_match_label');
    if (cat.id === 'study') return t('cat_study_label');
    if (cat.id === 'bot') return t('cat_bot_label');
    if (cat.id === 'other') return t('cat_other_label');
    return cat.label || cat.id;
  }

  function categoryDesc(cat) {
    if (!cat) return '';
    if (currentLang === 'en' && cat.descEn) return cat.descEn;
    return cat.desc || '';
  }

  function displayPlayer(name) {
    const s = String(name ?? '');
    if (currentLang === 'en') {
      if (s === '白方') return 'White';
      if (s === '黑方') return 'Black';
    }
    return s;
  }

  function formatTermination(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const isEn = currentLang === 'en';
    const wonBy = s.match(/^(.+?)\s+won\s+(?:by|on)\s+(.+)$/i);
    if (wonBy) {
      const winner = displayPlayer(wonBy[1].trim());
      const reasonRaw = wonBy[2].trim().toLowerCase();
      if (/checkmate/.test(reasonRaw)) return isEn ? `${winner} won by checkmate` : `${winner} 将杀获胜`;
      if (/resign/.test(reasonRaw)) return isEn ? `${winner} won by resignation` : `${winner} 获胜，对手认输`;
      if (/time|timeout/.test(reasonRaw)) return isEn ? `${winner} won on time` : `${winner} 获胜，对手超时`;
      if (/abandon/.test(reasonRaw)) return isEn ? `${winner} won by abandonment` : `${winner} 获胜，对手弃局`;
      return isEn ? `${winner} won by ${wonBy[2].trim()}` : s;
    }
    const zhWinner = s.match(/^(.+?)\s*(?:获胜\s*(?:[，,\-—·]\s*)?(?:对手|对方)?\s*(.+)|(?:对手|对方)(认输|超时|弃局|放弃对局|放弃)获胜|(将杀|认输|超时|弃局)获胜)$/);
    if (zhWinner) {
      const winner = displayPlayer(zhWinner[1].trim());
      const reasonRaw = (zhWinner[2] || zhWinner[3] || zhWinner[4] || '').trim();
      if (/将杀/.test(reasonRaw)) return isEn ? `${winner} won by checkmate` : `${winner} 将杀获胜`;
      if (/认输/.test(reasonRaw)) return isEn ? `${winner} won by resignation` : `${winner} 获胜，对手认输`;
      if (/超时/.test(reasonRaw)) return isEn ? `${winner} won on time` : `${winner} 获胜，对手超时`;
      if (/放弃|弃局/.test(reasonRaw)) return isEn ? `${winner} won by abandonment` : `${winner} 获胜，对手弃局`;
      if (!reasonRaw) return isEn ? `${winner} won` : `${winner} 获胜`;
    }
    const zhOnlyWin = s.match(/^(.+?)\s*获胜$/);
    if (zhOnlyWin) {
      const winner = displayPlayer(zhOnlyWin[1].trim());
      return isEn ? `${winner} won` : `${winner} 获胜`;
    }
    const rules = [
      [/^(?:game drawn by repetition|重复局面和棋|重复和棋)$/i, isEn ? 'Draw by repetition' : '重复局面和棋'],
      [/^(?:game drawn by agreement|协议和棋)$/i, isEn ? 'Draw by agreement' : '协议和棋'],
      [/^(?:game drawn by insufficient material|子力不足和棋)$/i, isEn ? 'Draw by insufficient material' : '子力不足和棋'],
      [/^(?:game drawn by stalemate|逼和)$/i, isEn ? 'Stalemate' : '逼和'],
      [/^(?:game drawn by (?:50|fifty)[ -]*move rule|五十回合规则和棋)$/i, isEn ? 'Draw by 50-move rule' : '五十回合规则和棋'],
      [/^(?:time forfeit|超时(?:判负)?)$/i, isEn ? 'Time forfeit' : '超时判负'],
      [/^(?:因为将杀|将杀获胜|将杀|checkmate)$/i, isEn ? 'Checkmate' : '将杀获胜'],
      [/^(?:对手认输|对方认输|认输|resignation|resigned)$/i, isEn ? 'Resignation' : '认输'],
      [/^(?:对方放弃对局|对手放弃对局|放弃对局|对方弃局|对手弃局|放弃|弃局|abandonment|abandoned)$/i, isEn ? 'Abandonment' : '弃局'],
      [/^(?:和棋|draw)$/i, isEn ? 'Draw' : '和棋'],
    ];
    for (const [re, out] of rules) {
      if (re.test(s)) return out;
    }
    return s;
  }

  function updateSwitchers() {
    document.querySelectorAll('.lang-switch').forEach((group) => {
      group.setAttribute('aria-label', t('lang_group_label'));
      group.querySelectorAll('button[data-lang]').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.lang === currentLang));
      });
    });
  }

  function applyDom() {
    document.documentElement.lang = currentLang === 'en' ? 'en' : 'zh-CN';
    const titleKey = document.body && document.body.dataset ? document.body.dataset.i18nTitle : '';
    if (titleKey) document.title = t(titleKey);

    document.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    document.querySelectorAll('[data-i18n-html]').forEach((el) => {
      el.innerHTML = t(el.dataset.i18nHtml);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder));
    });
    document.querySelectorAll('[data-i18n-aria-label]').forEach((el) => {
      el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel));
    });
    updateSwitchers();
  }

  function setLang(next) {
    const norm = normalizeLang(next);
    if (!norm || norm === currentLang) return;
    currentLang = norm;
    persistLang(norm);
    applyDom();
    for (const fn of listeners) {
      try { fn(norm); } catch {}
    }
    try {
      window.dispatchEvent(new CustomEvent('chess:langchange', { detail: { lang: norm } }));
    } catch {}
  }

  function bindSwitchers() {
    document.addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('.lang-switch button[data-lang]') : null;
      if (!btn) return;
      setLang(btn.dataset.lang);
    });
  }

  function onChange(fn) {
    if (typeof fn === 'function') listeners.add(fn);
    return () => listeners.delete(fn);
  }

  bindSwitchers();
  applyDom();

  function parseTimeControlBadge(raw) {
    const s = String(raw || '').trim();
    if (!s || s === '-' || s === '?') return null;
    const daily = s.match(/^(\d+)\/(\d+)$/);
    if (daily) {
      const sec = Number(daily[2]);
      if (Number.isFinite(sec) && sec >= 3600) {
        const days = Math.round((sec / 86400) * 10) / 10;
        const display = sec % 86400 === 0 ? `${Math.round(sec / 86400)}d` : `${days}d`;
        const label = t('tc_daily');
        return { kind: 'daily', display, label, text: `${label} ${display}` };
      }
    }
    const m = s.match(/^(\d+)(?:\+(\d+))?$/);
    if (!m) return null;
    const baseSec = Number(m[1]);
    const incSec = Number(m[2] || 0);
    const display = baseSec < 60
      ? (incSec > 0 ? `${baseSec}s+${incSec}` : `${baseSec}s`)
      : `${baseSec % 60 === 0 ? baseSec / 60 : +(baseSec / 60).toFixed(1)}+${incSec}`;
    const estSec = baseSec + 40 * incSec;
    const kind = estSec < 180 ? 'bullet' : estSec < 600 ? 'blitz' : 'rapid';
    const label = t(`tc_${kind}`);
    return { kind, display, label, text: `${label} ${display}` };
  }

  function createTimeControlBadge(raw) {
    const info = parseTimeControlBadge(raw);
    if (!info) return null;
    const span = document.createElement('span');
    span.className = `tc-pill tc-${info.kind}`;
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'tc-icon');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    if (info.kind === 'bullet') {
      svg.setAttribute('fill', 'currentColor');
      const g = document.createElementNS(svgNS, 'g');
      g.setAttribute('transform', 'rotate(-35 12 12)');
      for (const d of [
        'M5 10h9c2.8 0 5 1 6 2-1 1-3.2 2-6 2H5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Z',
        'M2 10.5h1.5v3H2z',
      ]) {
        const p = document.createElementNS(svgNS, 'path');
        p.setAttribute('d', d);
        g.appendChild(p);
      }
      svg.appendChild(g);
    } else if (info.kind === 'blitz') {
      svg.setAttribute('fill', 'currentColor');
      const p = document.createElementNS(svgNS, 'path');
      p.setAttribute('d', 'M13.5 2 5 13h6l-1 9 9-11h-6l.5-9Z');
      svg.appendChild(p);
    } else if (info.kind === 'rapid') {
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2.2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      const c = document.createElementNS(svgNS, 'circle');
      c.setAttribute('cx', '12'); c.setAttribute('cy', '13'); c.setAttribute('r', '8');
      svg.appendChild(c);
      for (const d of ['M12 9v4l2.5 2', 'M9 2h6']) {
        const p = document.createElementNS(svgNS, 'path');
        p.setAttribute('d', d);
        svg.appendChild(p);
      }
    } else {
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2.1');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      const c = document.createElementNS(svgNS, 'circle');
      c.setAttribute('cx', '12'); c.setAttribute('cy', '12'); c.setAttribute('r', '4');
      svg.appendChild(c);
      const p = document.createElementNS(svgNS, 'path');
      p.setAttribute('d', 'M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41');
      svg.appendChild(p);
    }
    const text = document.createElement('span');
    text.className = 'num';
    text.textContent = info.text;
    span.append(svg, text);
    return span;
  }

  window.ChessI18n = {
    getLang,
    setLang,
    t,
    applyDom,
    onChange,
    categoryLabel,
    categoryDesc,
    displayPlayer,
    formatTermination,
    formatLocalDateTime,
    parseTimeControlBadge,
    createTimeControlBadge,
  };
})();
