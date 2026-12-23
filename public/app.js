'use strict';

(function () {
  const i18n = window.ChessI18n;
  const t = (key, vars) => (i18n ? i18n.t(key, vars) : key);
  const displayPlayer = (name) => (i18n ? i18n.displayPlayer(name) : name);

  const form = document.getElementById('analyzeForm');
  const passcodeGroup = document.getElementById('passcodeGroup');
  const passInput = document.getElementById('passcodeInput');
  let analyzeAuthRequired = false;
  const togglePassBtn = document.getElementById('togglePassBtn');
  const rememberPass = document.getElementById('rememberPass');
  const pgnInput = document.getElementById('pgnInput');
  const pgnFile = document.getElementById('pgnFile');
  const pickFileBtn = document.getElementById('pickFileBtn');
  const clearPgnBtn = document.getElementById('clearPgnBtn');
  const dropzone = document.getElementById('dropzone');
  const categorySelect = document.getElementById('categorySelect');
  const tempOnly = document.getElementById('tempOnly');
  const submitBtn = document.getElementById('submitBtn');
  const formError = document.getElementById('formError');
  const progressCard = document.getElementById('progressCard');
  const progressTitle = document.getElementById('progressTitle');
  const progressPct = document.getElementById('progressPct');
  const progressBar = document.getElementById('progressBar');
  const progressDetail = document.getElementById('progressDetail');
  const progressElapsed = document.getElementById('progressElapsed');

  const JOB_KEY = 'chess_active_job';
  let activeJobId = null;
  let elapsedTimer = null;
  let elapsedAnchorPerf = null;
  let submitState = 'idle';
  let lastJobSnapshot = null;
  let lastJoinedExisting = false;
  let lastDuplicateState = null;
  let lastErrorState = null;
  let lastSummaryGames = null;

  function renderSubmitButton() {
    if (submitState === 'submitting') submitBtn.textContent = t('submit_submitting');
    else if (submitState === 'analyzing') submitBtn.textContent = t('submit_analyzing');
    else if (submitState === 'opening') submitBtn.textContent = t('submit_opening');
    else submitBtn.textContent = t('submit_start');
  }

  function renderTogglePassButton() {
    const showing = passInput.type === 'text';
    togglePassBtn.setAttribute('aria-pressed', showing ? 'true' : 'false');
    togglePassBtn.setAttribute('aria-label', showing ? t('passcode_hide_aria') : t('passcode_show_aria'));
    togglePassBtn.textContent = showing ? t('passcode_hide') : t('passcode_show');
  }

  function stopElapsedTimer() {
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
    elapsedAnchorPerf = null;
  }

  function startElapsedTimer(baseElapsedMs) {
    const safeBase = Math.max(0, Number(baseElapsedMs) || 0);
    const nowPerf = performance.now();
    if (elapsedAnchorPerf === null || safeBase > nowPerf - elapsedAnchorPerf) {
      elapsedAnchorPerf = nowPerf - safeBase;
    }
    if (!elapsedTimer) {
      elapsedTimer = setInterval(() => {
        if (elapsedAnchorPerf !== null) {
          progressElapsed.textContent = (Math.max(0, performance.now() - elapsedAnchorPerf) / 1000).toFixed(1) + 's';
        }
      }, 500);
    }
  }

  try {
    const saved = localStorage.getItem('chess_passcode');
    if (saved) passInput.value = saved;
  } catch (e) {}

  togglePassBtn.addEventListener('click', () => {
    const showing = passInput.type === 'text';
    passInput.type = showing ? 'password' : 'text';
    renderTogglePassButton();
  });

  pickFileBtn.addEventListener('click', () => pgnFile.click());
  pgnFile.addEventListener('change', () => {
    const f = pgnFile.files && pgnFile.files[0];
    if (f) readPgnFile(f);
    pgnFile.value = '';
  });

  clearPgnBtn.addEventListener('click', () => {
    pgnInput.value = '';
    hideError();
    pgnInput.focus();
  });

  function readPgnFile(file) {
    if (file.size > 256 * 1024) {
      showErrorKey('err_file_too_large');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      pgnInput.value = String(reader.result || '').trim();
      hideError();
      pgnInput.setAttribute('aria-invalid', 'false');
    };
    reader.onerror = () => showErrorKey('err_file_read');
    reader.readAsText(file, 'utf-8');
  }

  ['dragenter', 'dragover'].forEach((ev) => {
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
    });
  });
  dropzone.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) readPgnFile(f);
  });

  passInput.addEventListener('input', () => {
    passInput.setAttribute('aria-invalid', 'false');
    hideError();
  });
  pgnInput.addEventListener('input', () => {
    pgnInput.setAttribute('aria-invalid', 'false');
    hideError();
  });

  function showError(msg) {
    lastErrorState = { raw: msg };
    formError.textContent = msg;
    formError.hidden = false;
  }

  function showErrorKey(key, vars) {
    lastErrorState = { key, vars };
    formError.textContent = t(key, vars);
    formError.hidden = false;
  }

  function hideError() {
    lastErrorState = null;
    formError.hidden = true;
    formError.textContent = '';
  }

  function updateProgressView(job) {
    lastJobSnapshot = job;
    lastDuplicateState = null;
    progressCard.hidden = false;
    const p = job.progress || {};
    const total = Number(p.total) || 0;
    const done = Number(p.done) || 0;
    const serverElapsedMs = Math.max(0, Number(p.elapsedMs) || 0);
    startElapsedTimer(serverElapsedMs);
    const displayMs = elapsedAnchorPerf !== null ? Math.max(serverElapsedMs, performance.now() - elapsedAnchorPerf) : serverElapsedMs;
    progressElapsed.textContent = (displayMs / 1000).toFixed(1) + 's';

    if (job.status === 'done') {
      progressBar.value = 100;
      progressPct.textContent = '100%';
      progressTitle.textContent = t('progress_done_title');
      progressDetail.textContent = t('progress_redirecting');
      return;
    }
    if (job.status === 'queued') {
      const pos = Math.max(1, Number(job.queuePosition) || 1);
      progressTitle.textContent = pos <= 1
        ? t('progress_queued_next')
        : t('progress_queued_pos', { ahead: pos - 1 });
      progressBar.removeAttribute('value');
      progressPct.textContent = '…';
      progressDetail.textContent = lastJoinedExisting ? t('progress_joined_detail') : t('progress_wait_slot');
      return;
    }
    if (total > 0) {
      const pct = Math.min(100, Math.round((done / total) * 100));
      progressTitle.textContent = t('progress_running_title', { depth: job.depth || 18 });
      progressBar.value = pct;
      progressPct.textContent = pct + '%';
      progressDetail.textContent = t('progress_running_detail', { done, total });
    } else {
      progressTitle.textContent = t('progress_starting_title', { depth: job.depth || 18 });
      progressBar.removeAttribute('value');
      progressPct.textContent = '…';
      progressDetail.textContent = lastJoinedExisting ? t('progress_joined_detail') : t('progress_starting_detail');
    }
  }

  function renderDuplicateCard() {
    if (!lastDuplicateState) return;
    progressCard.hidden = false;
    progressBar.value = 100;
    progressPct.textContent = '100%';
    progressTitle.textContent = lastDuplicateState.message || t('progress_dup_fallback');
    progressDetail.textContent = t('progress_dup_detail');
    progressElapsed.textContent = '0.0s';
  }

  function followJob(jobId) {
    activeJobId = jobId;
    try { sessionStorage.setItem(JOB_KEY, jobId); } catch {}
    submitBtn.disabled = true;
    submitState = 'analyzing';
    renderSubmitButton();
    const jobUrl = '/api/jobs/' + encodeURIComponent(jobId);
    let es;
    let polling = false;

    function finish() {
      stopElapsedTimer();
      es?.close();
      activeJobId = null;
      try { sessionStorage.removeItem(JOB_KEY); } catch {}
    }

    function showJob(job) {
      if (activeJobId !== jobId) return;
      if (job.status === 'done' && job.gameId) {
        finish();
        submitState = 'opening';
        renderSubmitButton();
        updateProgressView(job);
        location.href = '/game/' + encodeURIComponent(job.gameId);
      } else if (job.status === 'error' || job.status === 'done') {
        finish();
        lastJobSnapshot = null;
        lastJoinedExisting = false;
        submitBtn.disabled = false;
        submitState = 'idle';
        renderSubmitButton();
        progressCard.hidden = true;
        if (job.error) showError(job.error);
        else if (job.errorKey) showErrorKey(job.errorKey);
        else showErrorKey('err_open_review');
      } else {
        hideError();
        updateProgressView(job);
      }
    }

    async function pollJob() {
      if (activeJobId !== jobId) return;
      try {
        const resp = await fetch(jobUrl, {
          headers: { 'X-Lang': i18n ? i18n.getLang() : 'zh' },
          signal: AbortSignal.timeout?.(10_000),
        });
        if (resp.status === 404) {
          showJob({ status: 'error', errorKey: 'err_job_missing' });
        } else if (resp.ok) {
          showJob(await resp.json());
        } else {
          throw new Error('HTTP ' + resp.status);
        }
      } catch {
        if (activeJobId === jobId) showErrorKey('err_stream_lost');
      }
      if (activeJobId === jobId) setTimeout(pollJob, 2000);
    }

    function fallback() {
      if (polling || activeJobId !== jobId) return;
      polling = true;
      es?.close();
      pollJob();
    }

    try {
      es = new EventSource(jobUrl + '/stream');
      for (const eventName of ['progress', 'done', 'job_error']) {
        es.addEventListener(eventName, (ev) => {
          try { showJob(JSON.parse(ev.data)); } catch { fallback(); }
        });
      }
      es.addEventListener('error', fallback);
    } catch {
      fallback();
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitBtn.disabled) return;
    hideError();

    const passcode = passInput.value.trim();
    const pgn = pgnInput.value.trim();

    if (analyzeAuthRequired && !passcode) {
      passInput.setAttribute('aria-invalid', 'true');
      showErrorKey('err_passcode_required');
      passInput.focus();
      return;
    }
    if (!pgn) {
      pgnInput.setAttribute('aria-invalid', 'true');
      showErrorKey('err_pgn_required');
      pgnInput.focus();
      return;
    }

    const depthEl = form.querySelector('input[name="depth"]:checked');
    const depth = depthEl ? Number(depthEl.value) : 18;
    const category = categorySelect ? categorySelect.value : 'auto';
    const archived = !tempOnly.checked;
    const lang = i18n ? i18n.getLang() : 'zh';

    submitBtn.disabled = true;
    submitState = 'submitting';
    renderSubmitButton();

    try {
      const payload = { pgn, depth, category, saveToArchive: archived, lang };
      if (analyzeAuthRequired) payload.passcode = passcode;
      const resp = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Lang': lang },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        submitBtn.disabled = false;
        submitState = 'idle';
        renderSubmitButton();
        if (resp.status === 401) {
          passInput.setAttribute('aria-invalid', 'true');
          passInput.focus();
        }
        if (data.error) showError(data.error);
        else showErrorKey('err_submit_http', { status: resp.status });
        return;
      }

      try {
        if (analyzeAuthRequired && rememberPass.checked && data.rememberPasscode) localStorage.setItem('chess_passcode', passcode);
        else localStorage.removeItem('chess_passcode');
      } catch (err) {}

      if (data.duplicate && data.gameId) {
        lastJobSnapshot = null;
        lastDuplicateState = { message: data.message || '' };
        renderDuplicateCard();
        submitState = 'opening';
        renderSubmitButton();
        setTimeout(() => {
          location.href = `/game/${encodeURIComponent(data.gameId)}`;
        }, 600);
        return;
      }

      lastJoinedExisting = Boolean(data.joinedExisting);
      submitState = 'analyzing';
      renderSubmitButton();
      updateProgressView({
        status: data.status,
        queuePosition: data.queuePosition,
        depth,
        progress: { done: 0, total: 0, elapsedMs: 0 },
      });
      followJob(data.jobId);
    } catch (err) {
      submitBtn.disabled = false;
      submitState = 'idle';
      renderSubmitButton();
      showErrorKey('err_network');
    }
  });

  function renderRecentGames() {
    const recentEl = document.getElementById('recentList');
    if (!recentEl || lastSummaryGames === null) return;
    recentEl.textContent = '';
    const games = lastSummaryGames.slice(0, 10);
    if (!games.length) {
      const empty = document.createElement('div');
      empty.className = 'dim';
      empty.textContent = t('recent_empty');
      recentEl.appendChild(empty);
      return;
    }
    for (const g of games) {
      const a = document.createElement('a');
      a.className = 'recent-link';
      a.href = `/game/${encodeURIComponent(g.id)}`;
      const uploadedFull = (i18n && i18n.formatLocalDateTime)
        ? i18n.formatLocalDateTime(g.createdAt, g.uploadedAt || '')
        : (g.uploadedAt || '');
      const playedFull = (i18n && i18n.formatLocalDateTime)
        ? i18n.formatLocalDateTime(g.playedAt, g.dateTime || g.date || '')
        : (g.dateTime || g.date || '');
      a.title = t('recent_time_title', {
        uploaded: uploadedFull || t('unknown_date'),
        played: playedFull || t('unknown_date'),
      });
      const title = document.createElement('span');
      title.textContent = `${displayPlayer(g.white)} vs ${displayPlayer(g.black)}`;
      const right = document.createElement('span');
      right.className = 'muted num';
      const upShort = (uploadedFull || playedFull).slice(5);
      right.textContent = upShort
        ? `${g.resultDisplay || g.result} · ${t('uploaded_short', { time: upShort })}`
        : (g.resultDisplay || g.result);
      a.appendChild(title);
      a.appendChild(right);
      recentEl.appendChild(a);
    }
  }

  async function loadSummary() {
    try {
      const resp = await fetch('/api/games');
      if (!resp.ok) return;
      const data = await resp.json();
      analyzeAuthRequired = Boolean(data.auth && data.auth.analyzeRequired);
      if (passcodeGroup) passcodeGroup.hidden = !analyzeAuthRequired;
      passInput.required = analyzeAuthRequired;
      if (!analyzeAuthRequired) {
        try { localStorage.removeItem('chess_passcode'); } catch (e) {}
      }
      const counts = data.counts || {};
      const set = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = String(val ?? 0);
      };
      set('navArchiveCount', counts.all || 0);
      set('archiveTotalCount', counts.all || 0);

      lastSummaryGames = Array.isArray(data.games) ? data.games : [];
      renderRecentGames();
    } catch (e) {}
  }

  if (i18n) {
    i18n.onChange(() => {
      renderTogglePassButton();
      renderSubmitButton();
      renderRecentGames();
      if (lastDuplicateState) renderDuplicateCard();
      else if (lastJobSnapshot && !progressCard.hidden) updateProgressView(lastJobSnapshot);
      if (lastErrorState && lastErrorState.key) {
        formError.textContent = t(lastErrorState.key, lastErrorState.vars);
      }
    });
  }

  renderTogglePassButton();
  renderSubmitButton();
  let savedJob;
  try { savedJob = sessionStorage.getItem(JOB_KEY); } catch {}
  if (savedJob) followJob(savedJob);
  loadSummary();
})();
