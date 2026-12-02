'use strict';

(() => {
  const EMBED_PATTERNS = [
    /youtube\.com\/embed\//i,
    /youtube-nocookie\.com\/embed\//i,
    /player\.vimeo\.com\/video\//i,
    /dailymotion\.com\/embed\/video\//i,
    /player\.twitch\.tv\//i,
    /clips\.twitch\.tv\/embed/i,
    /streamable\.com\/e\//i,
    /loom\.com\/embed\//i,
    /fast\.wistia\.net\/embed\//i,
    /iframe\.mediadelivery\.net\/embed\//i,
    /videodelivery\.net\//i,
    /cloudflarestream\.com\//i,
    /rumble\.com\/embed\//i,
  ];

  let drmDetected = false;
  let lastHref = location.href;
  let scanTimer = null;
  let showOverlayEnabled = true;
  let uiLangPref = 'auto';

  function getActiveLang() {
    if (globalThis.DropBotI18n) {
      return globalThis.DropBotI18n.resolveUiLanguage(uiLangPref);
    }
    const nav = String(navigator?.language || 'en').toLowerCase();
    return nav === 'it' || nav.startsWith('it-') ? 'it' : 'en';
  }

  function tr(key, vars) {
    if (globalThis.DropBotI18n) {
      return globalThis.DropBotI18n.t(getActiveLang(), key, vars);
    }
    return key;
  }

  function updateOverlayTranslations() {
    if (!overlayShadow) return;
    const btn = overlayShadow.getElementById('bvdBtn');
    const btnLabel = overlayShadow.getElementById('bvdBtnLabel');
    const menuTitle = overlayShadow.getElementById('bvdMenuTitle');
    if (btn) btn.title = tr('overlayBtnTitle');
    if (btnLabel) btnLabel.textContent = tr('overlayBtnLabel');
    if (menuTitle) menuTitle.textContent = tr('overlayMenuTitle');
    const map = {
      best: 'overlayBest',
      '1080p': 'overlay1080',
      '720p': 'overlay720',
      '480p': 'overlay480',
      'audio-mp3': 'overlayMp3',
    };
    overlayShadow.querySelectorAll('.bvd-item[data-preset]').forEach((item) => {
      const k = map[item.getAttribute('data-preset')];
      if (k) item.textContent = tr(k);
    });
  }

  // Shadow DOM hover overlay state
  let overlayHost = null;
  let overlayShadow = null;
  let overlayRoot = null;
  let overlayMenu = null;
  let overlayToast = null;
  let activeVideo = null;
  let hideOverlayTimer = null;
  let menuOpen = false;
  let isHoveringOverlay = false;

  const attachedVideos = new WeakSet();

  function safeSendMessage(payload, cb) {
    try {
      if (!chrome?.runtime?.id) return;
      chrome.runtime.sendMessage(payload, (res) => {
        if (chrome.runtime.lastError) return;
        if (typeof cb === 'function') cb(res);
      });
    } catch {
      // Extension context invalidated after reload
    }
  }

  function resolveUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    try {
      return new URL(raw, location.href).toString();
    } catch {
      return '';
    }
  }

  function watchVideoElement(video) {
    if (attachedVideos.has(video)) return;
    attachedVideos.add(video);

    if (video.mediaKeys) {
      drmDetected = true;
    }

    video.addEventListener('encrypted', () => {
      drmDetected = true;
      hideOverlayNow();
      scheduleScan();
    });

    video.addEventListener('loadedmetadata', scheduleScan);
    video.addEventListener('play', scheduleScan);
  }

  function extractPageThumbnail() {
    const selectors = [
      { sel: 'meta[property="og:image"]', attr: 'content' },
      { sel: 'meta[name="twitter:image"]', attr: 'content' },
      { sel: 'link[rel="image_src"]', attr: 'href' },
      { sel: 'video[poster]', attr: 'poster' },
    ];
    for (const s of selectors) {
      const el = document.querySelector(s.sel);
      const val = el?.getAttribute(s.attr);
      if (val && typeof val === 'string') {
        const abs = resolveUrl(val);
        if (abs && /^https?:\/\//i.test(abs)) return abs;
      }
    }
    return '';
  }

  function scanPageMedia() {
    const domVideos = [];
    const seenVideoUrls = new Set();

    const videos = document.querySelectorAll('video');
    for (const v of videos) {
      watchVideoElement(v);
      if (v.mediaKeys) {
        drmDetected = true;
      }

      const candidates = [v.currentSrc, v.src];
      for (const srcEl of v.querySelectorAll('source')) {
        if (srcEl.src) candidates.push(srcEl.src);
      }

      for (const rawSrc of candidates) {
        const resolved = resolveUrl(rawSrc);
        if (!resolved || resolved.startsWith('blob:') || seenVideoUrls.has(resolved)) continue;
        if (!/^https?:\/\//i.test(resolved)) continue;
        seenVideoUrls.add(resolved);
        domVideos.push({
          src: resolved,
          width: v.videoWidth || 0,
          height: v.videoHeight || 0,
          duration: Number.isFinite(v.duration) ? Math.round(v.duration) : 0,
          poster: v.poster ? resolveUrl(v.poster) : '',
        });
      }
    }

    const embeds = [];
    const seenEmbeds = new Set();
    for (const iframe of document.querySelectorAll('iframe[src]')) {
      const src = resolveUrl(iframe.getAttribute('src'));
      if (!src || seenEmbeds.has(src)) continue;
      if (EMBED_PATTERNS.some((re) => re.test(src))) {
        seenEmbeds.add(src);
        embeds.push({
          url: src,
          title: iframe.getAttribute('title') || document.title || 'Player incorporato',
        });
      }
    }

    safeSendMessage({
      type: 'REPORT_PAGE_MEDIA',
      pageUrl: location.href,
      pageTitle: document.title || '',
      pageThumbnail: extractPageThumbnail(),
      drmDetected,
      domVideos,
      embeds,
    });
  }

  function scheduleScan() {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(scanPageMedia, 450);
  }

  // ===== Optional Shadow DOM Hover Button =====
  function ensureOverlayElements() {
    if (overlayHost) return;
    overlayHost = document.createElement('div');
    overlayHost.id = 'brave-vd-overlay-host';
    overlayHost.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483646;pointer-events:none;';
    overlayShadow = overlayHost.attachShadow({ mode: 'open' });

    overlayShadow.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
        .bvd-wrap {
          position: fixed;
          display: none;
          flex-direction: column;
          align-items: flex-end;
          gap: 6px;
          pointer-events: auto;
          z-index: 2147483646;
        }
        .bvd-wrap.visible { display: flex; }
        .bvd-btn {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 6px 11px;
          border-radius: 999px;
          border: 1px solid rgba(255,255,255,0.2);
          background: rgba(20, 22, 31, 0.88);
          color: #ffffff;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          box-shadow: 0 4px 14px rgba(0,0,0,0.42);
          backdrop-filter: blur(6px);
          transition: background 0.15s ease, transform 0.12s ease;
        }
        .bvd-btn:hover {
          background: #fb542b;
          border-color: #fb542b;
          transform: translateY(-1px);
        }
        .bvd-menu {
          display: none;
          flex-direction: column;
          min-width: 210px;
          padding: 6px;
          border-radius: 10px;
          background: rgba(20, 22, 31, 0.96);
          border: 1px solid rgba(255,255,255,0.14);
          box-shadow: 0 10px 28px rgba(0,0,0,0.55);
          backdrop-filter: blur(10px);
        }
        .bvd-menu.open { display: flex; }
        .bvd-menu-title {
          font-size: 11px;
          color: #9ca3af;
          padding: 4px 8px 6px;
          border-bottom: 1px solid rgba(255,255,255,0.08);
          margin-bottom: 4px;
        }
        .bvd-item {
          text-align: left;
          background: transparent;
          border: none;
          color: #f3f4f6;
          font-size: 12px;
          padding: 7px 9px;
          border-radius: 6px;
          cursor: pointer;
          transition: background 0.12s;
        }
        .bvd-item:hover {
          background: rgba(251, 84, 43, 0.22);
          color: #ffffff;
        }
        .bvd-toast {
          display: none;
          padding: 6px 10px;
          border-radius: 8px;
          background: rgba(16, 185, 129, 0.95);
          color: #fff;
          font-size: 12px;
          font-weight: 600;
          box-shadow: 0 4px 14px rgba(0,0,0,0.35);
        }
        .bvd-toast.error { background: rgba(239, 68, 68, 0.95); }
        .bvd-toast.show { display: block; }
      </style>
      <div class="bvd-wrap" id="bvdWrap">
        <button class="bvd-btn" id="bvdBtn" type="button" title="Download video offline">
          <span>⬇</span><span id="bvdBtnLabel">Download</span>
        </button>
        <div class="bvd-menu" id="bvdMenu">
          <div class="bvd-menu-title" id="bvdMenuTitle">Quick download (with audio)</div>
          <button class="bvd-item" data-preset="best" type="button">★ Best quality (MP4 + Audio)</button>
          <button class="bvd-item" data-preset="1080p" type="button">1080p Full HD (MP4 + Audio)</button>
          <button class="bvd-item" data-preset="720p" type="button">720p HD (MP4 + Audio)</button>
          <button class="bvd-item" data-preset="480p" type="button">480p SD (MP4 + Audio)</button>
          <button class="bvd-item" data-preset="audio-mp3" type="button">🎵 Audio Only (MP3)</button>
        </div>
        <div class="bvd-toast" id="bvdToast"></div>
      </div>
    `;

    overlayRoot = overlayShadow.getElementById('bvdWrap');
    overlayMenu = overlayShadow.getElementById('bvdMenu');
    overlayToast = overlayShadow.getElementById('bvdToast');
    const btn = overlayShadow.getElementById('bvdBtn');

    overlayRoot.addEventListener('mouseenter', () => {
      isHoveringOverlay = true;
      if (hideOverlayTimer) clearTimeout(hideOverlayTimer);
    });

    overlayRoot.addEventListener('mouseleave', () => {
      isHoveringOverlay = false;
      scheduleHideOverlay();
    });

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      menuOpen = !menuOpen;
      overlayMenu.classList.toggle('open', menuOpen);
    });

    overlayMenu.addEventListener('click', (e) => {
      const target = e.target.closest('.bvd-item');
      if (!target) return;
      e.stopPropagation();
      e.preventDefault();
      const preset = target.getAttribute('data-preset') || 'best';
      menuOpen = false;
      overlayMenu.classList.remove('open');

      const directSrc =
        activeVideo && activeVideo.currentSrc && /^https?:\/\//i.test(activeVideo.currentSrc)
          ? activeVideo.currentSrc
          : '';

      showToast(tr('overlayStarting'), false);
      safeSendMessage(
        {
          type: 'COMPANION_QUICK_DOWNLOAD',
          preset,
          pageUrl: location.href,
          pageTitle: document.title || '',
          videoSrc: directSrc,
        },
        (res) => {
          if (res?.reachable && res?.data?.ok) {
            showToast(tr('overlayStarted'), false);
          } else if (res?.data?.offline) {
            showToast(tr('overlayOffline'), true);
          } else {
            showToast(res?.data?.error || tr('toastStartError'), true);
          }
        }
      );
    });

    updateOverlayTranslations();
    document.documentElement.appendChild(overlayHost);
  }

  function showToast(text, isError) {
    if (!overlayToast) return;
    overlayToast.textContent = text;
    overlayToast.classList.toggle('error', Boolean(isError));
    overlayToast.classList.add('show');
    setTimeout(() => {
      if (overlayToast) overlayToast.classList.remove('show');
    }, 3200);
  }

  function positionOverlayForVideo(video) {
    if (!overlayRoot || !video) return;
    const rect = video.getBoundingClientRect();
    if (rect.width < 240 || rect.height < 135 || rect.bottom < 0 || rect.top > window.innerHeight) {
      hideOverlayNow();
      return;
    }
    const rightGap = Math.max(10, window.innerWidth - rect.right + 12);
    const topPos = Math.max(10, Math.min(window.innerHeight - 46, rect.top + 12));
    overlayRoot.style.top = `${Math.round(topPos)}px`;
    overlayRoot.style.right = `${Math.round(rightGap)}px`;
    overlayRoot.classList.add('visible');
  }

  function hideOverlayNow() {
    if (hideOverlayTimer) clearTimeout(hideOverlayTimer);
    menuOpen = false;
    activeVideo = null;
    if (overlayMenu) overlayMenu.classList.remove('open');
    if (overlayRoot) overlayRoot.classList.remove('visible');
  }

  function scheduleHideOverlay() {
    if (hideOverlayTimer) clearTimeout(hideOverlayTimer);
    hideOverlayTimer = setTimeout(() => {
      if (!isHoveringOverlay && !menuOpen) {
        hideOverlayNow();
      }
    }, 550);
  }

  function findVideoAtPoint(clientX, clientY) {
    const videos = document.querySelectorAll('video');
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      if (rect.width < 240 || rect.height < 135) continue;
      if (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      ) {
        return v;
      }
    }
    return null;
  }

  let moveRaf = 0;
  document.addEventListener(
    'mousemove',
    (e) => {
      if (!showOverlayEnabled || drmDetected) return;
      if (moveRaf) return;
      moveRaf = requestAnimationFrame(() => {
        moveRaf = 0;
        if (isHoveringOverlay || menuOpen) return;
        const vid = findVideoAtPoint(e.clientX, e.clientY);
        if (vid && !vid.mediaKeys) {
          watchVideoElement(vid);
          activeVideo = vid;
          ensureOverlayElements();
          positionOverlayForVideo(vid);
          if (hideOverlayTimer) clearTimeout(hideOverlayTimer);
        } else if (activeVideo) {
          scheduleHideOverlay();
        }
      });
    },
    { passive: true }
  );

  window.addEventListener(
    'scroll',
    () => {
      if (activeVideo && overlayRoot?.classList.contains('visible')) {
        positionOverlayForVideo(activeVideo);
      }
    },
    { passive: true }
  );

  // Sync overlay toggle & language settings
  try {
    chrome.storage.local.get({ showOverlayButton: true, uiLang: 'auto' }, (items) => {
      showOverlayEnabled = items.showOverlayButton !== false;
      uiLangPref = items.uiLang || 'auto';
      updateOverlayTranslations();
      if (!showOverlayEnabled) hideOverlayNow();
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.showOverlayButton) {
        showOverlayEnabled = changes.showOverlayButton.newValue !== false;
        if (!showOverlayEnabled) hideOverlayNow();
      }
      if (area === 'local' && changes.uiLang) {
        uiLangPref = changes.uiLang.newValue || 'auto';
        updateOverlayTranslations();
      }
    });
  } catch {
    // Ignore
  }

  // Observe DOM additions for dynamically injected players
  const observer = new MutationObserver(() => {
    scheduleScan();
  });
  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  // Watch SPA navigation changes (YouTube, Instagram, X, TikTok)
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      drmDetected = false;
      hideOverlayNow();
      scheduleScan();
    }
  }, 1000);

  // Listen for live progress/completion toasts pushed from background.js
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'PAGE_TOAST' && msg.text) {
        ensureOverlayElements();
        if (overlayRoot && !overlayRoot.classList.contains('visible')) {
          overlayRoot.style.top = '16px';
          overlayRoot.style.right = '16px';
          overlayRoot.classList.add('visible');
          setTimeout(() => {
            if (!isHoveringOverlay && !menuOpen && !activeVideo) {
              overlayRoot?.classList.remove('visible');
            }
          }, 3600);
        }
        showToast(msg.text, Boolean(msg.isError));
      }
    });
  } catch {}

  // Listen to MAIN-world stream discoveries from injected-main.js
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__bvd_stream__ !== true || typeof data.url !== 'string') return;
    safeSendMessage({
      type: 'REPORT_MAIN_STREAM',
      url: data.url,
      hintType: data.hintType || '',
      pageUrl: location.href,
      pageTitle: document.title || '',
    });
  });

  // Initial scan
  scanPageMedia();
})();
