// Runs in world: "MAIN" at document_start to observe dynamically requested HLS/DASH manifests
// and in-page player configs (e.g. Vimeo window.playerConfig) without altering site behavior.

(() => {
  if (window.__BVD_MAIN_INSTALLED__) return;
  window.__BVD_MAIN_INSTALLED__ = true;

  const STREAM_RE = /\.(m3u8|mpd)(\?|$)/i;
  const reported = new Set();

  function emitStream(rawUrl, hintType = '') {
    if (!rawUrl || typeof rawUrl !== 'string') return;
    let absUrl = '';
    try {
      absUrl = new URL(rawUrl, window.location.href).toString();
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(absUrl)) return;
    if (reported.has(absUrl)) return;
    reported.add(absUrl);
    if (reported.size > 100) {
      const first = reported.values().next().value;
      if (first) reported.delete(first);
    }
    try {
      window.postMessage(
        {
          __bvd_stream__: true,
          url: absUrl,
          hintType,
        },
        '*'
      );
    } catch {
      // Ignore postMessage failure in restricted frames
    }
  }

  function hintFromContentType(ct) {
    if (!ct || typeof ct !== 'string') return '';
    const lower = ct.toLowerCase();
    if (lower.includes('mpegurl')) return 'hls';
    if (lower.includes('dash+xml')) return 'dash';
    return '';
  }

  // Non-intrusive fetch observer (URL + response Content-Type without consuming body)
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function bvdFetch(input, init) {
      let reqUrl = '';
      try {
        reqUrl = typeof input === 'string' ? input : input?.url || '';
        if (reqUrl && STREAM_RE.test(reqUrl)) {
          emitStream(reqUrl);
        }
      } catch {}
      const promise = origFetch.apply(this, arguments);
      if (promise && typeof promise.then === 'function') {
        promise.then(
          (res) => {
            try {
              const hint = hintFromContentType(res?.headers?.get?.('content-type'));
              if (hint) {
                emitStream(res.url || reqUrl, hint);
              }
            } catch {}
          },
          () => {}
        );
      }
      return promise;
    };
  }

  // Non-intrusive XHR observer (URL + response Content-Type)
  const origOpen = XMLHttpRequest.prototype.open;
  if (typeof origOpen === 'function') {
    XMLHttpRequest.prototype.open = function bvdXhrOpen(method, url) {
      try {
        const strUrl = typeof url === 'string' ? url : String(url || '');
        if (strUrl && STREAM_RE.test(strUrl)) {
          emitStream(strUrl);
        }
        if (!this.__bvdWatched) {
          this.__bvdWatched = true;
          this.addEventListener('readystatechange', function () {
            if (this.readyState === 2 || this.readyState === 4) {
              try {
                const hint = hintFromContentType(this.getResponseHeader('content-type'));
                if (hint) {
                  emitStream(this.responseURL || strUrl, hint);
                }
              } catch {}
            }
          });
        }
      } catch {}
      return origOpen.apply(this, arguments);
    };
  }

  // Vimeo playerConfig extraction (if present on player.vimeo.com or vimeo.com)
  function checkVimeoConfig() {
    try {
      const cfg = window.playerConfig;
      if (!cfg?.request?.files) return;
      const files = cfg.request.files;
      if (files.hls?.cdns) {
        for (const cdn of Object.values(files.hls.cdns)) {
          if (cdn?.url) emitStream(cdn.url, 'hls');
        }
      }
      if (files.dash?.cdns) {
        for (const cdn of Object.values(files.dash.cdns)) {
          if (cdn?.url) emitStream(cdn.url, 'dash');
        }
      }
      if (Array.isArray(files.progressive)) {
        for (const p of files.progressive) {
          if (p?.url) emitStream(p.url, 'direct');
        }
      }
    } catch {}
  }

  if (/vimeo\.com$/i.test(window.location.hostname)) {
    checkVimeoConfig();
    setTimeout(checkVimeoConfig, 1200);
    setTimeout(checkVimeoConfig, 3500);
  }
})();
