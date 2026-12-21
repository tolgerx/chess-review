'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { escapeJsonForScript, CATEGORIES, sanitizeFilename, displayResult } = require('./game-utils');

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
  ...['app.js', 'archive.js', 'styles.css', ...FAVICON_FILES].map((name) => path.join(PUBLIC_DIR, name)),
  ...PIECE_KEYS.map((p) => path.join(PIECES_DIR, pieceFile(p))),
  ...Object.values(SOUND_FILES).map((name) => path.join(SOUNDS_DIR, name)),
  ...['js', 'wasm'].map((ext) => path.join(SF_LITE_DIR, LITE_FILE + '.' + ext)),
  path.join(PUBLIC_DIR, 'assets', 'vendor', 'sf-lite-worker.js'),
]) {
  hash.update(path.basename(file));
  if (fs.existsSync(file)) hash.update(fs.readFileSync(file));
}
// Bump version when worker response headers (CSP) or bootstrapper change so immutable caches refresh immediately.
hash.update('worker-boot-v4-commentary-v2');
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
    const liteJs = fs.readFileSync(path.join(SF_LITE_DIR, 'stockfish-19-lite-single.js'), 'utf8');
    const liteWasmB64 = fs.readFileSync(path.join(SF_LITE_DIR, 'stockfish-19-lite-single.wasm')).toString('base64');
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

function buildWebNav(meta, scriptTag, authState) {
  const safeId = encodeURIComponent(meta.id);
  const needPass = Boolean(authState && authState.analyzeRequired);
  const categoryOptions = CATEGORIES.map((c) => {
    const sel = c.id === meta.category ? ' selected' : '';
    return `<option value="${escapeHtml(c.id)}"${sel}>${escapeHtml(c.label)}</option>`;
  }).join('');
  const passFieldHtml = needPass
    ? `\n      <label for="dlgPass">操作口令</label>\n      <input type="password" id="dlgPass" name="passcode" autocomplete="current-password" required placeholder="输入分析口令">`
    : '';

  const tempBanner = meta.archived
    ? ''
    : `
  <div class="temp-banner" id="tempBanner">
    <span>当前为<strong>即时临时复盘</strong>（未收录到历史档案，7 天后自动清理；可随时下载离线 HTML 长期保存）</span>
    <button type="button" id="openArchiveDlgBtn">收录到历史档案</button>
  </div>
  <dialog class="archive-dlg" id="archiveDlg">
    <form method="dialog" id="archiveDlgForm">
      <h3>收录到历史对局档案</h3>
      <label for="dlgCat">归档目录</label>
      <select id="dlgCat" name="category">${categoryOptions}</select>${passFieldHtml}
      <div class="dlg-err" id="dlgErr" role="alert"></div>
      <div class="dlg-actions">
        <button type="button" id="dlgCancelBtn">取消</button>
        <button type="submit" class="confirm" id="dlgConfirmBtn">确认收录</button>
      </div>
    </form>
  </dialog>
  ${scriptTag}
  (function(){
    var needPass = ${needPass ? 'true' : 'false'};
    var btn = document.getElementById('openArchiveDlgBtn');
    var dlg = document.getElementById('archiveDlg');
    var form = document.getElementById('archiveDlgForm');
    var passEl = document.getElementById('dlgPass');
    var catEl = document.getElementById('dlgCat');
    var errEl = document.getElementById('dlgErr');
    var cancelBtn = document.getElementById('dlgCancelBtn');
    var confirmBtn = document.getElementById('dlgConfirmBtn');
    if (!btn || !dlg) return;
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
      var payload = { category: catEl.value };
      if (needPass && passEl){
        var code = passEl.value.trim();
        if (!code){ errEl.textContent = '请输入口令'; passEl.focus(); return; }
        payload.passcode = code;
      }
      confirmBtn.disabled = true;
      errEl.textContent = '';
      fetch(${escapeJsonForScript('/api/games/' + safeId + '/archive')}, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function(r){ return r.json().then(function(j){ return { ok: r.ok, data: j }; }); })
        .then(function(res){
          confirmBtn.disabled = false;
          if (!res.ok){ errEl.textContent = res.data.error || '收录失败'; return; }
          if (passEl) passEl.value = '';
          dlg.close();
          var banner = document.getElementById('tempBanner');
          if (banner){
            banner.style.background = 'rgba(61,220,151,.12)';
            banner.style.borderColor = 'rgba(61,220,151,.35)';
            banner.style.color = '#8ff0c2';
            if (res.data && res.data.duplicate && res.data.game && res.data.game.id){
              banner.textContent = res.data.upgraded ? '已用更高深度更新档案中的同一对局，正在跳转…' : '档案中已存在相同对局，正在跳转…';
              setTimeout(function(){ location.href = '/game/' + encodeURIComponent(res.data.game.id); }, 600);
            } else {
              banner.textContent = '已收录到历史档案！';
              var a = document.createElement('a');
              a.href = '/archive';
              a.textContent = '前往查看 →';
              a.style.color = '#fff';
              a.style.fontWeight = '600';
              a.style.textDecoration = 'underline';
              banner.appendChild(document.createTextNode(' '));
              banner.appendChild(a);
            }
          }
        }).catch(function(){
          confirmBtn.disabled = false;
          errEl.textContent = '网络错误，请稍后重试';
        });
    });
  })();
  </script>`;

  return `  <nav class="web-nav" aria-label="站点导航">
    <div class="web-nav-links">
      <a href="/">← 在线分析</a>
      <a href="/archive">历史档案</a>
    </div>
    <div class="web-nav-links">
      <button type="button" id="copyShareBtn">复制分享链接</button>
      <a class="primary" href="/api/games/${safeId}/download" download>下载离线 HTML</a>
    </div>
  </nav>${tempBanner}
  ${scriptTag}
  (function(){
    var b = document.getElementById('copyShareBtn');
    if (!b) return;
    b.addEventListener('click', function(){
      var url = location.href.split('#')[0];
      if (navigator.clipboard && navigator.clipboard.writeText){
        navigator.clipboard.writeText(url).then(function(){
          b.textContent = '已复制链接';
          setTimeout(function(){ b.textContent = '复制分享链接'; }, 1800);
        }).catch(function(){ prompt('复制此链接：', url); });
      } else {
        prompt('复制此链接：', url);
      }
    });
  })();
  </script>`;
}

function renderReview({ nav = '', vendorScripts, faviconLinks = '', data, piecesJson, soundsJson, title, scriptTag = '<script>' }) {
  const substitutions = {
    '<!--__FAVICON_LINKS__-->': faviconLinks,
    '<!--__WEB_NAV__-->': nav,
    '<!--__VENDOR_SCRIPTS__-->': vendorScripts,
    '__DATA_JSON__': escapeJsonForScript(data),
    '__PIECES_JSON__': piecesJson,
    '__SOUNDS_JSON__': soundsJson,
    '<script>': scriptTag,
  };
  return getTemplate().replace(/<!--__(?:FAVICON_LINKS|WEB_NAV|VENDOR_SCRIPTS)__-->|__(?:DATA|PIECES|SOUNDS)_JSON__|<script>|<title>[^<]*<\/title>/g,
    (token) => substitutions[token] ?? (title ? `<title>${title}</title>` : token));
}

function renderWebReviewPage(meta, data, nonce, authState, commentaryState = false) {
  const title = `${escapeHtml(meta.white)} vs ${escapeHtml(meta.black)} (${escapeHtml(displayResult(meta.result))}) · 胜率复盘`;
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
  return renderReview({
    title, scriptTag, data,
    faviconLinks: getWebFaviconLinks(),
    nav: buildWebNav(meta, scriptTag, authState),
    vendorScripts: `${scriptTag}window.__SF_LITE__=${escapeJsonForScript(lite)};window.__COMMENTARY_API__=${escapeJsonForScript(commentaryApi)};</script>\n<script${nonceAttr} src="${assetUrl('/assets/vendor/chess-bundle.js')}"></script>`,
    piecesJson: escapeJsonForScript(WEB_PIECES),
    soundsJson: escapeJsonForScript(WEB_SOUNDS),
  });
}

function renderOfflineReviewPage(data) {
  return renderReview({ ...getOfflineAssets(), faviconLinks: getOfflineFaviconLink(), data });
}

function renderStaticPage(filePath) {
  return fs.readFileSync(filePath, 'utf8').replace(/(href|src)="(\/(?:styles\.css|app\.js|archive\.js|favicon\.svg|favicon-32x32\.png|favicon\.ico|apple-touch-icon\.png))"/g,
    (_, attr, url) => `${attr}="${assetUrl(url)}"`);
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
