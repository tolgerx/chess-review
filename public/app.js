'use strict';

(function () {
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
  const tempOnly = document.getElementById('tempOnly');
  const archiveCatWrap = document.getElementById('archiveCatWrap');
  const categorySelect = document.getElementById('categorySelect');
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

  // Restore saved passcode
  try {
    const saved = localStorage.getItem('chess_passcode');
    if (saved) passInput.value = saved;
  } catch (e) {}

  togglePassBtn.addEventListener('click', () => {
    const showing = passInput.type === 'text';
    passInput.type = showing ? 'password' : 'text';
    togglePassBtn.setAttribute('aria-pressed', showing ? 'false' : 'true');
    togglePassBtn.setAttribute('aria-label', showing ? '显示口令' : '隐藏口令');
    togglePassBtn.textContent = showing ? '显示' : '隐藏';
  });

  tempOnly.addEventListener('change', () => {
    archiveCatWrap.hidden = tempOnly.checked;
  });

  // File picker & drag-and-drop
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
      showError('文件过大（上限 256 KB）');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      pgnInput.value = String(reader.result || '').trim();
      hideError();
      pgnInput.setAttribute('aria-invalid', 'false');
    };
    reader.onerror = () => showError('读取文件失败');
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

  // Clear error state on input
  passInput.addEventListener('input', () => {
    passInput.setAttribute('aria-invalid', 'false');
    hideError();
  });
  pgnInput.addEventListener('input', () => {
    pgnInput.setAttribute('aria-invalid', 'false');
    hideError();
  });

  function showError(msg) {
    formError.textContent = msg;
    formError.hidden = false;
  }

  function hideError() {
    formError.hidden = true;
    formError.textContent = '';
  }

  function updateProgressView(job) {
    progressCard.hidden = false;
    const p = job.progress || {};
    const total = Number(p.total) || 0;
    const done = Number(p.done) || 0;
    const elapsedSec = ((Number(p.elapsedMs) || 0) / 1000).toFixed(1) + 's';
    progressElapsed.textContent = elapsedSec;

    if (job.status === 'queued') {
      progressTitle.textContent = `排队中（前方还有 ${Math.max(0, (job.queuePosition || 1) - 1)} 个任务）`;
      progressBar.removeAttribute('value');
      progressPct.textContent = '…';
      progressDetail.textContent = '等待服务器释放 Stockfish 引擎';
      return;
    }
    if (total > 0) {
      const pct = Math.min(100, Math.round((done / total) * 100));
      progressTitle.textContent = `Stockfish 19 分析中（深度 d${job.depth}）`;
      progressBar.value = pct;
      progressPct.textContent = pct + '%';
      progressDetail.textContent = `已完成 ${done} / ${total} 个局面`;
    } else {
      progressTitle.textContent = `正在启动 Stockfish 19（深度 d${job.depth}）…`;
      progressBar.removeAttribute('value');
      progressPct.textContent = '…';
      progressDetail.textContent = '加载引擎与初始化局面';
    }
  }

  function followJob(jobId) {
    activeJobId = jobId;
    try { sessionStorage.setItem(JOB_KEY, jobId); } catch {}
    submitBtn.disabled = true;
    submitBtn.textContent = '引擎分析中…';
    const jobUrl = '/api/jobs/' + encodeURIComponent(jobId);
    let es;
    let polling = false;

    function finish() {
      es?.close();
      activeJobId = null;
      try { sessionStorage.removeItem(JOB_KEY); } catch {}
    }

    function showJob(job) {
      if (activeJobId !== jobId) return;
      if (job.status === 'done' && job.gameId) {
        finish();
        progressBar.value = 100;
        progressPct.textContent = '100%';
        progressTitle.textContent = '分析完成，正在打开复盘页…';
        progressDetail.textContent = '跳转中';
        location.href = '/game/' + encodeURIComponent(job.gameId);
      } else if (job.status === 'error' || job.status === 'done') {
        finish();
        submitBtn.disabled = false;
        submitBtn.textContent = '开始 Stockfish 19 分析';
        progressCard.hidden = true;
        showError(job.error || '无法打开复盘页');
      } else {
        hideError();
        updateProgressView(job);
      }
    }

    async function pollJob() {
      if (activeJobId !== jobId) return;
      try {
        const resp = await fetch(jobUrl, { signal: AbortSignal.timeout?.(10_000) });
        if (resp.status === 404) {
          showJob({ status: 'error', error: '任务不存在或已过期' });
        } else if (resp.ok) {
          showJob(await resp.json());
        } else {
          throw new Error('HTTP ' + resp.status);
        }
      } catch {
        if (activeJobId === jobId) showError('进度连接中断，正在重试…');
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
      showError('请输入分析口令');
      passInput.focus();
      return;
    }
    if (!pgn) {
      pgnInput.setAttribute('aria-invalid', 'true');
      showError('请粘贴 PGN 棋谱或选择 .pgn 文件');
      pgnInput.focus();
      return;
    }

    const depthChecked = form.querySelector('input[name="depth"]:checked');
    const depth = depthChecked ? Number(depthChecked.value) : 18;
    const archived = !tempOnly.checked;
    const category = tempOnly.checked ? 'auto' : (categorySelect.value || 'auto');

    submitBtn.disabled = true;
    submitBtn.textContent = '正在提交任务…';

    try {
      const payload = { pgn, depth, saveToArchive: archived, category };
      if (analyzeAuthRequired) payload.passcode = passcode;
      const resp = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        submitBtn.disabled = false;
        submitBtn.textContent = '开始 Stockfish 19 分析';
        if (resp.status === 401) {
          passInput.setAttribute('aria-invalid', 'true');
          passInput.focus();
        }
        showError(data.error || `提交失败（HTTP ${resp.status}）`);
        return;
      }

      try {
        if (analyzeAuthRequired && rememberPass.checked && data.rememberPasscode) localStorage.setItem('chess_passcode', passcode);
        else localStorage.removeItem('chess_passcode');
      } catch (err) {}

      if (data.duplicate && data.gameId) {
        progressCard.hidden = false;
        progressBar.value = 100;
        progressPct.textContent = '100%';
        progressTitle.textContent = data.message || '档案中已存在相同对局，正在打开…';
        progressDetail.textContent = '免重复计算，直接跳转';
        progressElapsed.textContent = '0.0s';
        submitBtn.textContent = '正在打开复盘…';
        setTimeout(() => {
          location.href = `/game/${encodeURIComponent(data.gameId)}`;
        }, 600);
        return;
      }

      submitBtn.textContent = '引擎分析中…';
      updateProgressView({
        status: data.status,
        queuePosition: data.queuePosition,
        depth,
        progress: { done: 0, total: 0, elapsedMs: 0 },
      });
      if (data.joinedExisting) {
        progressDetail.textContent = '已有相同对局正在分析，已同步实时进度';
      }
      followJob(data.jobId);
    } catch (err) {
      submitBtn.disabled = false;
      submitBtn.textContent = '开始 Stockfish 19 分析';
      showError('网络错误，无法连接服务器');
    }
  });

  // Load archive summary counts & recent games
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
      set('countMatch', counts.match || 0);
      set('countStudy', counts.study || 0);
      set('countBot', counts.bot || 0);
      set('countOther', counts.other || 0);

      const recentEl = document.getElementById('recentList');
      recentEl.textContent = '';
      const games = (data.games || []).slice(0, 4);
      if (!games.length) {
        const empty = document.createElement('div');
        empty.className = 'dim';
        empty.textContent = '暂无收录对局';
        recentEl.appendChild(empty);
        return;
      }
      for (const g of games) {
        const a = document.createElement('a');
        a.className = 'recent-link';
        a.href = `/game/${encodeURIComponent(g.id)}`;
        const title = document.createElement('span');
        title.textContent = `${g.white} vs ${g.black}`;
        const right = document.createElement('span');
        right.className = 'muted num';
        right.textContent = `${g.resultDisplay || g.result} · ${(g.dateTime || g.date || '').slice(5)}`;
        a.appendChild(title);
        a.appendChild(right);
        recentEl.appendChild(a);
      }
    } catch (e) {}
  }

  let savedJob;
  try { savedJob = sessionStorage.getItem(JOB_KEY); } catch {}
  if (savedJob) followJob(savedJob);
  loadSummary();
})();
