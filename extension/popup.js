'use strict';

let currentTabState = null;
let companionHealth = null;
let lastHealthResponse = null;
let currentEngineMode = 'auto';
let isStoreBuild = false;
let currentUiLangPref = 'auto';
let currentLang = globalThis.DropBotI18n ? globalThis.DropBotI18n.resolveUiLanguage('auto') : 'en';
let jobsPollTimer = null;
let toastTimer = null;
let lastRenderedTabSignature = '';
let lastRenderedPageUrl = '';
let deferredTabState = null;
const selectedFormatByKey = new Map(); // videoKey -> option id
const openProbedBoxes = new Map(); // stream/embed url -> { videos, headers }
const expandedLogJobIds = new Set(); // jobId -> expanded log panel in Download tab
let lastMergedLogsText = '';
const isSidePanel = new URLSearchParams(location.search).get('sidepanel') === '1';
const KOFI_FALLBACK_URL = 'https://ko-fi.com/marco_rocci';
let activeTabName = 'page';
let supportBannerEligible = false;
let lastSeenCompletedInPopup = 0;

function tr(key, vars) {
  if (globalThis.DropBotI18n) {
    return globalThis.DropBotI18n.t(currentLang, key, vars);
  }
  return key;
}

function applyStaticTranslations() {
  document.documentElement.lang = currentLang;
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = tr(key);
  });
  document.querySelectorAll('[data-i18n-html]').forEach((el) => {
    const key = el.getAttribute('data-i18n-html');
    if (key) el.innerHTML = tr(key);
  });
  document.querySelectorAll('[data-i18n-title]').forEach((el) => {
    const key = el.getAttribute('data-i18n-title');
    if (key) el.title = tr(key);
  });
  document.querySelectorAll('[data-i18n-aria]').forEach((el) => {
    const key = el.getAttribute('data-i18n-aria');
    if (key) el.setAttribute('aria-label', tr(key));
  });

  const autoOpt = document.getElementById('uiLangAutoOpt');
  if (autoOpt && globalThis.DropBotI18n) {
    const browserResolved = globalThis.DropBotI18n.resolveUiLanguage('auto');
    autoOpt.textContent = tr(browserResolved === 'it' ? 'langAutoIt' : 'langAutoEn');
  }

  const sub = document.getElementById('brandSubtitle');
  if (sub) {
    sub.textContent = tr(isStoreBuild ? 'subtitleStore' : 'subtitleDual');
  }
}

function isUserInteractingWithPageControls() {
  const active = document.activeElement;
  if (!active) return false;
  return Boolean(active.closest && active.closest('#tab-page') && active.matches('select.format-select'));
}

function flushDeferredTabRender() {
  if (!deferredTabState || isUserInteractingWithPageControls()) return;
  const next = deferredTabState;
  deferredTabState = null;
  renderTabState(next);
}

function computeTabStateSignature(state, mergedStreams) {
  return JSON.stringify({
    lang: currentLang,
    tabId: state.tabId || 0,
    pageUrl: state.pageUrl || '',
    title: state.cleanTitle || state.pageTitle || '',
    thumb: state.pageThumbnail || '',
    drm: Boolean(state.drmDetected),
    known: Boolean(state.isKnownPlatform),
    embeds: (state.embeds || []).map((e) => `${e.url}|${e.title || ''}`),
    streams: mergedStreams.map((s) => ({
      u: s.url,
      t: s.type,
      l: s.label || '',
      m: Boolean(s.verifiedMaster),
      d: Boolean(s.drmProtected),
      w: s.width || 0,
      h: s.height || 0,
      o: Array.isArray(s.parsedOptions) ? s.parsedOptions.map((p) => p.id).join(',') : '',
    })),
  });
}

function sendBg(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res || { ok: false });
    });
  });
}

function showToast(text, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}

function formatBytesShort(bytes) {
  if (!bytes || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function getDomain(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return url || '';
  }
}

function syncSupportBannerVisibility() {
  const banner = document.getElementById('supportBanner');
  if (!banner) return;
  const shouldShow = supportBannerEligible && activeTabName !== 'settings';
  banner.classList.toggle('hidden', !shouldShow);
}

function renderSupportState(res) {
  const stats = res?.stats || { completedCount: 0, totalBytes: 0 };
  supportBannerEligible = Boolean(res?.showBanner);

  const titleEl = document.getElementById('supportBannerTitle');
  if (titleEl) {
    const count = stats.completedCount || 0;
    if (stats.totalBytes >= 1048576) {
      titleEl.textContent = tr('supportBannerMilestoneBytes', {
        count,
        size: formatBytesShort(stats.totalBytes),
      });
    } else {
      titleEl.textContent = tr('supportBannerMilestoneCount', { count });
    }
  }

  const badgeEl = document.getElementById('settingsSupportBadge');
  if (badgeEl) {
    const count = stats.completedCount || 0;
    if (count > 0) {
      badgeEl.textContent =
        stats.totalBytes >= 1048576
          ? tr('supportSavedBytesBadge', { count, size: formatBytesShort(stats.totalBytes) })
          : tr('supportSavedCountBadge', { count });
      badgeEl.classList.remove('hidden');
    } else {
      badgeEl.classList.add('hidden');
    }
  }

  syncSupportBannerVisibility();
}

async function refreshSupportUI() {
  const res = await sendBg({ type: 'GET_SUPPORT_STATE' });
  if (res?.ok) {
    renderSupportState(res);
  }
}

async function handleSupportClick() {
  const res = await sendBg({ type: 'CLICK_SUPPORT_LINK' });
  if (!res?.ok) {
    window.open(KOFI_FALLBACK_URL, '_blank', 'noopener,noreferrer');
  }
  supportBannerEligible = false;
  syncSupportBannerVisibility();
  showToast(tr('supportToastThanks'));
}

async function handleSupportDismiss() {
  supportBannerEligible = false;
  syncSupportBannerVisibility();
  await sendBg({ type: 'DISMISS_SUPPORT_BANNER' });
}

function switchTab(tabName) {
  activeTabName = tabName;
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
  syncSupportBannerVisibility();
  if (tabName === 'downloads') {
    refreshJobs();
  } else if (tabName === 'settings') {
    refreshDiagLogs();
  }
}

function applyStoreBuildUI() {
  if (!isStoreBuild) return;
  const sub = document.getElementById('brandSubtitle');
  if (sub) sub.textContent = tr('subtitleStore');
  document.querySelectorAll('[data-companion-only="1"]').forEach((el) => {
    el.classList.add('hidden');
  });
}

function updateHealthUI(res) {
  lastHealthResponse = res;
  if (res?.storeBuild) {
    isStoreBuild = true;
    currentEngineMode = 'wasm';
    applyStoreBuildUI();
  }
  const pill = document.getElementById('statusPill');
  const statusText = document.getElementById('statusText');
  const offlineBanner = document.getElementById('offlineBanner');
  const offlineTitle = document.getElementById('offlineBannerTitle');
  const offlineDesc = document.getElementById('offlineBannerDesc');
  const setupBanner = document.getElementById('setupBanner');

  pill.classList.remove('status-loading', 'status-ok', 'status-wasm', 'status-warn', 'status-offline');
  offlineBanner.classList.remove('banner-info', 'banner-error');

  const extIdEl = document.getElementById('diagExtId');
  if (extIdEl) {
    extIdEl.textContent = res?.extensionId || chrome.runtime?.id || '-';
  }

  if (currentEngineMode === 'wasm' || res?.engineMode === 'wasm') {
    companionHealth = null;
    pill.classList.add('status-wasm');
    statusText.textContent = tr('statusWasmBrowser');
    offlineBanner.classList.add('hidden');
    setupBanner.classList.add('hidden');
    document.getElementById('diagNative').textContent = tr('diagNativeDisabledWasm');
    document.getElementById('diagYtDlp').textContent = '-';
    document.getElementById('diagFfmpeg').textContent = tr('diagBuiltinWasm');
    document.getElementById('diagNode').textContent = '-';
    return;
  }

  if (!res?.reachable || !res?.data?.ok) {
    companionHealth = null;
    setupBanner.classList.add('hidden');
    const nativeDetail = res?.nativeError ? `Offline (${res.nativeError})` : tr('diagNativeOffline');
    document.getElementById('diagNative').textContent = nativeDetail;
    document.getElementById('diagYtDlp').textContent = '-';
    document.getElementById('diagFfmpeg').textContent = '-';
    document.getElementById('diagNode').textContent = '-';

    if (currentEngineMode === 'companion') {
      pill.classList.add('status-offline');
      statusText.textContent = tr('statusOffline');
      offlineBanner.classList.add('banner-error');
      offlineBanner.classList.remove('hidden');
      offlineTitle.textContent = tr('offlineCompDownTitle');
      offlineDesc.innerHTML = tr('offlineCompDownDescHtml');
    } else {
      // Auto mode: WASM engine is still completely ready!
      pill.classList.add('status-wasm');
      statusText.textContent = tr('statusWasmOnly');
      offlineBanner.classList.add('banner-info');
      offlineBanner.classList.remove('hidden');
      offlineTitle.textContent = tr('offlineWasmActiveTitle');
      offlineDesc.innerHTML = tr('offlineWasmActiveDescHtml');
    }
    return;
  }

  companionHealth = res.data;
  offlineBanner.classList.add('hidden');

  const bins = companionHealth.binaries || {};
  document.getElementById('diagNative').textContent = companionHealth.nativeMessaging
    ? tr('diagNativeRegistered')
    : tr('diagNativeManual', { port: companionHealth.config?.port || 48721 });
  document.getElementById('diagYtDlp').textContent = bins.ytDlp ? `v${bins.ytDlpVersion || 'OK'}` : tr('diagNotInstalled');
  document.getElementById('diagFfmpeg').textContent = bins.ffmpeg ? 'OK' : tr('diagNotFound');
  document.getElementById('diagNode').textContent = bins.node || '-';

  const dirInput = document.getElementById('downloadDirInput');
  if (companionHealth.config?.downloadDir && document.activeElement !== dirInput) {
    dirInput.value = companionHealth.config.downloadDir;
  }

  if (bins.ytDlp) {
    pill.classList.add('status-ok');
    statusText.textContent = companionHealth.nativeMessaging ? tr('statusAutoWasm') : tr('statusReady');
    setupBanner.classList.add('hidden');
  } else {
    pill.classList.add('status-warn');
    statusText.textContent = tr('statusMissingYtDlp');
    setupBanner.classList.remove('hidden');
  }
}

async function checkHealth() {
  const res = await sendBg({ type: 'COMPANION_HEALTH' });
  updateHealthUI(res);
  return res;
}

function formatDurationText(seconds) {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function renderVideoCard(video, extraHeaders = {}) {
  const card = document.createElement('div');
  card.className = 'video-item';

  const head = document.createElement('div');
  head.className = 'video-head';

  if (video.thumbnail) {
    const img = document.createElement('img');
    img.className = 'video-thumb';
    img.src = video.thumbnail;
    img.alt = '';
    img.onerror = () => img.remove();
    head.appendChild(img);
  }

  const info = document.createElement('div');
  info.className = 'video-info';

  const titleEl = document.createElement('div');
  titleEl.className = 'video-title';
  titleEl.textContent = video.title || 'Video';

  const metaRow = document.createElement('div');
  metaRow.className = 'video-meta-row';
  if (video.durationText) {
    const d = document.createElement('span');
    d.textContent = `⏱ ${video.durationText}`;
    metaRow.appendChild(d);
  }
  if (video.uploader) {
    const u = document.createElement('span');
    u.textContent = video.uploader;
    metaRow.appendChild(u);
  }
  if (video.extractor && video.extractor !== 'generic') {
    const ex = document.createElement('span');
    ex.textContent = video.extractor;
    metaRow.appendChild(ex);
  }

  info.appendChild(titleEl);
  info.appendChild(metaRow);
  head.appendChild(info);
  card.appendChild(head);

  const controls = document.createElement('div');
  controls.className = 'controls-row';

  const select = document.createElement('select');
  select.className = 'format-select';
  const cardKey = video.sourceUrl || video.id || video.title || 'default';
  const options = Array.isArray(video.options) ? video.options : [];
  options.forEach((opt, idx) => {
    const o = document.createElement('option');
    o.value = String(idx);
    o.textContent = globalThis.DropBotI18n
      ? globalThis.DropBotI18n.localizeOptionLabel(opt, currentLang)
      : opt.label || opt.shortLabel || 'MP4';
    select.appendChild(o);
  });

  const savedOptId = selectedFormatByKey.get(cardKey);
  if (savedOptId) {
    const matchIdx = options.findIndex((o) => o.id === savedOptId);
    if (matchIdx >= 0) select.value = String(matchIdx);
  }
  select.addEventListener('change', () => {
    const opt = options[Number(select.value)];
    if (opt?.id) selectedFormatByKey.set(cardKey, opt.id);
    setTimeout(flushDeferredTabRender, 0);
  });
  select.addEventListener('blur', () => {
    setTimeout(flushDeferredTabRender, 0);
  });

  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = 'btn btn-primary btn-sm';
  dlBtn.textContent = tr('dlBtn');
  dlBtn.addEventListener('click', async () => {
    const chosen = options[Number(select.value)] || options[0] || { id: 'best', mode: 'video' };
    dlBtn.disabled = true;
    dlBtn.textContent = tr('startingBtn');
    const res = await sendBg({
      type: 'COMPANION_DOWNLOAD',
      tabId: currentTabState?.tabId,
      url: video.sourceUrl || video.webpageUrl || currentTabState?.pageUrl,
      pageUrl: currentTabState?.pageUrl || '',
      pageTitle: currentTabState?.pageTitle || '',
      title: video.title || currentTabState?.cleanTitle || currentTabState?.pageTitle || '',
      thumbnail: video.thumbnail || null,
      formatOption: chosen,
      headers: extraHeaders,
    });
    dlBtn.disabled = false;
    dlBtn.textContent = tr('dlBtn');

    if (res?.reachable && res?.data?.ok) {
      showToast(res.engine === 'wasm' ? tr('toastWasmStarted') : tr('toastDownloadStartedBrowser'));
      switchTab('downloads');
      refreshJobs();
    } else {
      showToast(res?.data?.error || tr('toastStartError'), true);
    }
  });

  controls.appendChild(select);
  controls.appendChild(dlBtn);
  card.appendChild(controls);

  return card;
}

async function probeCurrentPage() {
  if (!currentTabState?.pageUrl || !/^https?:\/\//i.test(currentTabState.pageUrl)) {
    return;
  }
  const statusEl = document.getElementById('pageProbeStatus');
  const container = document.getElementById('pageVideosContainer');
  const btn = document.getElementById('probePageBtn');

  btn.disabled = true;
  btn.textContent = tr('analyzingBtn');
  statusEl.textContent =
    currentEngineMode === 'wasm'
      ? tr('probeWasmStatus')
      : tr('probeWakeStatus');
  statusEl.className = 'probe-status';
  container.innerHTML = '';

  const res = await sendBg({
    type: 'COMPANION_PROBE',
    url: currentTabState.pageUrl,
    pageUrl: currentTabState.pageUrl,
    pageTitle: currentTabState.pageTitle,
  });

  btn.disabled = false;
  btn.textContent = tr('analyzeBtn');

  if (!res?.reachable) {
    statusEl.textContent = tr('companionUnreachable');
    statusEl.className = 'probe-status error';
    return;
  }

  if (res.data?.drmProtected) {
    document.getElementById('drmBanner').classList.remove('hidden');
    statusEl.textContent = res.data.message || tr('drmProtectedFallback');
    statusEl.className = 'probe-status error';
    return;
  }

  if (!res.data?.ok || !Array.isArray(res.data.videos) || res.data.videos.length === 0) {
    statusEl.textContent = res.data?.message || tr('noDirectPageVideo');
    statusEl.className = 'probe-status';
    return;
  }

  statusEl.classList.add('hidden');
  container.dataset.fromPageProbe = '1';
  for (const video of res.data.videos) {
    container.appendChild(renderVideoCard(video));
  }
}

function renderEmbedItem(embed) {
  const card = document.createElement('div');
  card.className = 'stream-card';

  const top = document.createElement('div');
  top.className = 'stream-top';
  const badge = document.createElement('span');
  badge.className = 'type-badge embed';
  badge.textContent = 'IFRAME EMBED';
  const host = document.createElement('span');
  host.className = 'stream-size';
  host.textContent = getDomain(embed.url);
  top.appendChild(badge);
  top.appendChild(host);

  const urlEl = document.createElement('div');
  urlEl.className = 'stream-url';
  urlEl.textContent = embed.url;
  urlEl.title = embed.url;

  const actions = document.createElement('div');
  actions.className = 'stream-actions';

  const probeBtn = document.createElement('button');
  probeBtn.type = 'button';
  probeBtn.className = 'btn btn-secondary btn-xs';
  probeBtn.textContent = tr('chooseResBtn');

  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = 'btn btn-primary btn-xs';
  dlBtn.textContent = tr('dlMaxBtn');

  const probedBox = document.createElement('div');
  probedBox.className = 'stream-probed-box hidden';

  const cachedProbe = openProbedBoxes.get(embed.url);
  if (cachedProbe?.videos?.length) {
    probedBox.classList.remove('hidden');
    for (const v of cachedProbe.videos) {
      probedBox.appendChild(renderVideoCard(v));
    }
  }

  probeBtn.addEventListener('click', async () => {
    probeBtn.disabled = true;
    probeBtn.textContent = tr('analyzingBtn');
    const res = await sendBg({
      type: 'COMPANION_PROBE',
      url: embed.url,
      pageUrl: currentTabState?.pageUrl || '',
      pageTitle: embed.title || currentTabState?.pageTitle || '',
    });
    probeBtn.disabled = false;
    probeBtn.textContent = tr('chooseResBtn');

    probedBox.innerHTML = '';
    probedBox.classList.remove('hidden');
    if (res?.reachable && res?.data?.ok && res.data.videos?.length) {
      openProbedBoxes.set(embed.url, { videos: res.data.videos, headers: {} });
      for (const v of res.data.videos) {
        probedBox.appendChild(renderVideoCard(v));
      }
    } else {
      openProbedBoxes.delete(embed.url);
      const msg = document.createElement('div');
      msg.className = 'probe-status error';
      msg.textContent = res?.data?.message || res?.data?.error || tr('embedAnalyzeError');
      probedBox.appendChild(msg);
    }
  });

  dlBtn.addEventListener('click', async () => {
    dlBtn.disabled = true;
    const res = await sendBg({
      type: 'COMPANION_DOWNLOAD',
      tabId: currentTabState?.tabId,
      url: embed.url,
      pageUrl: currentTabState?.pageUrl || '',
      pageTitle: currentTabState?.pageTitle || '',
      title: embed.title || currentTabState?.cleanTitle || currentTabState?.pageTitle || '',
      formatOption: { id: 'best', mode: 'video', shortLabel: 'Max MP4' },
    });
    dlBtn.disabled = false;
    if (res?.reachable && res?.data?.ok) {
      showToast(tr('toastDownloadStarted'));
      switchTab('downloads');
      refreshJobs();
    } else {
      showToast(res?.data?.error || tr('toastStartError'), true);
    }
  });

  actions.appendChild(probeBtn);
  actions.appendChild(dlBtn);
  card.appendChild(top);
  card.appendChild(urlEl);
  card.appendChild(actions);
  card.appendChild(probedBox);
  return card;
}

function renderStreamItem(stream) {
  const card = document.createElement('div');
  card.className = 'stream-card';

  const top = document.createElement('div');
  top.className = 'stream-top';

  const badge = document.createElement('span');
  badge.className = `type-badge ${stream.type === 'dash' ? 'dash' : stream.type === 'direct' ? 'direct' : ''}`;
  badge.textContent = stream.label || stream.type.toUpperCase();

  const meta = document.createElement('span');
  meta.className = 'stream-size';
  const sizeParts = [];
  if (stream.width && stream.height) sizeParts.push(`${stream.width}×${stream.height}`);
  if (stream.totalBytes > 0) sizeParts.push(formatBytesShort(stream.totalBytes));
  meta.textContent = sizeParts.join(' • ') || getDomain(stream.url);

  top.appendChild(badge);
  top.appendChild(meta);

  const urlEl = document.createElement('div');
  urlEl.className = 'stream-url';
  urlEl.textContent = stream.url;
  urlEl.title = stream.url;

  const actions = document.createElement('div');
  actions.className = 'stream-actions';

  const probedBox = document.createElement('div');
  probedBox.className = 'stream-probed-box hidden';

  const cachedProbe = openProbedBoxes.get(stream.url);
  if (cachedProbe?.videos?.length) {
    probedBox.classList.remove('hidden');
    for (const v of cachedProbe.videos) {
      probedBox.appendChild(renderVideoCard(v, cachedProbe.headers || stream.headers || {}));
    }
  }

  const probeBtn = document.createElement('button');
  probeBtn.type = 'button';
  probeBtn.className = 'btn btn-secondary btn-xs';
  probeBtn.textContent = tr('chooseResBtn');

  probeBtn.addEventListener('click', async () => {
    probeBtn.disabled = true;
    probeBtn.textContent = tr('analyzingBtn');
    const res = await sendBg({
      type: 'COMPANION_PROBE',
      url: stream.url,
      pageUrl: currentTabState?.pageUrl || '',
      pageTitle: currentTabState?.pageTitle || '',
      headers: stream.headers || {},
    });
    probeBtn.disabled = false;
    probeBtn.textContent = tr('chooseResBtn');

    probedBox.innerHTML = '';
    probedBox.classList.remove('hidden');
    if (res?.reachable && res?.data?.ok && res.data.videos?.length) {
      openProbedBoxes.set(stream.url, { videos: res.data.videos, headers: stream.headers || {} });
      for (const v of res.data.videos) {
        probedBox.appendChild(renderVideoCard(v, stream.headers || {}));
      }
    } else {
      openProbedBoxes.delete(stream.url);
      const err = document.createElement('div');
      err.className = 'probe-status error';
      err.textContent = res?.data?.message || res?.data?.error || tr('streamAnalyzeError');
      probedBox.appendChild(err);
    }
  });

  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = 'btn btn-primary btn-xs';
  dlBtn.textContent = tr('dlMaxAudioBtn');

  dlBtn.addEventListener('click', async () => {
    dlBtn.disabled = true;
    const res = await sendBg({
      type: 'COMPANION_DOWNLOAD',
      tabId: currentTabState?.tabId,
      url: stream.url,
      pageUrl: currentTabState?.pageUrl || '',
      pageTitle: currentTabState?.pageTitle || '',
      title: currentTabState?.cleanTitle || currentTabState?.pageTitle || '',
      formatOption: { id: 'best', mode: 'video', streamType: stream.type, shortLabel: 'Max MP4' },
      headers: stream.headers || {},
    });
    dlBtn.disabled = false;
    if (res?.reachable && res?.data?.ok) {
      showToast(res.engine === 'wasm' ? tr('toastWasmStarted') : tr('toastDownloadStarted'));
      switchTab('downloads');
      refreshJobs();
    } else {
      showToast(res?.data?.error || tr('toastStartError'), true);
    }
  });

  actions.appendChild(probeBtn);
  actions.appendChild(dlBtn);

  // Explicit 100% browser WASM button for HLS/DASH or direct download for MP4
  if (stream.type === 'hls' || stream.type === 'dash') {
    const wasmBtn = document.createElement('button');
    wasmBtn.type = 'button';
    wasmBtn.className = 'btn btn-ghost btn-xs';
    wasmBtn.textContent = '⚡ WASM';
    wasmBtn.title = tr('wasmBtnTitle');
    wasmBtn.addEventListener('click', async () => {
      wasmBtn.disabled = true;
      const res = await sendBg({
        type: 'COMPANION_DOWNLOAD',
        tabId: currentTabState?.tabId,
        url: stream.url,
        pageUrl: currentTabState?.pageUrl || '',
        pageTitle: currentTabState?.pageTitle || '',
        title: currentTabState?.cleanTitle || currentTabState?.pageTitle || '',
        formatOption: { id: 'best', forceWasm: true, streamType: stream.type, mode: 'video', shortLabel: 'Max WASM MP4' },
        headers: stream.headers || {},
      });
      wasmBtn.disabled = false;
      if (res?.data?.ok) {
        showToast(tr('toastWasmStarted'));
        switchTab('downloads');
        refreshJobs();
      } else {
        showToast(res?.data?.error || tr('toastWasmError'), true);
      }
    });
    actions.appendChild(wasmBtn);
  } else if (stream.type === 'direct') {
    const browserBtn = document.createElement('button');
    browserBtn.type = 'button';
    browserBtn.className = 'btn btn-ghost btn-xs';
    browserBtn.textContent = tr('browserDirectBtn');
    browserBtn.addEventListener('click', async () => {
      const res = await sendBg({
        type: 'COMPANION_DOWNLOAD',
        tabId: currentTabState?.tabId,
        directBrowserDownload: true,
        url: stream.url,
        title: currentTabState?.cleanTitle || currentTabState?.pageTitle || 'video',
      });
      if (res?.data?.ok) {
        showToast(tr('toastDownloadStarted'));
      } else {
        showToast(res?.data?.error || tr('toastBrowserError'), true);
      }
    });
    actions.appendChild(browserBtn);
  }

  card.appendChild(top);
  card.appendChild(urlEl);
  card.appendChild(actions);
  card.appendChild(probedBox);
  return card;
}

function renderTabState(state) {
  currentTabState = state;
  const pageUrl = state.pageUrl || '';
  const pageChanged = Boolean(lastRenderedPageUrl && pageUrl !== lastRenderedPageUrl);

  if (pageChanged) {
    openProbedBoxes.clear();
    selectedFormatByKey.clear();
    lastRenderedTabSignature = '';
    deferredTabState = null;
    const pvc = document.getElementById('pageVideosContainer');
    pvc.innerHTML = '';
    delete pvc.dataset.fromPageProbe;
    document.getElementById('pageProbeStatus').classList.add('hidden');
  }

  document.getElementById('pageTitle').textContent = state.cleanTitle || state.pageTitle || tr('currentTab');
  document.getElementById('pageDomain').textContent = getDomain(pageUrl) || pageUrl;

  if (state.storeBuild && !isStoreBuild) {
    isStoreBuild = true;
    currentEngineMode = 'wasm';
    applyStoreBuildUI();
  }

  const drmBanner = document.getElementById('drmBanner');
  drmBanner.classList.toggle('hidden', !state.drmDetected);

  const restrictedBanner = document.getElementById('restrictedBanner');
  if (restrictedBanner) {
    restrictedBanner.classList.toggle('hidden', !state.restrictedSite);
  }
  const probeBtn = document.getElementById('probePageBtn');
  if (probeBtn) {
    probeBtn.disabled = Boolean(state.restrictedSite);
  }

  // Merge sniffed streams + direct DOM videos
  const embeds = Array.isArray(state.embeds) ? state.embeds : [];
  const streams = Array.isArray(state.streams) ? [...state.streams] : [];
  const existingUrls = new Set(streams.map((s) => s.url));
  for (const dv of state.domVideos || []) {
    if (dv.src && !existingUrls.has(dv.src)) {
      existingUrls.add(dv.src);
      streams.push({
        url: dv.src,
        type: /\.m3u8(\?|$)/i.test(dv.src) ? 'hls' : /\.mpd(\?|$)/i.test(dv.src) ? 'dash' : 'direct',
        label: 'Video HTML5',
        width: dv.width || 0,
        height: dv.height || 0,
        totalBytes: 0,
        headers: { referer: pageUrl },
      });
    }
  }

  document.getElementById('streamsCount').textContent = String(streams.length);
  const totalItems = streams.length + embeds.length + (state.isKnownPlatform ? 1 : 0);
  const pageBadge = document.getElementById('pageBadge');
  if (totalItems > 0) {
    pageBadge.textContent = String(totalItems);
    pageBadge.classList.remove('hidden');
  } else {
    pageBadge.classList.add('hidden');
  }

  const nextSignature = computeTabStateSignature(state, streams);
  if (nextSignature === lastRenderedTabSignature) {
    // Nothing structurally changed: do NOT touch DOM so open dropdowns and probed boxes stay intact!
    return;
  }

  if (!pageChanged && isUserInteractingWithPageControls()) {
    // User currently has a resolution <select> open/focused: defer rebuild until blur/change!
    deferredTabState = state;
    return;
  }

  lastRenderedPageUrl = pageUrl;
  lastRenderedTabSignature = nextSignature;
  deferredTabState = null;

  // Embeds
  const embedsSection = document.getElementById('embedsSection');
  const embedsList = document.getElementById('embedsList');
  embedsList.innerHTML = '';
  if (embeds.length > 0) {
    embedsSection.classList.remove('hidden');
    for (const e of embeds) embedsList.appendChild(renderEmbedItem(e));
  } else {
    embedsSection.classList.add('hidden');
  }

  const streamsList = document.getElementById('streamsList');
  const streamsEmpty = document.getElementById('streamsEmpty');
  streamsList.innerHTML = '';

  if (streams.length === 0) {
    streamsEmpty.classList.remove('hidden');
  } else {
    streamsEmpty.classList.add('hidden');
    for (const s of streams) {
      streamsList.appendChild(renderStreamItem(s));
    }
  }

  // Immediately render pre-parsed HLS/DASH Master streams right at the top of the popup (zero extra clicks!)
  const pageVideosContainer = document.getElementById('pageVideosContainer');
  const preParsedMasters = streams.filter((s) => Array.isArray(s.parsedOptions) && s.parsedOptions.length > 0 && !s.drmProtected);
  if (!state.isKnownPlatform && preParsedMasters.length > 0 && !pageVideosContainer.dataset.fromPageProbe) {
    pageVideosContainer.innerHTML = '';
    for (const s of preParsedMasters.slice(0, 3)) {
      const videoObj = {
        id: s.url,
        title: state.cleanTitle || state.pageTitle || tr('detectedVideo'),
        thumbnail: state.pageThumbnail || null,
        duration: s.duration || 0,
        durationText: formatDurationText(s.duration),
        uploader: s.verifiedMaster ? tr('multiResReady') : tr('streamReady'),
        webpageUrl: pageUrl,
        sourceUrl: s.url,
        extractor: s.type === 'dash' ? 'DASH' : 'HLS',
        options: s.parsedOptions,
      };
      pageVideosContainer.appendChild(renderVideoCard(videoObj, s.headers || {}));
    }
  }
}

function phaseTitleForJob(job) {
  const engineTag = job.engine === 'wasm' ? 'WASM' : 'FFmpeg';
  const isAudio =
    job.mode === 'audio' ||
    job.phase === 'converting_mp3' ||
    job.phase === 'finalizing_m4a' ||
    /\.(mp3|m4a)$/i.test(job.title || '');
  if (isAudio) {
    const isM4a =
      job.phase === 'finalizing_m4a' ||
      job.audioFormat === 'm4a' ||
      /\.m4a$/i.test(job.title || '') ||
      /m4a/i.test(job.qualityLabel || '');
    return isM4a
      ? tr('phaseFinalizingM4a', { engine: engineTag })
      : tr('phaseConvertingMp3', { engine: engineTag });
  }
  return tr('phaseMergingMp4', { engine: engineTag });
}

function statusLabelForJob(job) {
  switch (job.status) {
    case 'downloading': {
      const parts = [`${Math.round(job.percent || 0)}%`];
      if (job.downloadedBytes > 0) parts.push(formatBytesShort(job.downloadedBytes));
      if (job.speed) parts.push(job.speed);
      if (job.eta) parts.push(`ETA ${job.eta}`);
      return `${tr('phaseDownloading')} • ${parts.join(' • ')}`;
    }
    case 'merging': {
      const label = phaseTitleForJob(job);
      const parts = [];
      if (typeof job.phasePercent === 'number' && job.phasePercent > 0) {
        parts.push(`${Math.round(job.phasePercent)}%`);
      }
      if (typeof job.processedSec === 'number' && job.processedSec > 0.5) {
        const cur = formatDurationText(job.processedSec);
        const tot = job.totalSec > 0 ? formatDurationText(job.totalSec) : '';
        parts.push(tot ? `${cur}/${tot}` : cur);
      }
      if (job.outputBytes > 0) {
        parts.push(formatBytesShort(job.outputBytes));
      }
      if (job.speed) {
        parts.push(job.speed);
      }
      if (parts.length === 0 && job.phaseStartedAt) {
        const elapsed = Math.max(1, Math.floor((Date.now() - job.phaseStartedAt) / 1000));
        parts.push(`${elapsed}s`);
      }
      return parts.length > 0 ? `${label} • ${parts.join(' • ')}` : `${label}...`;
    }
    case 'completed': {
      const sz = job.fileSize ? ` • ${formatBytesShort(job.fileSize)}` : '';
      return `${tr('statusCompleted')}${sz}`;
    }
    case 'canceled':
      return tr('statusCanceled');
    case 'failed':
      return tr('statusFailed');
    default:
      return job.status;
  }
}

function progressFillClassForJob(job) {
  if (job.status === 'completed') return 'progress-fill done';
  if (job.status === 'failed') return 'progress-fill failed';
  if (job.status === 'merging') {
    return job.engine === 'wasm' ? 'progress-fill active-phase wasm' : 'progress-fill active-phase';
  }
  return 'progress-fill';
}

function buildJobCard(job) {
  const card = document.createElement('div');
  card.className = 'job-card';
  card.dataset.jobId = job.id;
  card.dataset.jobStatus = job.status;
  card.dataset.lang = currentLang;

  const header = document.createElement('div');
  header.className = 'job-header';

  const title = document.createElement('div');
  title.className = 'job-title';
  title.textContent = job.title || 'Video';

  const badges = document.createElement('div');
  badges.className = 'job-badges';

  const enginePill = document.createElement('span');
  enginePill.className = `job-engine-pill ${job.engine === 'wasm' ? 'wasm' : ''}`;
  enginePill.textContent = job.engine === 'wasm' ? 'WASM' : 'yt-dlp';

  const qual = document.createElement('span');
  qual.className = 'job-quality';
  qual.textContent = globalThis.DropBotI18n
    ? globalThis.DropBotI18n.localizeOptionLabel({ shortLabel: job.qualityLabel || 'MP4' }, currentLang)
    : job.qualityLabel || 'MP4';

  badges.appendChild(enginePill);
  badges.appendChild(qual);
  header.appendChild(title);
  header.appendChild(badges);

  const track = document.createElement('div');
  track.className = 'progress-track';
  const fill = document.createElement('div');
  fill.className = progressFillClassForJob(job);
  fill.style.width = `${Math.max(2, Math.min(100, job.percent || 0))}%`;
  track.appendChild(fill);

  const footer = document.createElement('div');
  footer.className = 'job-footer';

  const statusSpan = document.createElement('span');
  statusSpan.className = 'job-status-text';
  statusSpan.textContent = statusLabelForJob(job);
  footer.appendChild(statusSpan);

  const actionWrap = document.createElement('div');
  actionWrap.className = 'job-actions-inline';
  if (Array.isArray(job.logs) && job.logs.length > 0) {
    const logBtn = document.createElement('button');
    logBtn.type = 'button';
    logBtn.className = 'btn btn-ghost btn-xs';
    logBtn.textContent = '📄 Log';
    logBtn.title = tr('logBtnTitle');
    logBtn.addEventListener('click', () => {
      if (expandedLogJobIds.has(job.id)) expandedLogJobIds.delete(job.id);
      else expandedLogJobIds.add(job.id);
      const box = card.querySelector('.job-log-box');
      if (box) box.classList.toggle('hidden', !expandedLogJobIds.has(job.id));
    });
    actionWrap.appendChild(logBtn);
  }
  if (job.status === 'downloading' || job.status === 'merging') {
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-ghost btn-xs';
    cancelBtn.textContent = tr('cancelBtn');
    cancelBtn.addEventListener('click', async () => {
      await sendBg({ type: 'COMPANION_CANCEL_JOB', jobId: job.id });
      refreshJobs();
    });
    actionWrap.appendChild(cancelBtn);
  } else if (job.status === 'completed' && (job.outputPath || typeof job.chromeDownloadId === 'number')) {
    const revealBtn = document.createElement('button');
    revealBtn.type = 'button';
    revealBtn.className = 'btn btn-secondary btn-xs';
    revealBtn.textContent = tr('showFileBtn');
    revealBtn.addEventListener('click', async () => {
      const r = await sendBg({ type: 'COMPANION_REVEAL_JOB', jobId: job.id });
      if (!r?.data?.ok) showToast(r?.data?.error || tr('fileNotFound'), true);
    });
    actionWrap.appendChild(revealBtn);
  }
  footer.appendChild(actionWrap);

  card.appendChild(header);
  card.appendChild(track);
  card.appendChild(footer);

  if (job.error) {
    const errEl = document.createElement('div');
    errEl.className = 'job-error';
    errEl.textContent = job.error;
    card.appendChild(errEl);
  }

  if (Array.isArray(job.logs) && job.logs.length > 0) {
    const logBox = document.createElement('pre');
    logBox.className = `job-log-box${expandedLogJobIds.has(job.id) ? '' : ' hidden'}`;
    logBox.textContent = job.logs.join('\n');
    card.appendChild(logBox);
  }
  return card;
}

function renderJobs(jobs) {
  const list = document.getElementById('jobsList');
  const empty = document.getElementById('jobsEmpty');
  const badge = document.getElementById('downloadsBadge');

  const activeCount = jobs.filter((j) => j.status === 'downloading' || j.status === 'merging').length;
  const completedNow = jobs.filter((j) => j.status === 'completed').length;
  if (completedNow > lastSeenCompletedInPopup) {
    lastSeenCompletedInPopup = completedNow;
    refreshSupportUI();
  } else if (completedNow < lastSeenCompletedInPopup) {
    lastSeenCompletedInPopup = completedNow;
  }
  if (activeCount > 0) {
    badge.textContent = String(activeCount);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  if (!jobs.length) {
    empty.classList.remove('hidden');
    if (list.childElementCount > 0) list.innerHTML = '';
    return;
  }

  empty.classList.add('hidden');

  // If the exact ordered list of job IDs + statuses matches the DOM, patch progress/text in place!
  const existingCards = Array.from(list.children);
  const canPatchInPlace =
    existingCards.length === jobs.length &&
    jobs.every((job, idx) => {
      const el = existingCards[idx];
      return (
        el &&
        el.dataset.jobId === job.id &&
        el.dataset.jobStatus === job.status &&
        el.dataset.lang === currentLang &&
        Boolean(el.querySelector('.job-error')) === Boolean(job.error) &&
        Boolean(el.querySelector('.job-log-box')) === Boolean(Array.isArray(job.logs) && job.logs.length > 0)
      );
    });

  if (canPatchInPlace) {
    jobs.forEach((job, idx) => {
      const card = existingCards[idx];
      const titleEl = card.querySelector('.job-title');
      if (titleEl && titleEl.textContent !== (job.title || 'Video')) {
        titleEl.textContent = job.title || 'Video';
      }
      const fill = card.querySelector('.progress-fill');
      if (fill) {
        const nextClass = progressFillClassForJob(job);
        if (fill.className !== nextClass) fill.className = nextClass;
        fill.style.width = `${Math.max(2, Math.min(100, job.percent || 0))}%`;
      }
      const statusSpan = card.querySelector('.job-status-text');
      if (statusSpan) {
        statusSpan.textContent = statusLabelForJob(job);
      }
      const errEl = card.querySelector('.job-error');
      if (errEl && job.error) {
        errEl.textContent = job.error;
      }
      const logBox = card.querySelector('.job-log-box');
      if (logBox && Array.isArray(job.logs)) {
        const txt = job.logs.join('\n');
        if (logBox.textContent !== txt) logBox.textContent = txt;
      }
    });
    return;
  }

  list.innerHTML = '';
  for (const job of jobs) {
    list.appendChild(buildJobCard(job));
  }
}

async function refreshDiagLogs(jobsSnapshot = null) {
  const box = document.getElementById('diagLogsBox');
  if (!box) return;
  const res = await sendBg({ type: 'GET_DIAG_LOGS' });
  const lines = Array.isArray(res?.logs) ? [...res.logs] : [];
  const seen = new Set(lines);
  if (Array.isArray(jobsSnapshot)) {
    for (const j of jobsSnapshot) {
      if (j.engine === 'companion' && Array.isArray(j.logs)) {
        for (const l of j.logs) {
          if (!seen.has(l)) {
            seen.add(l);
            lines.push(l);
          }
        }
      }
    }
  }
  const text = lines.length > 0 ? lines.slice(-140).join('\n') : tr('logsEmpty');
  if (text !== lastMergedLogsText) {
    lastMergedLogsText = text;
    box.textContent = text;
    box.scrollTop = box.scrollHeight;
  }
}

async function refreshJobs() {
  const res = await sendBg({ type: 'COMPANION_JOBS' });
  if (res?.reachable && res?.data?.ok) {
    const jobs = res.data.jobs || [];
    renderJobs(jobs);
    if (document.getElementById('tab-settings')?.classList.contains('active')) {
      refreshDiagLogs(jobs);
    }
  }
}

async function refreshActiveTab({ autoProbe = false } = {}) {
  const tabRes = await sendBg({ type: 'GET_TAB_STATE' });
  if (tabRes?.ok) {
    renderTabState(tabRes);
    if (
      autoProbe &&
      tabRes.isKnownPlatform &&
      currentEngineMode !== 'wasm' &&
      companionHealth?.binaries?.ytDlp
    ) {
      probeCurrentPage();
    }
  }
}

async function handleInstallOrUpdateYtDlp(btnEl, feedbackEl) {
  const originalText = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = tr('downloadingBtn');
  if (feedbackEl) {
    feedbackEl.className = 'field-feedback';
    feedbackEl.textContent = tr('ytdlpDownloadingMsg');
  }
  const res = await sendBg({ type: 'COMPANION_SETUP_YTDLP' });
  btnEl.disabled = false;
  btnEl.textContent = originalText;

  if (res?.reachable && res?.data?.ok) {
    updateHealthUI(res);
    const ver = res.data.installed?.version || res.data.binaries?.ytDlpVersion || '';
    showToast(tr('ytdlpReadyToast', { ver }));
    if (feedbackEl) {
      feedbackEl.textContent = tr('ytdlpInstalledMsg', { ver });
    }
    if (currentTabState?.isKnownPlatform) {
      probeCurrentPage();
    }
  } else {
    const errMsg = res?.data?.error || tr('ytdlpInstallErr');
    showToast(errMsg, true);
    if (feedbackEl) {
      feedbackEl.className = 'field-feedback error';
      feedbackEl.textContent = errMsg;
    }
  }
}

async function init() {
  applyStaticTranslations();

  if (isSidePanel) {
    document.body.classList.add('is-sidepanel');
    document.getElementById('openSidePanelBtn').classList.add('hidden');
  }

  // Open persistent Side Panel button
  document.getElementById('openSidePanelBtn').addEventListener('click', async () => {
    try {
      const win = await chrome.windows.getCurrent();
      if (chrome.sidePanel?.open && win?.id !== undefined) {
        await chrome.sidePanel.open({ windowId: win.id });
        window.close();
      } else {
        showToast(tr('sidePanelUnavailable'), true);
      }
    } catch (err) {
      showToast(err?.message || tr('sidePanelOpenError'), true);
    }
  });

  // Wire tab buttons
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Wire voluntary Ko-fi support touchpoints
  document.getElementById('headerSupportBtn')?.addEventListener('click', handleSupportClick);
  document.getElementById('supportBannerBtn')?.addEventListener('click', handleSupportClick);
  document.getElementById('settingsSupportBtn')?.addEventListener('click', handleSupportClick);
  document.getElementById('supportDismissBtn')?.addEventListener('click', handleSupportDismiss);
  document.getElementById('supportLaterBtn')?.addEventListener('click', handleSupportDismiss);

  // Wire buttons
  document.getElementById('retryHealthBtn').addEventListener('click', async () => {
    await checkHealth();
    if (companionHealth && currentTabState?.isKnownPlatform) {
      probeCurrentPage();
    }
  });

  document.getElementById('installYtDlpBtn').addEventListener('click', (e) => {
    handleInstallOrUpdateYtDlp(e.currentTarget, null);
  });

  document.getElementById('updateYtDlpBtn').addEventListener('click', (e) => {
    handleInstallOrUpdateYtDlp(e.currentTarget, document.getElementById('ytDlpFeedback'));
  });

  document.getElementById('probePageBtn').addEventListener('click', probeCurrentPage);

  document.getElementById('openFolderBtn').addEventListener('click', () => {
    sendBg({ type: 'COMPANION_OPEN_FOLDER' });
  });
  document.getElementById('settingsOpenFolderBtn').addEventListener('click', () => {
    sendBg({ type: 'COMPANION_OPEN_FOLDER' });
  });

  document.getElementById('clearJobsBtn').addEventListener('click', async () => {
    await sendBg({ type: 'COMPANION_CLEAR_JOBS' });
    refreshJobs();
  });

  document.getElementById('copyLogsBtn')?.addEventListener('click', async () => {
    await refreshDiagLogs();
    const text = document.getElementById('diagLogsBox')?.textContent || '';
    try {
      await navigator.clipboard.writeText(text);
      showToast(tr('logsCopiedToast'));
    } catch {
      showToast(tr('logsCopyManualToast'), true);
    }
  });

  document.getElementById('clearLogsBtn')?.addEventListener('click', async () => {
    await sendBg({ type: 'CLEAR_DIAG_LOGS' });
    lastMergedLogsText = '';
    const box = document.getElementById('diagLogsBox');
    if (box) box.textContent = tr('logsCleared');
    showToast(tr('logsClearedToast'));
  });

  document.getElementById('saveDirBtn').addEventListener('click', async () => {
    const input = document.getElementById('downloadDirInput');
    const fb = document.getElementById('dirSaveFeedback');
    const val = input.value.trim();
    if (!val) return;
    const res = await sendBg({ type: 'COMPANION_SAVE_CONFIG', downloadDir: val });
    if (res?.reachable && res?.data?.ok) {
      fb.className = 'field-feedback';
      fb.textContent = tr('saveDirSaved', { dir: res.data.config.downloadDir });
      input.value = res.data.config.downloadDir;
    } else {
      fb.className = 'field-feedback error';
      fb.textContent = res?.data?.error || tr('saveDirError');
    }
  });

  // Sync settings (uiLang + engineMode + overlayToggle)
  const stored = await chrome.storage.local.get({ showOverlayButton: true, engineMode: 'auto', uiLang: 'auto' });
  currentEngineMode = stored.engineMode || 'auto';
  currentUiLangPref = stored.uiLang || 'auto';
  currentLang = globalThis.DropBotI18n
    ? globalThis.DropBotI18n.resolveUiLanguage(currentUiLangPref)
    : 'en';
  applyStaticTranslations();

  const langSelect = document.getElementById('uiLangSelect');
  if (langSelect) {
    langSelect.value = currentUiLangPref;
    langSelect.addEventListener('change', async () => {
      currentUiLangPref = langSelect.value || 'auto';
      currentLang = globalThis.DropBotI18n
        ? globalThis.DropBotI18n.resolveUiLanguage(currentUiLangPref)
        : 'en';
      await chrome.storage.local.set({ uiLang: currentUiLangPref });
      applyStaticTranslations();
      lastRenderedTabSignature = '';
      lastMergedLogsText = '';
      if (lastHealthResponse) updateHealthUI(lastHealthResponse);
      if (currentTabState) renderTabState(currentTabState);
      refreshJobs();
      refreshSupportUI();
      refreshDiagLogs();
      showToast(tr('langSetToast', { name: langSelect.options[langSelect.selectedIndex].text }));
    });
  }

  const engineSelect = document.getElementById('engineModeSelect');
  engineSelect.value = currentEngineMode;
  engineSelect.addEventListener('change', async () => {
    currentEngineMode = engineSelect.value;
    await chrome.storage.local.set({ engineMode: currentEngineMode });
    showToast(tr('engineSetToast', { name: engineSelect.options[engineSelect.selectedIndex].text.split(' (')[0] }));
    await checkHealth();
  });

  const overlayToggle = document.getElementById('overlayToggle');
  overlayToggle.checked = stored.showOverlayButton !== false;
  overlayToggle.addEventListener('change', () => {
    chrome.storage.local.set({ showOverlayButton: overlayToggle.checked });
    showToast(tr(overlayToggle.checked ? 'overlayEnabledToast' : 'overlayDisabledToast'));
  });

  // Load health (auto-waking Native Host if registered!) & active tab state
  const healthRes = await checkHealth();
  await refreshActiveTab({ autoProbe: Boolean(healthRes?.reachable && healthRes?.data?.binaries?.ytDlp) });
  refreshJobs();
  refreshSupportUI();

  // In Side Panel mode, automatically refresh when user switches tabs or navigates in the active tab!
  if (isSidePanel) {
    chrome.tabs.onActivated.addListener(() => {
      refreshActiveTab({ autoProbe: true });
    });
    chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
      if (tab?.active && (changeInfo.status === 'complete' || changeInfo.url)) {
        refreshActiveTab({ autoProbe: false });
      }
    });
  }

  jobsPollTimer = setInterval(async () => {
    refreshJobs();
    if (isSidePanel) {
      refreshActiveTab({ autoProbe: false });
    }
  }, 800);
}

window.addEventListener('unload', () => {
  if (jobsPollTimer) clearInterval(jobsPollTimer);
});

document.addEventListener('DOMContentLoaded', init);
