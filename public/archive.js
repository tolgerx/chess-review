'use strict';

(function () {
  const i18n = window.ChessI18n;
  const t = (key, vars) => (i18n ? i18n.t(key, vars) : key);
  const categoryLabel = (cat) => (i18n ? i18n.categoryLabel(cat) : (cat.label || cat.id));
  const displayPlayer = (name) => (i18n ? i18n.displayPlayer(name) : name);
  const formatTermination = (raw) => (i18n && i18n.formatTermination ? i18n.formatTermination(raw) : raw);
  const formatLocalDateTime = (iso, fallback) => (i18n && i18n.formatLocalDateTime ? i18n.formatLocalDateTime(iso, fallback) : String(fallback || ''));
  const parseTimeControlBadge = (raw) => (i18n && i18n.parseTimeControlBadge ? i18n.parseTimeControlBadge(raw) : null);
  const createTimeControlBadge = (raw) => (i18n && i18n.createTimeControlBadge ? i18n.createTimeControlBadge(raw) : null);

  const tabsEl = document.getElementById('categoryTabs');
  const gamesListEl = document.getElementById('gamesList');
  const searchForm = document.getElementById('searchForm');
  const searchInput = document.getElementById('searchInput');
  const navCountEl = document.getElementById('navArchiveCount');
  const adminToggleBtn = document.getElementById('adminToggleBtn');
  const adminDlg = document.getElementById('adminDlg');
  const adminDlgForm = document.getElementById('adminDlgForm');
  const adminPassInput = document.getElementById('adminPassInput');
  const adminErr = document.getElementById('adminErr');
  const adminCancelBtn = document.getElementById('adminCancelBtn');
  const adminUnlockBtn = document.getElementById('adminUnlockBtn');

  let archiveData = { categories: [], counts: {}, games: [] };
  let activeCat = new URLSearchParams(location.search).get('cat') || 'all';
  let queryText = '';
  let adminMode = false;
  let adminPasscode = '';
  let adminAuthRequired = false;
  let adminVerification = null;
  let loadRequest = 0;
  let loadFailed = false;
  let loaded = false;
  const tabButtons = new Map();

  let searchDebounce = null;
  searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    clearTimeout(searchDebounce);
    queryText = searchInput.value.trim().toLowerCase();
    renderGames();
  });
  searchInput.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      queryText = searchInput.value.trim().toLowerCase();
      renderGames();
    }, 150);
  });

  function bindTabButton(button, catId) {
    button.addEventListener('click', () => {
      activeCat = catId;
      const url = new URL(location.href);
      url.searchParams.set('cat', activeCat);
      history.replaceState(null, '', url.toString());
      renderTabs();
      renderGames();
    });
  }

  function hydrateInitialTabs() {
    const existing = tabsEl.querySelectorAll('button[data-cat]');
    for (const button of existing) {
      const id = button.dataset.cat;
      const labelEl = button.querySelector('.tab-label');
      const count = button.querySelector('.tab-count');
      if (!id || !labelEl || !count) continue;
      bindTabButton(button, id);
      tabButtons.set(id, { button, labelEl, count });
    }
    if (tabButtons.size && !tabButtons.has(activeCat)) {
      activeCat = 'all';
    }
    for (const [id, controls] of tabButtons) {
      controls.button.setAttribute('aria-selected', String(id === activeCat));
    }
  }

  function renderTabs() {
    const counts = archiveData.counts || {};
    const orderedCats = [{ id: 'all', label: t('cat_all_label'), count: counts.all || 0 }];

    for (const c of archiveData.categories || []) {
      orderedCats.push({ id: c.id, label: categoryLabel(c), count: counts[c.id] || 0 });
    }

    if (!orderedCats.some((c) => c.id === activeCat)) {
      activeCat = 'all';
    }

    const activeIds = new Set();
    for (const tab of orderedCats) {
      activeIds.add(tab.id);
      let controls = tabButtons.get(tab.id);
      if (!controls) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tab-btn';
        button.dataset.cat = tab.id;
        button.setAttribute('role', 'tab');
        const labelEl = document.createElement('span');
        labelEl.className = 'tab-label';
        labelEl.textContent = tab.label;
        const count = document.createElement('span');
        count.className = 'tab-count';
        button.append(labelEl, count);
        bindTabButton(button, tab.id);
        tabsEl.appendChild(button);
        controls = { button, labelEl, count };
        tabButtons.set(tab.id, controls);
      }
      controls.button.hidden = false;
      controls.button.setAttribute('aria-selected', String(tab.id === activeCat));
      controls.labelEl.textContent = tab.label;
      controls.count.textContent = String(tab.count);
    }
    for (const [id, controls] of tabButtons) {
      if (!activeIds.has(id)) controls.button.hidden = true;
    }
  }

  function resultBadgeClass(result) {
    if (result === '1-0') return 'res-badge w';
    if (result === '0-1') return 'res-badge b';
    return 'res-badge d';
  }

  function renderAdminToggleLabel() {
    adminToggleBtn.textContent = adminMode ? t('admin_exit') : t('admin_manage');
  }

  function renderGames() {
    gamesListEl.textContent = '';

    const games = (archiveData.games || []).filter((g) => {
      if (activeCat !== 'all' && g.category !== activeCat) return false;
      if (!queryText) return true;
      const tc = parseTimeControlBadge(g.timeControl);
      const localUploaded = formatLocalDateTime(g.createdAt, g.uploadedAt || '');
      const localPlayed = formatLocalDateTime(g.playedAt, g.dateTime || g.date || '');
      const hay = [
        g.white, g.black, g.date, g.dateTime, g.uploadedAt, localUploaded, localPlayed, g.result, g.resultDisplay,
        g.eco, g.termination, g.event,
        tc ? tc.kind : '', tc ? tc.display : '', tc ? tc.label : '',
      ].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(queryText);
    });

    if (!games.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = queryText ? t('archive_empty_filter') : t('archive_empty_dir');
      gamesListEl.appendChild(empty);
      return;
    }

    for (const g of games) {
      const row = document.createElement('article');
      row.className = 'game-row';

      const dateEl = document.createElement('div');
      dateEl.className = 'game-date';
      const upEl = document.createElement('span');
      upEl.className = 'date-uploaded';
      upEl.textContent = t('uploaded_short', { time: formatLocalDateTime(g.createdAt, g.uploadedAt || '') || t('unknown_date') });
      const playedEl = document.createElement('span');
      playedEl.className = 'date-played';
      playedEl.textContent = t('played_short', { time: formatLocalDateTime(g.playedAt, g.dateTime || g.date || '') || t('unknown_date') });
      dateEl.appendChild(upEl);
      dateEl.appendChild(playedEl);
      row.appendChild(dateEl);

      const mainEl = document.createElement('div');
      mainEl.className = 'game-main';

      const playersLink = document.createElement('a');
      playersLink.className = 'game-players';
      playersLink.href = `/game/${encodeURIComponent(g.id)}`;

      const wDot = document.createElement('span');
      wDot.className = 'dot-w';
      playersLink.appendChild(wDot);
      playersLink.appendChild(document.createTextNode(displayPlayer(g.white)));
      if (g.whiteElo) {
        const wElo = document.createElement('span');
        wElo.className = 'elo-pill num';
        wElo.textContent = g.whiteElo;
        playersLink.appendChild(wElo);
      }

      const vs = document.createElement('span');
      vs.className = 'muted';
      vs.style.fontWeight = '500';
      vs.style.fontSize = '13px';
      vs.textContent = 'vs';
      playersLink.appendChild(vs);

      playersLink.appendChild(document.createTextNode(displayPlayer(g.black)));
      if (g.blackElo) {
        const bElo = document.createElement('span');
        bElo.className = 'elo-pill num';
        bElo.textContent = g.blackElo;
        playersLink.appendChild(bElo);
      }
      mainEl.appendChild(playersLink);

      const subEl = document.createElement('div');
      subEl.className = 'game-sub';
      const bits = [t('moves_count', { n: g.movesCount || Math.ceil((g.plies || 0) / 2) })];
      if (g.eco) bits.push(t('eco_tag', { eco: g.eco }));
      if (g.whiteAccuracy !== null && g.blackAccuracy !== null) {
        bits.push(t('accuracy_summary', { w: g.whiteAccuracy, b: g.blackAccuracy }));
      }
      if (g.termination) bits.push(formatTermination(g.termination));
      const tcBadge = createTimeControlBadge(g.timeControl);
      if (tcBadge) {
        subEl.appendChild(tcBadge);
        const textSpan = document.createElement('span');
        textSpan.textContent = bits.join(' · ');
        subEl.appendChild(textSpan);
      } else {
        subEl.textContent = bits.join(' · ');
      }
      mainEl.appendChild(subEl);
      row.appendChild(mainEl);

      const resEl = document.createElement('span');
      resEl.className = resultBadgeClass(g.result);
      resEl.textContent = g.resultDisplay || g.result;
      row.appendChild(resEl);

      const actionsEl = document.createElement('div');
      actionsEl.className = 'game-actions';

      const openBtn = document.createElement('a');
      openBtn.className = 'ghost-btn sm';
      openBtn.href = `/game/${encodeURIComponent(g.id)}`;
      openBtn.textContent = t('action_review');
      actionsEl.appendChild(openBtn);

      const dlBtn = document.createElement('a');
      dlBtn.className = 'ghost-btn sm';
      dlBtn.href = `/api/games/${encodeURIComponent(g.id)}/download`;
      dlBtn.textContent = t('download_btn');
      actionsEl.appendChild(dlBtn);
      row.appendChild(actionsEl);

      if (adminMode) {
        const adminRow = document.createElement('div');
        adminRow.className = 'admin-controls';

        const sel = document.createElement('select');
        for (const c of archiveData.categories || []) {
          const opt = document.createElement('option');
          opt.value = c.id;
          opt.textContent = categoryLabel(c);
          if (c.id === g.category) opt.selected = true;
          sel.appendChild(opt);
        }
        adminRow.appendChild(sel);

        const moveBtn = document.createElement('button');
        moveBtn.type = 'button';
        moveBtn.className = 'ghost-btn sm';
        moveBtn.textContent = t('admin_move');
        moveBtn.addEventListener('click', () => moveGame(g.id, sel.value));
        adminRow.appendChild(moveBtn);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'danger-btn';
        delBtn.textContent = t('admin_delete');
        delBtn.addEventListener('click', () => removeGame(g));
        adminRow.appendChild(delBtn);

        row.appendChild(adminRow);
      }

      gamesListEl.appendChild(row);
    }
  }

  async function moveGame(id, category) {
    const lang = i18n ? i18n.getLang() : 'zh';
    try {
      const resp = await fetch(`/api/games/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Lang': lang },
        body: JSON.stringify({ passcode: adminPasscode, category, lang }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        alert(data.error || t('admin_update_failed'));
        return;
      }
      await loadGames();
    } catch (e) {
      alert(t('err_network'));
    }
  }

  async function removeGame(game) {
    const dateStr = formatLocalDateTime(game.playedAt, game.dateTime || game.date || '') || t('unknown_date');
    if (!confirm(t('admin_confirm_delete', {
      date: dateStr,
      white: displayPlayer(game.white),
      black: displayPlayer(game.black),
    }))) return;
    const lang = i18n ? i18n.getLang() : 'zh';
    try {
      const resp = await fetch(`/api/games/${encodeURIComponent(game.id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', 'X-Lang': lang },
        body: JSON.stringify({ passcode: adminPasscode, lang }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        alert(data.error || t('admin_delete_failed'));
        return;
      }
      await loadGames();
    } catch (e) {
      alert(t('err_network'));
    }
  }

  function resetAdminVerification() {
    if (adminVerification) {
      adminVerification.abort();
      adminVerification = null;
    }
    adminUnlockBtn.disabled = false;
  }

  adminDlg.addEventListener('close', resetAdminVerification);
  adminCancelBtn.addEventListener('click', () => adminDlg.close());

  adminToggleBtn.addEventListener('click', () => {
    if (adminMode) {
      adminMode = false;
      adminPasscode = '';
      renderAdminToggleLabel();
      renderGames();
      return;
    }
    if (!adminAuthRequired) {
      adminMode = true;
      adminPasscode = '';
      renderAdminToggleLabel();
      renderGames();
      return;
    }
    adminErr.hidden = true;
    adminPassInput.value = '';
    if (typeof adminDlg.showModal === 'function') adminDlg.showModal();
  });

  adminDlgForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = adminPassInput.value.trim();
    if (!code) {
      adminErr.textContent = t('admin_pass_required');
      adminErr.hidden = false;
      return;
    }
    resetAdminVerification();
    const controller = new AbortController();
    adminVerification = controller;
    adminUnlockBtn.disabled = true;
    adminErr.hidden = true;
    const lang = i18n ? i18n.getLang() : 'zh';
    try {
      const resp = await fetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Lang': lang },
        body: JSON.stringify({ scope: 'admin', passcode: code, lang }),
        signal: controller.signal,
      });
      const data = await resp.json().catch(() => ({}));
      if (controller.signal.aborted || adminVerification !== controller) return;
      adminUnlockBtn.disabled = false;
      if (!resp.ok) {
        adminErr.textContent = data.error || t('admin_invalid_pass');
        adminErr.hidden = false;
        return;
      }
      adminPasscode = code;
      adminMode = true;
      adminPassInput.value = '';
      renderAdminToggleLabel();
      adminDlg.close();
      renderGames();
    } catch (err) {
      if (controller.signal.aborted || adminVerification !== controller) return;
      adminUnlockBtn.disabled = false;
      adminErr.textContent = t('err_network');
      adminErr.hidden = false;
    }
  });

  function renderLoadError() {
    gamesListEl.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = t('archive_load_err');
    gamesListEl.appendChild(empty);
  }

  async function loadGames() {
    const reqId = ++loadRequest;
    try {
      const resp = await fetch('/api/games');
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      if (reqId !== loadRequest) return;
      archiveData = data;
      loaded = true;
      loadFailed = false;
      adminAuthRequired = Boolean(archiveData.auth && archiveData.auth.adminRequired);
      navCountEl.textContent = String((archiveData.counts && archiveData.counts.all) || 0);
      renderTabs();
      renderGames();
    } catch (err) {
      if (reqId !== loadRequest) return;
      loadFailed = true;
      renderLoadError();
    }
  }

  if (i18n) {
    i18n.onChange(() => {
      renderAdminToggleLabel();
      if (loaded) {
        renderTabs();
        renderGames();
      } else if (loadFailed) {
        renderLoadError();
      }
    });
  }

  hydrateInitialTabs();
  renderAdminToggleLabel();
  loadGames();
})();
