'use strict';

(function () {
  var EXPECTED_WASM_BYTES = 1845971;
  var STALL_MS = 25000;
  var PROGRESS_THROTTLE_MS = 120;
  var queued = [];
  var started = false;

  self.onmessage = function (ev) {
    queued.push(ev.data);
  };

  self.addEventListener('unhandledrejection', function (ev) {
    var reason = ev && ev.reason;
    var msg = reason && reason.message ? reason.message : String(reason || 'Unhandled rejection');
    postError(msg);
  });

  function postError(msg) {
    try {
      self.postMessage('__sf_error ' + String(msg || 'Unknown error'));
    } catch (e) {}
  }

  function postStatus(msg) {
    try {
      self.postMessage('__sf_status ' + String(msg));
    } catch (e) {}
  }

  function postProgress(loaded, total) {
    try {
      self.postMessage('__sf_progress ' + loaded + ' ' + total);
    } catch (e) {}
  }

  function resolveSameOrigin(raw) {
    if (!raw) return null;
    try {
      var u = new URL(raw, self.location.href);
      if (u.origin !== self.location.origin) return null;
      return u.href;
    } catch (e) {
      return null;
    }
  }

  function concatChunks(chunks, totalBytes) {
    var out = new Uint8Array(totalBytes);
    var offset = 0;
    for (var i = 0; i < chunks.length; i++) {
      out.set(chunks[i], offset);
      offset += chunks[i].byteLength;
    }
    return out;
  }

  function downloadWasmOnce(url) {
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var stallTimer = null;

    function clearStall() {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    }

    function armStall() {
      clearStall();
      if (!ctrl) return;
      stallTimer = setTimeout(function () {
        try { ctrl.abort(); } catch (e) {}
      }, STALL_MS);
    }

    armStall();
    var opts = ctrl ? { signal: ctrl.signal, credentials: 'same-origin' } : { credentials: 'same-origin' };

    return fetch(url, opts).then(function (resp) {
      if (!resp.ok) {
        throw new Error('HTTP ' + resp.status + ': ' + resp.statusText);
      }
      if (!resp.body || typeof resp.body.getReader !== 'function') {
        armStall();
        return resp.arrayBuffer().then(function (buf) {
          clearStall();
          postProgress(buf.byteLength, Math.max(buf.byteLength, EXPECTED_WASM_BYTES));
          return buf;
        });
      }

      var reader = resp.body.getReader();
      var chunks = [];
      var loaded = 0;
      var lastSent = 0;

      function pump() {
        return reader.read().then(function (res) {
          if (res.done) {
            clearStall();
            var expected = Math.max(loaded, EXPECTED_WASM_BYTES);
            postProgress(loaded, expected);
            return concatChunks(chunks, loaded).buffer;
          }
          armStall();
          var val = res.value;
          if (val && val.byteLength) {
            chunks.push(val);
            loaded += val.byteLength;
            var now = Date.now();
            if (now - lastSent >= PROGRESS_THROTTLE_MS) {
              lastSent = now;
              postProgress(loaded, Math.max(loaded, EXPECTED_WASM_BYTES));
            }
          }
          return pump();
        });
      }

      return pump();
    }).catch(function (err) {
      clearStall();
      throw err;
    });
  }

  function downloadWasmWithRetry(url) {
    return downloadWasmOnce(url).catch(function () {
      postStatus('网络波动，正在重试下载引擎…');
      return downloadWasmOnce(url);
    });
  }

  function boot() {
    if (started) return;
    started = true;

    var rawHash = (self.location.hash || '').replace(/^#/, '');
    var parts = rawHash.split(',');
    var rawWasm = '';
    var rawJs = '';
    try {
      rawWasm = decodeURIComponent(parts[0] || '');
      rawJs = decodeURIComponent(parts[1] || '');
    } catch (e) {
      postError('无效的引擎地址');
      return;
    }

    var wasmUrl = resolveSameOrigin(rawWasm);
    var sfJsUrl = resolveSameOrigin(rawJs);
    if (!wasmUrl || !sfJsUrl) {
      postError('无效的引擎地址');
      return;
    }

    downloadWasmWithRetry(wasmUrl).then(function (wasmBuf) {
      postStatus('正在编译 Stockfish 19 Lite…');

      var realFetch = self.fetch ? self.fetch.bind(self) : null;
      self.fetch = function (input, init) {
        var reqUrl = typeof input === 'string' ? input : (input && input.url ? input.url : '');
        if (reqUrl === wasmUrl || reqUrl.indexOf('.wasm') >= 0) {
          return Promise.resolve(new Response(wasmBuf, {
            status: 200,
            headers: { 'Content-Type': 'application/wasm' },
          }));
        }
        return realFetch ? realFetch(input, init) : Promise.reject(new Error('fetch unavailable'));
      };

      if (typeof WebAssembly !== 'undefined') {
        WebAssembly.instantiateStreaming = function (source, imports) {
          return Promise.resolve(source)
            .then(function (resp) { return resp.arrayBuffer(); })
            .then(function (buf) { return WebAssembly.instantiate(buf, imports); });
        };
      }

      // CRITICAL: stockfish-19-lite-single.js uses `onmessage || (onmessage = ...)`
      self.onmessage = null;
      importScripts(sfJsUrl);

      if (typeof self.onmessage === 'function') {
        var pending = queued;
        queued = [];
        for (var i = 0; i < pending.length; i++) {
          self.onmessage({ data: pending[i] });
        }
      }
    }).catch(function (err) {
      postError(err && err.message ? err.message : String(err));
    });
  }

  boot();
})();
