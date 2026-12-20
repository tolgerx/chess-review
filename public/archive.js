'use strict';

(function () {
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
  const tabButtons = new Map();

  searchForm.addEventListener('submit', (e) => e.preventDefault());
  searchInput.addEventListener('input', () => {
    queryText = searchInput.value.trim().toLowerCase();
    renderGames();
  });

  function renderTabs() {
    const counts = archiveData.counts || {};
    const orderedCats = [{ id: 'all', label: '全部对局', count: counts.all || 0 }];

    for (const c of archiveData.categories || []) {
      orderedCats.push({ id: c.id, label: c.label, count: counts[c.id] || 0 });
    }

    if (!orderedCats.some((c) => c.id === activeCat)) {
      activeCat = 'all';
    }

    for (const tab of orderedCats) {
      let controls = tabButtons.get(tab.id);
      if (!controls) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tab-btn';
        button.setAttribute('role', 'tab');
        const label = document.createTextNode(tab.label);
        const count = document.createElement('span');
        count.className = 'tab-count';
        button.append(label, count);
        button.addEventListener('click', () => {
          activeCat = tab.id;
          const url = new URL(location.href);
          url.searchParams.set('cat', activeCat);
          history.replaceState(null, '', url.toString());
          renderTabs();
          renderGames();
        });
        tabsEl.appendChild(button);
        controls = { button, label, count };
        tabButtons.set(tab.id, controls);
      }
      controls.button.setAttribute('aria-selected', String(tab.id === activeCat));
      controls.label.data = tab.label;
      controls.count.textContent = String(tab.count);
    }
  }

  function resultBadgeClass(result) {
    if (result === '1-0') return 'res-badge w';
    if (result === '0-1') return 'res-badge b';
    return 'res-badge d';
  }

  function renderGames() {
    gamesListEl.textContent = '';

    const games = (archiveData.games || []).filter((g) => {
      if (activeCat !== 'all' && g.category !== activeCat) return false;
      if (!queryText) return true;
      const hay = [
        g.white, g.black, g.date, g.dateTime, g.result, g.resultDisplay,
        g.eco, g.termination, g.event,
      ].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(queryText);
    });

    if (!games.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = queryText ? '没有匹配筛选条件的对局。' : '当前目录暂无对局。';
      gamesListEl.appendChild(empty);
      return;
    }

    for (const g of games) {
      const row = document.createElement('article');
      row.className = 'game-row';

      const dateEl = document.createElement('div');
      dateEl.className = 'game-date';
      dateEl.textContent = g.dateTime || g.date || '未知时间';
      row.appendChild(dateEl);

      const mainEl = document.createElement('div');
      mainEl.className = 'game-main';

      const playersLink = document.createElement('a');
      playersLink.className = 'game-players';
      playersLink.href = `/game/${encodeURIComponent(g.id)}`;

      const wDot = document.createElement('span');
      wDot.className = 'dot-w';
      playersLink.appendChild(wDot);
      playersLink.appendChild(document.createTextNode(g.white));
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

      playersLink.appendChild(document.createTextNode(g.black));
      if (g.blackElo) {
        const bElo = document.createElement('span');
        bElo.className = 'elo-pill num';
        bElo.textContent = g.blackElo;
        playersLink.appendChild(bElo);
      }
      mainEl.appendChild(playersLink);

      const subEl = document.createElement('div');
      subEl.className = 'game-sub';
      const bits = [`${g.movesCount || Math.ceil((g.plies || 0) / 2)} 回合`];
      if (g.eco) bits.push(`开局 ${g.eco}`);
      if (g.whiteAccuracy !== null && g.blackAccuracy !== null) {
        bits.push(`估算准确率 白 ${g.whiteAccuracy}% / 黑 ${g.blackAccuracy}%`);
      }
      if (g.termination) bits.push(g.termination);
      subEl.textContent = bits.join(' · ');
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
      openBtn.textContent = '复盘';
      actionsEl.appendChild(openBtn);

      const dlBtn = document.createElement('a');
      dlBtn.className = 'ghost-btn sm';
      dlBtn.href = `/api/games/${encodeURIComponent(g.id)}/download`;
      dlBtn.setAttribute('download', '');
      dlBtn.textContent = '下载';
      actionsEl.appendChild(dlBtn);
      row.appendChild(actionsEl);

      if (adminMode) {
        const adminRow = document.createElement('div');
        adminRow.className = 'admin-controls';

        const catLabel = document.createElement('span');
        catLabel.className = 'muted';
        catLabel.style.fontSize = '12.5px';
        catLabel.textContent = '目录：';
        adminRow.appendChild(catLabel);

        const sel = document.createElement('select');
        for (const c of archiveData.categories || []) {
          const opt = document.createElement('option');
          opt.value = c.id;
          opt.textContent = c.label;
          if (c.id === g.category) opt.selected = true;
          sel.appendChild(opt);
        }
        adminRow.appendChild(sel);

        const moveBtn = document.createElement('button');
        moveBtn.type = 'button';
        moveBtn.className = 'ghost-btn sm';
        moveBtn.textContent = '移动';
        moveBtn.addEventListener('click', () => moveGame(g.id, sel.value));
        adminRow.appendChild(moveBtn);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'danger-btn';
        delBtn.textContent = '删除';
        delBtn.addEventListener('click', () => removeGame(g));
        adminRow.appendChild(delBtn);

        row.appendChild(adminRow);
      }

      gamesListEl.appendChild(row);
    }
  }

  async function moveGame(id, category) {
    try {
      const resp = await fetch(`/api/games/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: adminPasscode, category }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        alert(data.error || '更新失败');
        return;
      }
      await loadGames();
    } catch (e) {
      alert('网络错误');
    }
  }

  async function removeGame(game) {
    if (!confirm(`确定永久删除「${game.dateTime || game.date} ${game.white} vs ${game.black}」吗？`)) return;
    try {
      const resp = await fetch(`/api/games/${encodeURIComponent(game.id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: adminPasscode }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        alert(data.error || '删除失败');
        return;
      }
      await loadGames();
    } catch (e) {
      alert('网络错误');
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
      adminToggleBtn.textContent = '管理档案';
      renderGames();
      return;
    }
    if (!adminAuthRequired) {
      adminMode = true;
      adminPasscode = '';
      adminToggleBtn.textContent = '退出管理';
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
      adminErr.textContent = '请输入口令';
      adminErr.hidden = false;
      return;
    }
    resetAdminVerification();
    const controller = new AbortController();
    adminVerification = controller;
    adminUnlockBtn.disabled = true;
    adminErr.hidden = true;
    try {
      const resp = await fetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'admin', passcode: code }),
        signal: controller.signal,
      });
      const data = await resp.json().catch(() => ({}));
      if (controller.signal.aborted || adminVerification !== controller) return;
      adminUnlockBtn.disabled = false;
      if (!resp.ok) {
        adminErr.textContent = data.error || '口令错误';
        adminErr.hidden = false;
        return;
      }
      adminPasscode = code;
      adminMode = true;
      adminPassInput.value = '';
      adminToggleBtn.textContent = '退出管理';
      adminDlg.close();
      renderGames();
    } catch (err) {
      if (controller.signal.aborted || adminVerification !== controller) return;
      adminUnlockBtn.disabled = false;
      adminErr.textContent = '网络错误';
      adminErr.hidden = false;
    }
  });

  async function loadGames() {
    const reqId = ++loadRequest;
    try {
      const resp = await fetch('/api/games');
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      if (reqId !== loadRequest) return;
      archiveData = data;
      adminAuthRequired = Boolean(archiveData.auth && archiveData.auth.adminRequired);
      navCountEl.textContent = String((archiveData.counts && archiveData.counts.all) || 0);
      renderTabs();
      renderGames();
    } catch (err) {
      if (reqId !== loadRequest) return;
      gamesListEl.textContent = '';
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = '加载历史对局失败，请刷新重试。';
      gamesListEl.appendChild(empty);
    }
  }

  loadGames();
})();
