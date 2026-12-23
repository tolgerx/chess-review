'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { escapeJsonForScript, CATEGORIES, sanitizeFilename, displayResult } = require('./game-utils');
const { normalizeLang, t } = require('./i18n');

const REPO_ROOT = path.resolve(__dirname, '..');
const TEMPLATE_PATH = path.join(REPO_ROOT, 'template.html');
const PIECES_DIR = path.join(REPO_ROOT, 'pieces_neo_webp');
const SOUNDS_DIR = path.join(REPO_ROOT, 'sounds');
const CHESS_CJS_PATH = path.join(REPO_ROOT, 'node_modules', 'chess.js', 'dist', 'cjs', 'chess.js');
const SF_LITE_DIR = path.join(REPO_ROOT, 'node_modules', 'stockfish', 'bin');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');
const LITE_FILE = 'stockfish-19-lite-single';

const PIECE_KEYS = ['K', 'Q', 'R', 'B', 'N', 'P', 'k', 'q', 'r', 'b', 'n', 'p'];
const SOUND_FILES = {
  move: 'move.mp3',
  capture: 'capture.mp3',
  check: 'check.mp3',
  promote: 'promote.mp3',
  end: 'end.mp3',
};

const FAVICON_FILES = ['favicon.svg', 'favicon-32x32.png', 'favicon.ico', 'apple-touch-icon.png'];
const hash = crypto.createHash('sha256');
for (const file of [
  path.join(REPO_ROOT, 'package-lock.json'), CHESS_CJS_PATH,
  ...['i18n.js', 'app.js', 'archive.js', 'styles.css', ...FAVICON_FILES].map((name) => path.join(PUBLIC_DIR, name)),
  ...PIECE_KEYS.map((p) => path.join(PIECES_DIR, pieceFile(p))),
  ...Object.values(SOUND_FILES).map((name) => path.join(SOUNDS_DIR, name)),
  ...['js', 'wasm'].map((ext) => path.join(SF_LITE_DIR, LITE_FILE + '.' + ext)),
  path.join(PUBLIC_DIR, 'assets', 'vendor', 'sf-lite-worker.js'),
]) {
  hash.update(path.basename(file));
  if (fs.existsSync(file)) hash.update(fs.readFileSync(file));
}
// Bump version when worker response headers (CSP) or bootstrapper change so immutable caches refresh immediately.
hash.update('worker-boot-v5-public-i18n-v1');
const assetVersion = hash.digest('hex').slice(0, 16);

function assetUrl(url) {
  return url + '?v=' + assetVersion;
}

function pieceFile(p) {
  return (p === p.toUpperCase() ? 'w' : 'b') + p.toUpperCase() + '.webp';
}

const WEB_PIECES = {};
for (const p of PIECE_KEYS) {
  WEB_PIECES[p] = assetUrl('/assets/pieces/' + pieceFile(p));
}

const WEB_SOUNDS = {};
for (const [k, f] of Object.entries(SOUND_FILES)) {
  WEB_SOUNDS[k] = assetUrl('/assets/sounds/' + f);
}

let cachedTemplate = null;
let cachedChessWrap = null;
let cachedOfflineBundle = null;
let cachedOfflineFaviconLink = null;

function getWebFaviconLinks() {
  return [
    `<link rel="icon" href="${assetUrl('/favicon.svg')}" type="image/svg+xml">`,
    `<link rel="icon" href="${assetUrl('/favicon-32x32.png')}" sizes="32x32" type="image/png">`,
    `<link rel="shortcut icon" href="${assetUrl('/favicon.ico')}">`,
    `<link rel="apple-touch-icon" href="${assetUrl('/apple-touch-icon.png')}">`,
  ].join('\n');
}

function getOfflineFaviconLink() {
  if (!cachedOfflineFaviconLink) {
    const svgPath = path.join(PUBLIC_DIR, 'favicon.svg');
    if (fs.existsSync(svgPath)) {
      const svg = fs.readFileSync(svgPath, 'utf8').replace(/\s+/g, ' ').trim();
      cachedOfflineFaviconLink = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(svg)}">`;
    } else {
      cachedOfflineFaviconLink = '';
    }
  }
  return cachedOfflineFaviconLink;
}

function getTemplate() {
  if (!cachedTemplate) {
    cachedTemplate = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  }
  return cachedTemplate;
}

function getChessBundleJs() {
  if (!cachedChessWrap) {
    const chessSrc = fs.readFileSync(CHESS_CJS_PATH, 'utf8');
    cachedChessWrap = '(function(){var exports={},module={exports:exports};\n' + chessSrc + '\nwindow.ChessLib = module.exports.Chess || exports.Chess;})();';
  }
  return cachedChessWrap;
}

function getOfflineAssets() {
  if (!cachedOfflineBundle) {
    const pieces = {};
    for (const p of PIECE_KEYS) {
      const file = pieceFile(p);
      pieces[p] = 'data:image/webp;base64,' + fs.readFileSync(path.join(PIECES_DIR, file)).toString('base64');
    }
    const sounds = {};
    for (const [k, f] of Object.entries(SOUND_FILES)) {
      const full = path.join(SOUNDS_DIR, f);
      if (fs.existsSync(full)) {
        sounds[k] = 'data:audio/mpeg;base64,' + fs.readFileSync(full).toString('base64');
      }
    }
    const liteJs = fs.readFileSync(path.join(SF_LITE_DIR, LITE_FILE + '.js'), 'utf8');
    const liteWasmB64 = fs.readFileSync(path.join(SF_LITE_DIR, LITE_FILE + '.wasm')).toString('base64');
    const sfLiteScript = 'window.__SF_LITE__ = ' + escapeJsonForScript({ js: liteJs, wasm: liteWasmB64 }) + ';';

    cachedOfflineBundle = {
      piecesJson: escapeJsonForScript(pieces),
      soundsJson: escapeJsonForScript(sounds),
      vendorScripts: `<script>${sfLiteScript}</script>\n<script>${getChessBundleJs()}</script>`,
    };
  }
  return cachedOfflineBundle;
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildWebNav(meta, scriptTag, authState, lang = 'zh') {
  const norm = normalizeLang(lang) || 'zh';
  const safeId = encodeURIComponent(meta.id);
  const needPass = Boolean(authState && authState.analyzeRequired);
  const categoriesJson = escapeJsonForScript(CATEGORIES.map((c) => ({
    id: c.id,
    zh: c.label,
    en: c.labelEn || c.label,
  })));
  const categoryOptions = CATEGORIES.map((c) => {
    const sel = c.id === meta.category ? ' selected' : '';
    const label = norm === 'en' ? (c.labelEn || c.label) : c.label;
    return `<option value="${escapeHtml(c.id)}"${sel}>${escapeHtml(label)}</option>`;
  }).join('');

  const navStrings = {
    zh: {
      navAria: t('zh', 'nav_aria_label'),
      navAnalyze: t('zh', 'nav_analyze'),
      navArchive: t('zh', 'nav_archive'),
      copyLink: t('zh', 'copy_link'),
      linkCopied: t('zh', 'link_copied'),
      copyPrompt: t('zh', 'copy_prompt'),
      downloadHtml: t('zh', 'download_html'),
      langGroup: t('zh', 'lang_group_label'),
      tempBannerHtml: t('zh', 'temp_banner_html'),
      saveToArchive: t('zh', 'save_to_archive'),
      saving: t('zh', 'saving'),
      dlgTitle: t('zh', 'archive_dlg_title'),
      dlgDesc: t('zh', 'archive_dlg_desc'),
      dlgCatLabel: t('zh', 'archive_cat_label'),
      dlgPassLabel: t('zh', 'archive_dlg_pass_label'),
      dlgPassPh: t('zh', 'archive_dlg_pass_placeholder'),
      cancel: t('zh', 'cancel'),
      confirmSave: t('zh', 'confirm_save'),
      passRequired: t('zh', 'passcode_required'),
      saveFailed: t('zh', 'save_failed'),
      networkError: t('zh', 'network_error'),
      upgradedRedirect: t('zh', 'upgraded_redirect'),
      duplicateRedirect: t('zh', 'duplicate_redirect'),
      savedBanner: t('zh', 'saved_banner'),
      viewArchive: t('zh', 'view_archive'),
    },
    en: {
      navAria: t('en', 'nav_aria_label'),
      navAnalyze: t('en', 'nav_analyze'),
      navArchive: t('en', 'nav_archive'),
      copyLink: t('en', 'copy_link'),
      linkCopied: t('en', 'link_copied'),
      copyPrompt: t('en', 'copy_prompt'),
      downloadHtml: t('en', 'download_html'),
      langGroup: t('en', 'lang_group_label'),
      tempBannerHtml: t('en', 'temp_banner_html'),
      saveToArchive: t('en', 'save_to_archive'),
      saving: t('en', 'saving'),
      dlgTitle: t('en', 'archive_dlg_title'),
      dlgDesc: t('en', 'archive_dlg_desc'),
      dlgCatLabel: t('en', 'archive_cat_label'),
      dlgPassLabel: t('en', 'archive_dlg_pass_label'),
      dlgPassPh: t('en', 'archive_dlg_pass_placeholder'),
      cancel: t('en', 'cancel'),
      confirmSave: t('en', 'confirm_save'),
      passRequired: t('en', 'passcode_required'),
      saveFailed: t('en', 'save_failed'),
      networkError: t('en', 'network_error'),
      upgradedRedirect: t('en', 'upgraded_redirect'),
      duplicateRedirect: t('en', 'duplicate_redirect'),
      savedBanner: t('en', 'saved_banner'),
      viewArchive: t('en', 'view_archive'),
    },
  };
  const s = navStrings[norm];
  const navStringsJson = escapeJsonForScript(navStrings);
  const archiveUrlLiteral = escapeJsonForScript('/api/games/' + safeId + '/archive');
  const passFieldHtml = needPass
    ? `\n      <label for="dlgPass" id="dlgPassLabel">${escapeHtml(s.dlgPassLabel)}</label>\n      <input type="password" id="dlgPass" name="passcode" autocomplete="current-password" required placeholder="${escapeHtml(s.dlgPassPh)}">`
    : '';

  const tempBanner = meta.archived
    ? ''
    : `
  <div class="temp-banner" id="tempBanner">
    <span id="tempBannerText">${s.tempBannerHtml}</span>
    <button type="button" id="openArchiveDlgBtn">${escapeHtml(s.saveToArchive)}</button>
  </div>
  <dialog class="archive-dlg" id="archiveDlg">
    <form method="dialog" id="archiveDlgForm">
      <h3 id="archiveDlgTitle">${escapeHtml(s.dlgTitle)}</h3>
      <p id="archiveDlgDesc" style="margin:0 0 12px;font-size:13px;color:var(--muted)">${escapeHtml(s.dlgDesc)}</p>
      <label for="dlgCat" id="dlgCatLabel">${escapeHtml(s.dlgCatLabel)}</label>
      <select id="dlgCat" name="category">${categoryOptions}</select>${passFieldHtml}
      <div class="dlg-err" id="dlgErr" role="alert"></div>
      <div class="dlg-actions">
        <button type="button" id="dlgCancelBtn">${escapeHtml(s.cancel)}</button>
        <button type="submit" class="confirm" id="dlgConfirmBtn">${escapeHtml(s.confirmSave)}</button>
      </div>
    </form>
  </dialog>
  ${scriptTag}
  (function(){
    var STR = ${navStringsJson};
    var CATS = ${categoriesJson};
    var needPass = ${needPass ? 'true' : 'false'};
    var lang = ${escapeJsonForScript(norm)};
    var btn = document.getElementById('openArchiveDlgBtn');
    var dlg = document.getElementById('archiveDlg');
    var form = document.getElementById('archiveDlgForm');
    var passEl = document.getElementById('dlgPass');
    var catEl = document.getElementById('dlgCat');
    var errEl = document.getElementById('dlgErr');
    var cancelBtn = document.getElementById('dlgCancelBtn');
    var confirmBtn = document.getElementById('dlgConfirmBtn');
    var bannerText = document.getElementById('tempBannerText');
    var dlgTitle = document.getElementById('archiveDlgTitle');
    var dlgDesc = document.getElementById('archiveDlgDesc');
    var dlgCatLabel = document.getElementById('dlgCatLabel');
    var dlgPassLabel = document.getElementById('dlgPassLabel');
    var savedMode = null;
    if (!btn || !dlg) return;
    function applyTempLang(next){
      lang = next === 'en' ? 'en' : 'zh';
      var t = STR[lang] || STR.zh;
      if (bannerText && !savedMode) bannerText.innerHTML = t.tempBannerHtml;
      if (btn && !savedMode) btn.textContent = t.saveToArchive;
      if (dlgTitle) dlgTitle.textContent = t.dlgTitle;
      if (dlgDesc) dlgDesc.textContent = t.dlgDesc;
      if (dlgCatLabel) dlgCatLabel.textContent = t.dlgCatLabel;
      if (dlgPassLabel) dlgPassLabel.textContent = t.dlgPassLabel;
      if (passEl) passEl.setAttribute('placeholder', t.dlgPassPh);
      if (catEl){
        var map = {};
        for (var i = 0; i < CATS.length; i++) map[CATS[i].id] = CATS[i][lang] || CATS[i].zh;
        for (var j = 0; j < catEl.options.length; j++){
          var opt = catEl.options[j];
          if (map[opt.value]) opt.textContent = map[opt.value];
        }
      }
      if (cancelBtn) cancelBtn.textContent = t.cancel;
      if (confirmBtn) confirmBtn.textContent = confirmBtn.disabled ? t.saving : t.confirmSave;
    }
    window.addEventListener('chess:langchange', function(ev){
      if (ev && ev.detail && ev.detail.lang) applyTempLang(ev.detail.lang);
    });
    if (needPass && passEl){
      try {
        var saved = localStorage.getItem('chess_passcode');
        if (saved) passEl.value = saved;
      } catch(e){}
    }
    btn.addEventListener('click', function(){
      errEl.textContent = '';
      if (typeof dlg.showModal === 'function') dlg.showModal();
    });
    cancelBtn.addEventListener('click', function(){ dlg.close(); });
    form.addEventListener('submit', function(e){
      e.preventDefault();
      var t = STR[lang] || STR.zh;
      var code = passEl ? passEl.value.trim() : '';
      if (needPass && !code){ errEl.textContent = t.passRequired; if (passEl) passEl.focus(); return; }
      confirmBtn.disabled = true;
      errEl.textContent = '';
      var payload = { category: catEl ? catEl.value : 'match', lang: lang };
      if (needPass) payload.passcode = code;
      fetch(${archiveUrlLiteral}, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Lang': lang },
        body: JSON.stringify(payload)
      }).then(function(r){ return r.json().then(function(j){ return { ok: r.ok, data: j }; }); })
        .then(function(res){
          confirmBtn.disabled = false;
          var tt = STR[lang] || STR.zh;
          if (!res.ok){ errEl.textContent = res.data.error || tt.saveFailed; return; }
          if (passEl) passEl.value = '';
          dlg.close();
          var banner = document.getElementById('tempBanner');
          if (banner){
            savedMode = 'saved';
            banner.style.background = 'rgba(61,220,151,.12)';
            banner.style.borderColor = 'rgba(61,220,151,.35)';
            banner.style.color = '#8ff0c2';
            if (res.data && res.data.duplicate && res.data.game && res.data.game.id){
              banner.textContent = res.data.upgraded ? tt.upgradedRedirect : tt.duplicateRedirect;
              setTimeout(function(){ location.href = '/game/' + encodeURIComponent(res.data.game.id); }, 600);
            } else {
              banner.textContent = tt.savedBanner;
              var a = document.createElement('a');
              a.href = '/archive';
              a.textContent = tt.viewArchive;
              a.style.color = '#fff';
              a.style.fontWeight = '600';
              a.style.textDecoration = 'underline';
              banner.appendChild(document.createTextNode(' '));
              banner.appendChild(a);
            }
          }
        }).catch(function(){
          confirmBtn.disabled = false;
          errEl.textContent = (STR[lang] || STR.zh).networkError;
        });
    });
  })();
  </script>`;

  return `  <nav class="web-nav" id="webNav" aria-label="${escapeHtml(s.navAria)}">
    <div class="web-nav-links">
      <a href="/" id="webNavAnalyze">${escapeHtml(s.navAnalyze)}</a>
      <a href="/archive" id="webNavArchive">${escapeHtml(s.navArchive)}</a>
      <div class="lang-switch" id="webLangSwitch" role="group" aria-label="${escapeHtml(s.langGroup)}">
        <svg class="lang-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
        <button type="button" data-lang="zh" lang="zh-CN" aria-pressed="${norm === 'zh'}">中文</button>
        <button type="button" data-lang="en" lang="en" aria-pressed="${norm === 'en'}">EN</button>
      </div>
    </div>
    <div class="web-nav-links">
      <button type="button" class="primary" id="copyShareBtn">${escapeHtml(s.copyLink)}</button>
      <a href="/api/games/${safeId}/download" id="webDownloadBtn">${escapeHtml(s.downloadHtml)}</a>
    </div>
  </nav>${tempBanner}
  ${scriptTag}
  (function(){
    var STR = ${navStringsJson};
    var lang = ${escapeJsonForScript(norm)};
    var nav = document.getElementById('webNav');
    var aAnalyze = document.getElementById('webNavAnalyze');
    var aArchive = document.getElementById('webNavArchive');
    var aDownload = document.getElementById('webDownloadBtn');
    var langGroup = document.getElementById('webLangSwitch');
    var b = document.getElementById('copyShareBtn');
    var copiedTimer = null;
    function applyNavLang(next){
      lang = next === 'en' ? 'en' : 'zh';
      var t = STR[lang] || STR.zh;
      if (nav) nav.setAttribute('aria-label', t.navAria);
      if (aAnalyze) aAnalyze.textContent = t.navAnalyze;
      if (aArchive) aArchive.textContent = t.navArchive;
      if (aDownload) aDownload.textContent = t.downloadHtml;
      if (b && !copiedTimer) b.textContent = t.copyLink;
      if (langGroup){
        langGroup.setAttribute('aria-label', t.langGroup);
        var btns = langGroup.querySelectorAll('button[data-lang]');
        for (var i = 0; i < btns.length; i++){
          btns[i].setAttribute('aria-pressed', String(btns[i].dataset.lang === lang));
        }
      }
    }
    window.addEventListener('chess:langchange', function(ev){
      if (ev && ev.detail && ev.detail.lang) applyNavLang(ev.detail.lang);
    });
    if (langGroup){
      langGroup.addEventListener('click', function(ev){
        var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-lang]') : null;
        if (!btn) return;
        var next = btn.dataset.lang === 'en' ? 'en' : 'zh';
        if (typeof window.__CHESS_SET_LANG__ === 'function'){
          window.__CHESS_SET_LANG__(next);
        } else {
          try { localStorage.setItem('chess_lang', next); } catch(e){}
          try { document.cookie = 'chess_lang=' + next + '; path=/; max-age=31536000; samesite=lax'; } catch(e){}
          applyNavLang(next);
          window.dispatchEvent(new CustomEvent('chess:langchange', { detail: { lang: next } }));
        }
      });
    }
    if (!b) return;
    b.addEventListener('click', function(){
      var t = STR[lang] || STR.zh;
      var url = location.href.split('#')[0];
      if (navigator.clipboard && navigator.clipboard.writeText){
        navigator.clipboard.writeText(url).then(function(){
          b.textContent = t.linkCopied;
          clearTimeout(copiedTimer);
          copiedTimer = setTimeout(function(){ copiedTimer = null; b.textContent = (STR[lang] || STR.zh).copyLink; }, 1800);
        }).catch(function(){ prompt(t.copyPrompt, url); });
      } else {
        prompt(t.copyPrompt, url);
      }
    });
  })();
  </script>`;
}

function buildMetaTags({ title, description }) {
  const safeTitle = escapeHtml(title);
  const safeDesc = escapeHtml(description);
  return [
    `<meta name="description" content="${safeDesc}">`,
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="chess-review">',
    `<meta property="og:title" content="${safeTitle}">`,
    `<meta property="og:description" content="${safeDesc}">`,
    '<meta name="twitter:card" content="summary">',
  ].join('\n');
}

function formatTcSummary(raw, lang) {
  const s = String(raw || '').trim();
  if (!s || s === '-' || s === '?') return '';
  const isEn = lang === 'en';
  const daily = s.match(/^(\d+)\/(\d+)$/);
  if (daily) {
    const sec = Number(daily[2]);
    if (Number.isFinite(sec) && sec >= 3600) {
      const days = Math.round((sec / 86400) * 10) / 10;
      const disp = sec % 86400 === 0 ? `${Math.round(sec / 86400)}d` : `${days}d`;
      return `${isEn ? 'Daily' : '每日棋'} ${disp}`;
    }
  }
  const m = s.match(/^(\d+)(?:\+(\d+))?$/);
  if (!m) return '';
  const baseSec = Number(m[1]);
  const incSec = Number(m[2] || 0);
  const disp = baseSec < 60
    ? (incSec > 0 ? `${baseSec}s+${incSec}` : `${baseSec}s`)
    : `${baseSec % 60 === 0 ? baseSec / 60 : +(baseSec / 60).toFixed(1)}+${incSec}`;
  const estSec = baseSec + 40 * incSec;
  const label = estSec < 180 ? (isEn ? 'Bullet' : '超快棋') : estSec < 600 ? (isEn ? 'Blitz' : '快棋') : (isEn ? 'Rapid' : '中速棋');
  return `${label} ${disp}`;
}

function buildReviewDescription(meta, data, lang) {
  const norm = normalizeLang(lang) || 'zh';
  const isEn = norm === 'en';
  const parts = [];
  const tc = formatTcSummary(meta.timeControl || (data && data.meta && data.meta.TimeControl), norm);
  if (tc) parts.push(tc);
  const movesCount = Number(meta.movesCount) || (Array.isArray(data && data.moves) ? Math.ceil(data.moves.length / 2) : 0);
  if (movesCount > 0) parts.push(isEn ? `${movesCount} moves` : `${movesCount} 回合`);
  if (meta.whiteAccuracy != null && meta.blackAccuracy != null) {
    parts.push(isEn ? `Accuracy W ${meta.whiteAccuracy}% / B ${meta.blackAccuracy}%` : `准确率 白 ${meta.whiteAccuracy}% / 黑 ${meta.blackAccuracy}%`);
  }
  const suffix = t(norm, 'review_og_desc');
  return parts.length ? `${parts.join(' · ')} — ${suffix}` : suffix;
}

function renderReview({ nav = '', vendorScripts, faviconLinks = '', metaTags = '', data, piecesJson, soundsJson, title, htmlLang, scriptTag = '<script>' }) {
  const substitutions = {
    '<!--__META_TAGS__-->': metaTags,
    '<!--__FAVICON_LINKS__-->': faviconLinks,
    '<!--__WEB_NAV__-->': nav,
    '<!--__VENDOR_SCRIPTS__-->': vendorScripts,
    '__DATA_JSON__': escapeJsonForScript(data),
    '__PIECES_JSON__': piecesJson,
    '__SOUNDS_JSON__': soundsJson,
    '<script>': scriptTag,
  };
  let html = getTemplate().replace(/<!--__(?:META_TAGS|FAVICON_LINKS|WEB_NAV|VENDOR_SCRIPTS)__-->|__(?:DATA|PIECES|SOUNDS)_JSON__|<script>|<title>[^<]*<\/title>/g,
    (token) => substitutions[token] ?? (title ? `<title>${title}</title>` : token));
  if (htmlLang) {
    html = html.replace('<html lang="zh-CN">', `<html lang="${escapeHtml(htmlLang)}">`);
  }
  return html;
}

function renderWebReviewPage(meta, data, nonce, authState, commentaryState = false, lang = 'zh') {
  const norm = normalizeLang(lang) || 'zh';
  const rawTitle = `${meta.white} vs ${meta.black} (${displayResult(meta.result)}) · ${t(norm, 'review_title_suffix')}`;
  const title = escapeHtml(rawTitle);
  const metaTags = buildMetaTags({ title: rawTitle, description: buildReviewDescription(meta, data, norm) });
  const nonceAttr = nonce ? ` nonce="${escapeHtml(nonce)}"` : '';
  const scriptTag = `<script${nonceAttr}>`;
  const lite = {
    bootUrl: assetUrl('/assets/vendor/sf-lite-worker.js'),
    workerUrl: assetUrl('/assets/vendor/' + LITE_FILE + '.js'),
    wasmUrl: assetUrl('/assets/vendor/' + LITE_FILE + '.wasm'),
  };
  const state = typeof commentaryState === 'boolean' ? { enabled: commentaryState } : commentaryState;
  const commentaryApi = {
    enabled: Boolean(state?.enabled),
    url: '/api/games/' + encodeURIComponent(meta.id) + '/commentary',
    status: typeof state?.status === 'string' ? state.status : (data?.commentary ? 'ready' : 'idle'),
    error: typeof state?.error === 'string' ? state.error : null,
  };
  if (state?.statusByLang && typeof state.statusByLang === 'object') {
    commentaryApi.statusByLang = state.statusByLang;
  }
  const gameTimes = {
    playedAt: meta.dateTime || meta.date || '',
    uploadedAt: meta.uploadedAt || '',
    playedAtIso: meta.playedAt || '',
    uploadedAtIso: meta.createdAt || '',
  };
  return renderReview({
    title, metaTags, htmlLang: norm === 'en' ? 'en' : 'zh-CN', scriptTag, data,
    faviconLinks: getWebFaviconLinks(),
    nav: buildWebNav(meta, scriptTag, authState, norm),
    vendorScripts: `${scriptTag}window.__SF_LITE__=${escapeJsonForScript(lite)};window.__COMMENTARY_API__=${escapeJsonForScript(commentaryApi)};window.__GAME_TIMES__=${escapeJsonForScript(gameTimes)};</script>\n<script${nonceAttr} src="${assetUrl('/assets/vendor/chess-bundle.js')}"></script>`,
    piecesJson: escapeJsonForScript(WEB_PIECES),
    soundsJson: escapeJsonForScript(WEB_SOUNDS),
  });
}

function renderOfflineReviewPage(data, lang = 'zh') {
  const norm = normalizeLang(lang) || 'zh';
  const white = (data && data.meta && data.meta.White) || (norm === 'en' ? 'White' : '白方');
  const black = (data && data.meta && data.meta.Black) || (norm === 'en' ? 'Black' : '黑方');
  const res = displayResult((data && ((data.meta && data.meta.Result) || data.result)) || '*');
  const title = escapeHtml(`${white} vs ${black} (${res}) · ${t(norm, 'review_title_suffix')}`);
  return renderReview({
    ...getOfflineAssets(),
    faviconLinks: getOfflineFaviconLink(),
    title,
    htmlLang: norm === 'en' ? 'en' : 'zh-CN',
    data,
  });
}

function renderStaticPage(filePath, lang = 'zh') {
  const norm = normalizeLang(lang) || 'zh';
  let html = fs.readFileSync(filePath, 'utf8').replace(/(href|src)="(\/(?:styles\.css|i18n\.js|app\.js|archive\.js|favicon\.svg|favicon-32x32\.png|favicon\.ico|apple-touch-icon\.png))"/g,
    (_, attr, url) => `${attr}="${assetUrl(url)}"`);
  if (norm === 'en') {
    const isArchive = path.basename(filePath) === 'archive.html';
    const title = t('en', isArchive ? 'archive_title' : 'home_title');
    const desc = t('en', isArchive ? 'archive_desc' : 'home_desc');
    html = html
      .replace('<html lang="zh-CN">', '<html lang="en">')
      .replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(title)}</title>`)
      .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${escapeHtml(desc)}">`)
      .replace(/<meta property="og:title" content="[^"]*">/, `<meta property="og:title" content="${escapeHtml(title)}">`)
      .replace(/<meta property="og:description" content="[^"]*">/, `<meta property="og:description" content="${escapeHtml(desc)}">`);
  }
  return html;
}

function buildDownloadFilename(meta) {
  const datePart = meta.date || 'game';
  const resPart = String(meta.result || '*').replace('1/2-1/2', '0.5-0.5');
  return sanitizeFilename(`${datePart} ${meta.white} vs ${meta.black} ${resPart}`) + '.html';
}

module.exports = {
  assetVersion,
  renderStaticPage,
  getChessBundleJs,
  renderWebReviewPage,
  renderOfflineReviewPage,
  buildDownloadFilename,
};
