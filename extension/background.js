import { parseHlsPlaylist } from './lib/hlsParser.mjs';
import { parseDashManifest } from './lib/dashParser.mjs';
import { cleanMediaTitle } from './lib/smartNaming.mjs';
import { STORE_BUILD, RESTRICTED_HOST_REGEX } from './lib/buildConfig.mjs';
import {
  KOFI_URL,
  normalizeSupportStats,
  shouldShowSupportBanner,
  applyCompletedDownload,
  applySupportDismissed,
  applySupportClicked,
} from './lib/supportLogic.mjs';
import { resolveUiLanguage, t as translate } from './lib/i18n.mjs';

const COMPANION_BASE = 'http://127.0.0.1:48721';
const NATIVE_HOST_NAME = 'com.bravevideodownloader.companion';
const MAX_STREAMS_PER_TAB = 30;
const MIN_DIRECT_BYTES = 150000; // 150 KB

const KNOWN_PLATFORM_PATTERNS = [
  /^https?:\/\/(www\.|m\.|music\.)?youtube\.com\/(watch|shorts|live|embed)\b/i,
  /^https?:\/\/youtu\.be\/[^/?#]+/i,
  /^https?:\/\/(www\.|player\.)?vimeo\.com\//i,
  /^https?:\/\/(www\.|m\.)?twitch\.tv\//i,
  /^https?:\/\/clips\.twitch\.tv\//i,
  /^https?:\/\/(www\.|m\.|vm\.)?tiktok\.com\//i,
  /^https?:\/\/(www\.)?instagram\.com\/(reel|reels|p|tv|stories)\//i,
  /^https?:\/\/(www\.|mobile\.)?(twitter|x)\.com\/[^/]+\/status\//i,
  /^https?:\/\/(www\.|old\.|new\.)?reddit\.com\/r\/[^/]+\/comments\//i,
  /^https?:\/\/(www\.|m\.)?facebook\.com\/(watch|reel|.*\/videos\/)/i,
  /^https?:\/\/fb\.watch\//i,
  /^https?:\/\/(www\.)?dailymotion\.com\/video\//i,
  /^https?:\/\/(www\.)?raiplay\.it\/video\//i,
  /^https?:\/\/(www\.)?rumble\.com\//i,
  /^https?:\/\/(www\.)?soundcloud\.com\//i,
  /^https?:\/\/(www\.)?bilibili\.com\/video\//i,
  /^https?:\/\/(www\.)?streamable\.com\//i,
  /^https?:\/\/(www\.)?loom\.com\/share\//i,
];

const IGNORE_URL_PATTERNS = [
  /googlevideo\.com\/videoplayback/i,
  /\.ttvnw\.net\/.*\.(ts|m4s)(\?|$)/i,
  /\/(seg|chunk|frag)[-_]?\d+/i,
  /\.(ts|m4s|cmfv|cmfa|vtt|srt|ass|key|jpg|jpeg|png|webp|gif|svg|ico|css|js|woff2?|ttf|json)(\?|$)/i,
  /[?&]bytestart=\d+/i,
];

const tabCache = new Map();
const tabWriteQueues = new Map();
const requestHeaderCache = new Map();
const inspectedUrlsByTab = new Map(); // tabId -> Set(url)

// In-Browser WASM jobs + Companion browser-handoff jobs + Diagnostic ring buffer
const wasmJobs = new Map(); // jobId -> job object
const chromeDownloadToWasmJob = new Map(); // chromeDownloadId -> jobId
const jobDnrRuleIds = new Map(); // jobId -> number[]
const pendingDownloadFilenames = new Map(); // downloadUrl -> desired filename
const companionJobMeta = new Map(); // companionJobId -> { tabId, deliveredToBrowser, chromeDownloadId, deliverViaBrowser }
const diagnosticLogs = []; // last 160 formatted lines across recent jobs

function pushDiagLog(jobId, text) {
  if (!text) return;
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const shortId = jobId ? String(jobId).slice(-6) : 'sys';
  const line = `[${hh}:${mm}:${ss}] [${shortId}] ${text}`;
  diagnosticLogs.push(line);
  if (diagnosticLogs.length > 160) diagnosticLogs.shift();
  const wJob = jobId ? wasmJobs.get(jobId) : null;
  if (wJob) {
    if (!Array.isArray(wJob.logs)) wJob.logs = [];
    wJob.logs.push(line);
    if (wJob.logs.length > 35) wJob.logs.shift();
  }
}

let nextDnrRuleId = 20000;
let dnrCounterSynced = false;
let wakePromise = null;
let offscreenCreatePromise = null;
let companionWatcherTimer = null;
let lastCompanionJobsSnapshot = [];
let completionBadgeClearTimer = null;
let supportStatsQueue = Promise.resolve();

async function getSupportStats() {
  try {
    const stored = await chrome.storage.local.get({ supportStats: {} });
    return normalizeSupportStats(stored.supportStats);
  } catch {
    return normalizeSupportStats({});
  }
}

function mutateSupportStats(mutator) {
  const next = supportStatsQueue
    .then(async () => {
      const current = await getSupportStats();
      const updated = normalizeSupportStats(await mutator(current));
      await chrome.storage.local.set({ supportStats: updated });
      return updated;
    })
    .catch(() => normalizeSupportStats({}));
  supportStatsQueue = next;
  return next;
}

function recordCompletedDownload(bytes = 0) {
  return mutateSupportStats((s) => applyCompletedDownload(s, bytes));
}

function storageKeyForTab(tabId) {
  return `tab_${tabId}`;
}

function emptyTabState(pageUrl = '', pageTitle = '') {
  return {
    pageUrl,
    pageTitle,
    pageThumbnail: '',
    drmDetected: false,
    streams: [],
    childVariantUrls: [],
    domVideos: [],
    embeds: [],
    updatedAt: Date.now(),
  };
}

function isRestrictedStoreHost(url) {
  if (!STORE_BUILD || !RESTRICTED_HOST_REGEX || !url || typeof url !== 'string') return false;
  try {
    return RESTRICTED_HOST_REGEX.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isKnownVideoPlatform(url) {
  if (!url || typeof url !== 'string') return false;
  if (STORE_BUILD) return false;
  return KNOWN_PLATFORM_PATTERNS.some((re) => re.test(url));
}

function normalizeUrlWithoutHash(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.toString();
  } catch {
    return url || '';
  }
}

async function getEngineMode() {
  if (STORE_BUILD) return 'wasm';
  try {
    const res = await chrome.storage.local.get({ engineMode: 'auto' });
    return res.engineMode || 'auto';
  } catch {
    return 'auto';
  }
}

async function getActiveLang() {
  try {
    const res = await chrome.storage.local.get({ uiLang: 'auto' });
    return resolveUiLanguage(res.uiLang || 'auto');
  } catch {
    return resolveUiLanguage('auto');
  }
}

async function getTabState(tabId) {
  if (tabCache.has(tabId)) {
    return tabCache.get(tabId);
  }
  const key = storageKeyForTab(tabId);
  try {
    const stored = await chrome.storage.session.get(key);
    if (stored && stored[key]) {
      const s = stored[key];
      if (!Array.isArray(s.childVariantUrls)) s.childVariantUrls = [];
      tabCache.set(tabId, s);
      return s;
    }
  } catch {}
  const fresh = emptyTabState();
  tabCache.set(tabId, fresh);
  return fresh;
}

function enqueueTabMutation(tabId, mutator) {
  const prev = tabWriteQueues.get(tabId) || Promise.resolve();
  const next = prev
    .then(async () => {
      const state = await getTabState(tabId);
      const result = await mutator(state);
      state.updatedAt = Date.now();
      tabCache.set(tabId, state);
      await chrome.storage.session.set({ [storageKeyForTab(tabId)]: state });
      await updateBadge(tabId, state);
      return result;
    })
    .catch(() => {});
  tabWriteQueues.set(tabId, next);
  return next;
}

async function deleteTabState(tabId) {
  tabCache.delete(tabId);
  tabWriteQueues.delete(tabId);
  inspectedUrlsByTab.delete(tabId);
  try {
    await chrome.storage.session.remove(storageKeyForTab(tabId));
  } catch {}
}

function setGlobalProgressBadge(text, color) {
  try {
    chrome.action.setBadgeBackgroundColor({ color });
    chrome.action.setBadgeText({ text });
  } catch {}
}

function clearGlobalProgressBadge() {
  try {
    chrome.action.setBadgeText({ text: '' });
  } catch {}
}

function refreshGlobalProgressBadge({ justCompleted = false } = {}) {
  const activeWasm = Array.from(wasmJobs.values()).filter(
    (j) => j.status === 'downloading' || j.status === 'merging'
  );
  const activeComp = (lastCompanionJobsSnapshot || []).filter(
    (j) => j.status === 'downloading' || j.status === 'merging'
  );
  const totalActive = activeWasm.length + activeComp.length;

  if (totalActive > 0) {
    if (completionBadgeClearTimer) {
      clearTimeout(completionBadgeClearTimer);
      completionBadgeClearTimer = null;
    }
    const color = activeWasm.length > 0 ? '#8b5cf6' : '#2563eb';
    if (totalActive > 1) {
      setGlobalProgressBadge(`${totalActive}↓`, color);
    } else {
      const only = activeWasm[0] || activeComp[0];
      const pct = Math.max(1, Math.min(99, Math.round(only.percent || 0)));
      setGlobalProgressBadge(`${pct}%`, color);
    }
    return;
  }

  if (justCompleted) {
    setGlobalProgressBadge('✓', '#10b981');
    if (completionBadgeClearTimer) clearTimeout(completionBadgeClearTimer);
    completionBadgeClearTimer = setTimeout(() => {
      completionBadgeClearTimer = null;
      refreshGlobalProgressBadge();
    }, 4500);
    return;
  }

  if (!completionBadgeClearTimer) {
    clearGlobalProgressBadge();
  }
}

async function updateBadge(tabId, state) {
  if (tabId < 0) return;
  try {
    const streamCount = Array.isArray(state.streams) ? state.streams.length : 0;
    const embedCount = Array.isArray(state.embeds) ? state.embeds.length : 0;
    const directDomCount = Array.isArray(state.domVideos)
      ? state.domVideos.filter((v) => v.src && !v.src.startsWith('blob:')).length
      : 0;
    const platformCount = isKnownVideoPlatform(state.pageUrl) ? 1 : 0;
    const total = streamCount + embedCount + directDomCount + platformCount;

    if (state.drmDetected && total === 0) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#d97706' });
      await chrome.action.setBadgeText({ tabId, text: 'DRM' });
    } else if (total > 0) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#fb542b' });
      await chrome.action.setBadgeText({ tabId, text: total > 99 ? '99+' : String(total) });
    } else {
      await chrome.action.setBadgeText({ tabId, text: '' });
    }
  } catch {}
}

function getHeaderValue(headers, name) {
  if (!Array.isArray(headers)) return '';
  const target = name.toLowerCase();
  for (const h of headers) {
    if (h.name && h.name.toLowerCase() === target) {
      return h.value || '';
    }
  }
  return '';
}

function parseTotalBytesFromHeaders(responseHeaders) {
  const contentRange = getHeaderValue(responseHeaders, 'content-range');
  if (contentRange) {
    const m = contentRange.match(/\/(\d+)\s*$/);
    if (m) {
      const total = Number(m[1]);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }
  const contentLength = Number(getHeaderValue(responseHeaders, 'content-length'));
  if (Number.isFinite(contentLength) && contentLength > 0) {
    return contentLength;
  }
  return 0;
}

function classifyStream(url, contentType, totalBytes, hintType = '') {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  if (url.startsWith(COMPANION_BASE)) return null;
  if (isRestrictedStoreHost(url)) return null;
  if (IGNORE_URL_PATTERNS.some((re) => re.test(url))) return null;

  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  if (
    ct === 'video/mp2t' ||
    ct === 'video/iso.segment' ||
    ct === 'text/html' ||
    ct === 'text/css' ||
    ct === 'application/javascript' ||
    ct === 'text/javascript' ||
    ct === 'application/json' ||
    ct.startsWith('image/')
  ) {
    return null;
  }

  let pathname = '';
  let filename = '';
  try {
    pathname = new URL(url).pathname.toLowerCase();
    filename = pathname.split('/').filter(Boolean).pop() || '';
  } catch {
    pathname = url.toLowerCase();
  }

  const isHlsContentType =
    ct === 'application/vnd.apple.mpegurl' ||
    ct === 'application/x-mpegurl' ||
    ct === 'audio/mpegurl' ||
    ct === 'audio/x-mpegurl';

  const isHlsUrl =
    /\.m3u8($|\?)/i.test(url) ||
    pathname.endsWith('.m3u8') ||
    /\/api\/playlist\/master\//i.test(pathname);

  const isHeuristicHls =
    !isHlsUrl &&
    !isHlsContentType &&
    /\/hls\/|\/manifest\/v\d+\/hls/i.test(pathname) &&
    !/\.(mp4|webm|mkv|mov|m4v|mp3|m4a)(\?|$)/i.test(url);

  if (hintType === 'hls' || isHlsContentType || isHlsUrl || isHeuristicHls) {
    // Only check the filename (never directory names like /masterclass-cmaf/) as tentative master hint
    const looksLikeVariant = /[_-]\d{3,4}p?\.(m3u8|mpd)$|[_-](audio|video|sub|captions|eng|ita)/i.test(filename);
    const tentativeMaster =
      !looksLikeVariant && /^(master|manifest|playlist|index)\b/i.test(filename);
    return {
      type: 'hls',
      isMaster: tentativeMaster,
      heuristic: isHeuristicHls,
      label: tentativeMaster ? 'HLS Master (.m3u8)' : 'HLS Stream (.m3u8)',
    };
  }

  if (hintType === 'dash' || /\.mpd($|\?)/i.test(url) || pathname.endsWith('.mpd') || ct === 'application/dash+xml') {
    return { type: 'dash', isMaster: true, heuristic: false, label: 'DASH Manifest (.mpd)' };
  }

  const isDirectExt = /\.(mp4|webm|mkv|mov|m4v|flv|mp3|m4a)($|\?)/i.test(url);
  const isVideoMime = ct.startsWith('video/') || ct === 'audio/mpeg' || ct === 'audio/mp4';

  if (hintType === 'direct' || isDirectExt || isVideoMime) {
    if (totalBytes > 0 && totalBytes < MIN_DIRECT_BYTES) {
      return null;
    }
    const extMatch = pathname.match(/\.([a-z0-9]{2,4})$/i);
    const ext = extMatch ? extMatch[1].toUpperCase() : (ct.startsWith('audio/') ? 'AUDIO' : 'VIDEO');
    return { type: 'direct', isMaster: false, heuristic: false, label: `${ext} Diretto` };
  }

  return null;
}

function streamPriority(s) {
  if (s.verifiedMaster) return 600;
  if (s.type === 'dash') return 450;
  if (s.type === 'hls' && s.isMaster) return 380;
  if (s.type === 'hls') return 250;
  return 100 + Math.min(120, (s.totalBytes || 0) / (1024 * 1024));
}

function sortAndTrimStreams(streams) {
  streams.sort((a, b) => {
    const diff = streamPriority(b) - streamPriority(a);
    if (diff !== 0) return diff;
    // Prefer older (master manifests are requested BEFORE child variants)
    return (a.detectedAt || 0) - (b.detectedAt || 0);
  });
  if (streams.length > MAX_STREAMS_PER_TAB) {
    streams.length = MAX_STREAMS_PER_TAB;
  }
}

// ===== Dynamic declarativeNetRequest Header Rules (directory prefix scoped, works in SW + Offscreen Workers) =====
function urlToDnrPrefix(u) {
  if (!u || typeof u !== 'string') return '';
  if (u.endsWith('*') && /^https?:\/\//i.test(u)) return u;
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return new URL('.', parsed.href).href + '*';
  } catch {
    return '';
  }
}

async function syncDnrRuleIdCounter() {
  if (dnrCounterSynced) return;
  dnrCounterSynced = true;
  try {
    const existing = await chrome.declarativeNetRequest.getSessionRules();
    let maxId = nextDnrRuleId;
    for (const r of existing || []) {
      if (typeof r.id === 'number' && r.id >= maxId) {
        maxId = r.id + 1;
      }
    }
    nextDnrRuleId = maxId > 900000 ? 20000 : maxId;
  } catch {}
}

async function addDnrHeaderRules(urlsOrPrefixes, headers = {}) {
  await syncDnrRuleIdCounter();
  const referer = headers.referer || '';
  const origin =
    headers.origin ||
    (referer
      ? (() => {
          try {
            return new URL(referer).origin;
          } catch {
            return '';
          }
        })()
      : '');
  const authorization = headers.authorization || '';
  const cookie = headers.cookie || '';

  const reqHeaders = [];
  if (referer && /^https?:\/\//i.test(referer)) {
    reqHeaders.push({ header: 'Referer', operation: 'set', value: referer });
  }
  if (origin && /^https?:\/\//i.test(origin)) {
    reqHeaders.push({ header: 'Origin', operation: 'set', value: origin });
  }
  if (authorization) {
    reqHeaders.push({ header: 'Authorization', operation: 'set', value: authorization });
  }
  if (cookie) {
    reqHeaders.push({ header: 'Cookie', operation: 'set', value: cookie });
  }
  if (reqHeaders.length === 0) return [];

  const prefixes = new Set();
  for (const u of urlsOrPrefixes || []) {
    const prefix = urlToDnrPrefix(u);
    if (prefix) {
      prefixes.add(prefix);
      if (prefixes.size >= 60) break;
    }
  }
  if (prefixes.size === 0) return [];

  const rules = [];
  const ruleIds = [];
  for (const prefix of prefixes) {
    const ruleId = nextDnrRuleId++;
    if (nextDnrRuleId > 900000) nextDnrRuleId = 20000;
    ruleIds.push(ruleId);
    rules.push({
      id: ruleId,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: reqHeaders,
      },
      condition: {
        urlFilter: prefix,
        resourceTypes: ['xmlhttprequest', 'other'],
      },
    });
  }

  try {
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: rules });
    return ruleIds;
  } catch (err) {
    console.warn('[DNR] Errore aggiunta regole sessione:', err?.message || err);
    return [];
  }
}

async function prepareHlsDnrRules(initialUrls, playlistsToInspect, effectiveHeaders) {
  const initialPrefixes = new Set();
  for (const u of initialUrls || []) {
    const p = urlToDnrPrefix(u);
    if (p) initialPrefixes.add(p);
  }
  const initialRuleIds = await addDnrHeaderRules(Array.from(initialPrefixes), effectiveHeaders);
  if (initialRuleIds.length === 0) return [];

  const extraPrefixes = new Set();
  const uniquePlaylists = Array.from(new Set((playlistsToInspect || []).filter(Boolean)));
  for (const plUrl of uniquePlaylists) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(plUrl, { signal: controller.signal });
      if (!res.ok) continue;
      const text = await res.text();
      if (!text.trimStart().startsWith('#EXTM3U')) continue;
      const parsed = parseHlsPlaylist(text, plUrl);
      for (const seg of parsed.segments || []) {
        const candidates = [seg.url, seg.map?.url, seg.key?.url];
        for (const c of candidates) {
          const p = urlToDnrPrefix(c);
          if (p && !initialPrefixes.has(p)) {
            extraPrefixes.add(p);
            if (extraPrefixes.size >= 60) break;
          }
        }
        if (extraPrefixes.size >= 60) break;
      }
    } catch {
      // Non-fatal: worker will still attempt download with initial rules
    } finally {
      clearTimeout(timer);
    }
  }

  if (extraPrefixes.size === 0) return initialRuleIds;
  const extraRuleIds = await addDnrHeaderRules(Array.from(extraPrefixes), effectiveHeaders);
  return [...initialRuleIds, ...extraRuleIds];
}

async function prepareDashDnrRules(initialUrls, dashUrl, effectiveHeaders) {
  const initialPrefixes = new Set();
  for (const u of initialUrls || []) {
    const p = urlToDnrPrefix(u);
    if (p) initialPrefixes.add(p);
  }
  const initialRuleIds = await addDnrHeaderRules(Array.from(initialPrefixes), effectiveHeaders);
  if (initialRuleIds.length === 0 || !dashUrl) return initialRuleIds;

  const extraPrefixes = new Set();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(dashUrl, { signal: controller.signal });
    if (res.ok) {
      const text = await res.text();
      if (/<MPD\b/i.test(text)) {
        const parsed = parseDashManifest(text, dashUrl);
        for (const u of parsed.segmentUrls || []) {
          const p = urlToDnrPrefix(u);
          if (p && !initialPrefixes.has(p)) {
            extraPrefixes.add(p);
            if (extraPrefixes.size >= 60) break;
          }
        }
      }
    }
  } catch {
    // Non-fatal: worker still proceeds with initial rules
  } finally {
    clearTimeout(timer);
  }

  if (extraPrefixes.size === 0) return initialRuleIds;
  const extraRuleIds = await addDnrHeaderRules(Array.from(extraPrefixes), effectiveHeaders);
  return [...initialRuleIds, ...extraRuleIds];
}

async function removeDnrHeaderRules(ruleIds) {
  if (!Array.isArray(ruleIds) || ruleIds.length === 0) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds });
  } catch {}
}

// ===== Background Manifest Inspector (verifies Master vs Media & suppresses child variants!) =====
async function inspectStreamManifest(tabId, streamEntry) {
  if (!streamEntry || (streamEntry.type !== 'hls' && streamEntry.type !== 'dash')) return;

  let seenSet = inspectedUrlsByTab.get(tabId);
  if (!seenSet) {
    seenSet = new Set();
    inspectedUrlsByTab.set(tabId, seenSet);
  }
  if (seenSet.has(streamEntry.url)) return;
  seenSet.add(streamEntry.url);

  const stateBefore = await getTabState(tabId);
  if (stateBefore.childVariantUrls?.includes(streamEntry.url)) {
    return;
  }

  const effectiveHeaders = {
    referer: streamEntry.headers?.referer || stateBefore.pageUrl || '',
    origin: streamEntry.headers?.origin || '',
    authorization: streamEntry.headers?.authorization || '',
    cookie: streamEntry.headers?.cookie || '',
  };
  const ruleIds = await addDnrHeaderRules([streamEntry.url], effectiveHeaders);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(streamEntry.url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return;

    const text = await res.text();
    const trimmed = text.trimStart();

    if (trimmed.startsWith('#EXTM3U')) {
      const parsed = parseHlsPlaylist(text, streamEntry.url);
      await enqueueTabMutation(tabId, (state) => {
        if (parsed.drmProtected) state.drmDetected = true;

        if (parsed.isMaster) {
          const childSet = new Set(state.childVariantUrls || []);
          for (const cu of parsed.childUrls || []) childSet.add(cu);
          state.childVariantUrls = Array.from(childSet).slice(-150);

          // Remove any child variants that arrived before or alongside this master playlist
          state.streams = state.streams.filter(
            (s) => s.url === streamEntry.url || !childSet.has(s.url)
          );

          const idx = state.streams.findIndex((s) => s.url === streamEntry.url);
          if (idx >= 0) {
            state.streams[idx] = {
              ...state.streams[idx],
              type: 'hls',
              verifiedMaster: true,
              isMaster: true,
              drmProtected: parsed.drmProtected,
              label: `HLS Master (${parsed.variants?.length || 1} risoluzioni)`,
              parsedOptions: parsed.options,
              variantsCount: parsed.variants?.length || 0,
            };
          }
        } else {
          // Single media playlist: drop it if it belongs to a known Master playlist!
          if ((state.childVariantUrls || []).includes(streamEntry.url)) {
            state.streams = state.streams.filter((s) => s.url !== streamEntry.url);
            return;
          }
          const idx = state.streams.findIndex((s) => s.url === streamEntry.url);
          if (idx >= 0) {
            state.streams[idx] = {
              ...state.streams[idx],
              type: 'hls',
              verifiedMaster: false,
              isMaster: false,
              drmProtected: parsed.drmProtected,
              duration: parsed.totalDuration || 0,
              label: 'HLS Stream (.m3u8)',
              parsedOptions: parsed.options,
            };
          }
        }
        sortAndTrimStreams(state.streams);
      });
      return;
    }

    if (/<MPD\b/i.test(trimmed)) {
      const parsed = parseDashManifest(text, streamEntry.url);
      await enqueueTabMutation(tabId, (state) => {
        if (parsed.drmProtected) state.drmDetected = true;
        const idx = state.streams.findIndex((s) => s.url === streamEntry.url);
        if (idx >= 0) {
          state.streams[idx] = {
            ...state.streams[idx],
            type: 'dash',
            verifiedMaster: true,
            isMaster: true,
            drmProtected: parsed.drmProtected,
            duration: parsed.duration || 0,
            label: `DASH Master (${parsed.representations?.length || 1} risoluzioni)`,
            parsedOptions: parsed.options,
          };
        }
        sortAndTrimStreams(state.streams);
      });
      return;
    }

    // Heuristic URL was not actually an HLS/DASH manifest — prune false positive
    if (streamEntry.heuristic) {
      await enqueueTabMutation(tabId, (state) => {
        state.streams = state.streams.filter((s) => s.url !== streamEntry.url);
      });
    }
  } catch {
    // Ignore transient inspection errors; user can still probe manually
  } finally {
    await removeDnrHeaderRules(ruleIds);
  }
}

function recordStreamInTab(tabId, streamEntry) {
  return enqueueTabMutation(tabId, async (state) => {
    if (!state.pageUrl) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab) {
          state.pageUrl = tab.url || '';
          state.pageTitle = tab.title || '';
        }
      } catch {}
    }

    if (isRestrictedStoreHost(state.pageUrl) || isRestrictedStoreHost(streamEntry.url)) {
      return;
    }

    // Suppress known child variant playlists of an already-discovered Master Playlist!
    if ((state.childVariantUrls || []).includes(streamEntry.url)) {
      return;
    }

    if (!streamEntry.headers.referer && state.pageUrl) {
      streamEntry.headers.referer = state.pageUrl;
    }

    const existingIdx = state.streams.findIndex((s) => s.url === streamEntry.url);
    if (existingIdx >= 0) {
      const prev = state.streams[existingIdx];
      streamEntry.totalBytes = Math.max(prev.totalBytes || 0, streamEntry.totalBytes || 0);
      streamEntry.verifiedMaster = prev.verifiedMaster;
      streamEntry.parsedOptions = prev.parsedOptions;
      streamEntry.duration = prev.duration;
      if (prev.verifiedMaster) {
        streamEntry.isMaster = true;
        streamEntry.label = prev.label;
      }
      if (!streamEntry.headers.referer && prev.headers?.referer) {
        streamEntry.headers.referer = prev.headers.referer;
      }
      if (!streamEntry.headers.authorization && prev.headers?.authorization) {
        streamEntry.headers.authorization = prev.headers.authorization;
      }
      if (!streamEntry.headers.cookie && prev.headers?.cookie) {
        streamEntry.headers.cookie = prev.headers.cookie;
      }
      state.streams[existingIdx] = streamEntry;
    } else {
      state.streams.push(streamEntry);
    }

    sortAndTrimStreams(state.streams);
  }).then(() => {
    if (streamEntry.type === 'hls' || streamEntry.type === 'dash') {
      inspectStreamManifest(tabId, streamEntry);
    }
  });
}

// ===== WebRequest Stream Sniffer =====
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.initiator && details.initiator.startsWith('chrome-extension://')) return;
    if (details.url.startsWith(COMPANION_BASE)) return;

    const referer = getHeaderValue(details.requestHeaders, 'referer');
    const origin = getHeaderValue(details.requestHeaders, 'origin');
    const userAgent = getHeaderValue(details.requestHeaders, 'user-agent');
    const authorization = getHeaderValue(details.requestHeaders, 'authorization');
    const cookie = getHeaderValue(details.requestHeaders, 'cookie');

    if (referer || origin || userAgent || authorization || cookie) {
      requestHeaderCache.set(details.requestId, {
        referer,
        origin,
        userAgent,
        authorization,
        cookie,
        ts: Date.now(),
      });
      if (requestHeaderCache.size > 400) {
        const cutoff = Date.now() - 60000;
        for (const [reqId, entry] of requestHeaderCache.entries()) {
          if (entry.ts < cutoff) requestHeaderCache.delete(reqId);
        }
      }
    }
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.initiator && details.initiator.startsWith('chrome-extension://')) return;
    if (details.statusCode < 200 || details.statusCode >= 400) return;

    const contentType = getHeaderValue(details.responseHeaders, 'content-type');
    const totalBytes = parseTotalBytesFromHeaders(details.responseHeaders);
    const classified = classifyStream(details.url, contentType, totalBytes);
    const reqHeaders = requestHeaderCache.get(details.requestId) || {};
    requestHeaderCache.delete(details.requestId);

    if (!classified) return;

    recordStreamInTab(details.tabId, {
      url: details.url,
      type: classified.type,
      isMaster: classified.isMaster,
      heuristic: Boolean(classified.heuristic),
      verifiedMaster: false,
      label: classified.label,
      contentType: (contentType || '').split(';')[0].trim(),
      totalBytes: totalBytes || 0,
      headers: {
        referer: reqHeaders.referer || '',
        origin: reqHeaders.origin || '',
        authorization: reqHeaders.authorization || '',
        cookie: reqHeaders.cookie || '',
        userAgent: reqHeaders.userAgent || navigator.userAgent,
      },
      detectedAt: Date.now(),
    });
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['responseHeaders', 'extraHeaders']
);

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    enqueueTabMutation(tabId, (state) => {
      const prevNorm = normalizeUrlWithoutHash(state.pageUrl);
      const nextNorm = normalizeUrlWithoutHash(changeInfo.url);
      if (prevNorm && prevNorm !== nextNorm) {
        state.streams = [];
        state.childVariantUrls = [];
        state.domVideos = [];
        state.embeds = [];
        state.drmDetected = false;
        state.pageThumbnail = '';
        inspectedUrlsByTab.delete(tabId);
      }
      state.pageUrl = changeInfo.url;
      if (tab?.title) state.pageTitle = tab.title;
    });
  } else if (changeInfo.title) {
    enqueueTabMutation(tabId, (state) => {
      state.pageTitle = changeInfo.title;
      if (tab?.url && !state.pageUrl) state.pageUrl = tab.url;
    });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  deleteTabState(tabId);
});

// ===== Guaranteed Clean Filenames in Brave Native Downloads =====
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId !== chrome.runtime.id) {
    return;
  }
  const desired = pendingDownloadFilenames.get(item.finalUrl) || pendingDownloadFilenames.get(item.url);
  if (desired) {
    pendingDownloadFilenames.delete(item.finalUrl);
    pendingDownloadFilenames.delete(item.url);
    suggest({ filename: desired, conflictAction: 'uniquify' });
  } else {
    suggest();
  }
});

// ===== Netscape Cookie Exporter (for Companion yt-dlp) =====
async function exportCookiesForUrls(urls) {
  const validUrls = [];
  const domainsToCheck = new Set();

  for (const raw of urls) {
    if (!raw || typeof raw !== 'string') continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        validUrls.push(parsed.toString());
        const parts = parsed.hostname.split('.');
        if (parts.length >= 2) {
          domainsToCheck.add(parts.slice(-2).join('.'));
        }
      }
    } catch {}
  }

  const cookieMap = new Map();
  const addCookie = (c) => {
    if (!c || !c.name) return;
    cookieMap.set(`${c.domain}|${c.path}|${c.name}`, c);
  };

  for (const u of validUrls) {
    try {
      const list = await chrome.cookies.getAll({ url: u });
      for (const c of list) addCookie(c);
    } catch {}
  }
  for (const d of domainsToCheck) {
    try {
      const list = await chrome.cookies.getAll({ domain: d });
      for (const c of list) addCookie(c);
    } catch {}
  }

  if (cookieMap.size === 0) return '';

  const lines = ['# Netscape HTTP Cookie File', ''];
  for (const c of cookieMap.values()) {
    const rawDomain = String(c.domain || '').replace(/[\r\n\t]/g, '');
    if (!rawDomain) continue;
    const domain = c.hostOnly
      ? rawDomain.replace(/^\./, '')
      : (rawDomain.startsWith('.') ? rawDomain : '.' + rawDomain);
    const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const cookiePath = String(c.path || '/').replace(/[\r\n\t]/g, '') || '/';
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const expiry = c.expirationDate ? Math.floor(c.expirationDate) : 0;
    const name = String(c.name || '').replace(/[\r\n\t]/g, '');
    const value = String(c.value || '').replace(/[\r\n\t]/g, '');
    if (!name) continue;
    lines.push(`${domain}\t${includeSubdomains}\t${cookiePath}\t${secure}\t${expiry}\t${name}\t${value}`);
  }

  return lines.join('\n') + '\n';
}

// ===== Companion HTTP + Automatic Native Messaging Auto-Wake =====
async function callCompanionRaw(endpoint, { method = 'GET', body = null, timeoutMs = 60000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const init = { method, headers: {}, signal: controller.signal };
    if (body !== null) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${COMPANION_BASE}${endpoint}`, init);
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    return { reachable: true, status: res.status, data };
  } catch (err) {
    return {
      reachable: false,
      status: 0,
      data: {
        ok: false,
        offline: true,
        error: err.name === 'AbortError' ? 'Timeout connessione al companion.' : 'Companion locale non raggiungibile.',
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

function sendNativeWake() {
  return new Promise((resolve) => {
    try {
      if (!chrome.runtime.sendNativeMessage) {
        resolve({ ok: false, error: 'Native Messaging non supportato.' });
        return;
      }
      chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'wake' }, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false, error: 'Risposta vuota dal Native Host.' });
      });
    } catch (err) {
      resolve({ ok: false, error: err?.message || 'Errore Native Messaging.' });
    }
  });
}

async function ensureCompanionAwake() {
  const quick = await callCompanionRaw('/api/health', { timeoutMs: 700 });
  if (quick.reachable && quick.data?.ok) {
    return { ...quick, nativeWoken: false };
  }

  if (!wakePromise) {
    wakePromise = sendNativeWake().finally(() => {
      wakePromise = null;
    });
  }

  const nativeRes = await wakePromise;
  if (nativeRes?.ok) {
    if (nativeRes.health?.ok) {
      return { reachable: true, status: 200, data: nativeRes.health, nativeWoken: true };
    }
    const afterWake = await callCompanionRaw('/api/health', { timeoutMs: 2500 });
    return { ...afterWake, nativeWoken: true };
  }

  return {
    reachable: false,
    status: 0,
    nativeError: nativeRes?.error || '',
    data: { ok: false, offline: true, error: nativeRes?.error || 'Native Host non registrato.' },
  };
}

async function callCompanionWithWake(endpoint, opts = {}) {
  const mode = await getEngineMode();
  if (mode === 'wasm') {
    return { reachable: false, status: 0, data: { ok: false, offline: true, wasmOnly: true } };
  }
  const first = await callCompanionRaw(endpoint, opts);
  if (first.reachable) return first;

  const wake = await ensureCompanionAwake();
  if (!wake.reachable) return wake;
  return callCompanionRaw(endpoint, opts);
}

// ===== Background Companion Job Watcher (updates badge & delivers finished files to Brave Downloads!) =====
function notifyTabToast(tabId, text, isError = false) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  try {
    chrome.tabs.sendMessage(tabId, { type: 'PAGE_TOAST', text, isError }).catch?.(() => {});
  } catch {}
}

function startCompanionJobWatcher() {
  if (companionWatcherTimer) return;
  companionWatcherTimer = setInterval(async () => {
    const res = await callCompanionRaw('/api/jobs', { timeoutMs: 2000 });
    if (!res.reachable || !res.data?.ok) {
      clearInterval(companionWatcherTimer);
      companionWatcherTimer = null;
      lastCompanionJobsSnapshot = [];
      refreshGlobalProgressBadge();
      return;
    }

    const jobs = res.data.jobs || [];
    lastCompanionJobsSnapshot = jobs;
    let anyActive = false;
    let anyJustCompleted = false;

    for (const job of jobs) {
      const meta = companionJobMeta.get(job.id);
      if (job.status === 'downloading' || job.status === 'merging') {
        anyActive = true;
      } else if (job.status === 'completed') {
        if (meta && !meta.countedForSupport) {
          meta.countedForSupport = true;
          recordCompletedDownload(job.fileSize || 0);
        }
        if (meta?.deliverViaBrowser && !meta.deliveredToBrowser) {
          meta.deliveredToBrowser = true;
          anyJustCompleted = true;
          const fileUrl = `${COMPANION_BASE}/api/jobs/${encodeURIComponent(job.id)}/file?token=${encodeURIComponent(job.fileToken || '')}`;
          const safeFilename = job.title || 'video.mp4';
          pendingDownloadFilenames.set(fileUrl, safeFilename);
          try {
            const dlId = await chrome.downloads.download({
              url: fileUrl,
              filename: safeFilename,
              conflictAction: 'uniquify',
              saveAs: false,
            });
            meta.chromeDownloadId = dlId;
            const lang = await getActiveLang();
            notifyTabToast(
              meta.tabId,
              translate(lang, job.mode === 'audio' ? 'toastCompDoneAudio' : 'toastCompDoneVideo')
            );
          } catch (err) {
            const lang = await getActiveLang();
            notifyTabToast(meta.tabId, translate(lang, 'toastSaveError', { error: err.message }), true);
          }
        }
      } else if (job.status === 'failed' && meta && !meta.notifiedError) {
        meta.notifiedError = true;
        notifyTabToast(meta.tabId, job.error || 'Download fallito', true);
      }
    }

    if (anyActive) {
      refreshGlobalProgressBadge();
    } else {
      clearInterval(companionWatcherTimer);
      companionWatcherTimer = null;
      lastCompanionJobsSnapshot = [];
      refreshGlobalProgressBadge({ justCompleted: anyJustCompleted });
    }
  }, 900);
}

// ===== Offscreen Document Lifecycle with Readiness Handshake =====
async function pingOffscreen() {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_PING' }, (res) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(res || null);
      });
    } catch {
      resolve(null);
    }
  });
}

async function ensureOffscreenDocument() {
  let exists = false;
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
    });
    exists = contexts.length > 0;
  }

  if (!exists) {
    if (!offscreenCreatePromise) {
      offscreenCreatePromise = chrome.offscreen
        .createDocument({
          url: 'offscreen/offscreen.html',
          reasons: ['WORKERS', 'BLOBS'],
          justification: 'Scaricamento e unione audio+video di flussi HLS/DASH in WebAssembly con OPFS',
        })
        .catch((err) => {
          if (!String(err?.message || err).includes('Only a single offscreen document')) {
            throw err;
          }
        })
        .finally(() => {
          offscreenCreatePromise = null;
        });
    }
    await offscreenCreatePromise;
  }

  // Wait until offscreen.js AND worker.js have finished loading & registered listeners!
  for (let i = 0; i < 40; i++) {
    const pong = await pingOffscreen();
    if (pong?.ok && pong.ready) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Timeout inizializzazione Offscreen Worker WASM.');
}

// ===== In-Browser Probing (HLS .m3u8, DASH .mpd, Direct MP4) =====
async function probeInBrowser({ url, pageUrl = '', pageTitle = '', headers = {} }) {
  if (!url || !/^https?:\/\//i.test(url)) {
    return { ok: false, message: 'URL non valido.' };
  }

  const effectiveHeaders = {
    referer: headers.referer || pageUrl || '',
    origin: headers.origin || '',
    authorization: headers.authorization || '',
    cookie: headers.cookie || '',
  };
  const ruleIds = await addDnrHeaderRules([url], effectiveHeaders);

  try {
    const cleanTitle = cleanMediaTitle(pageTitle || '', 'Video');
    const isHlsUrl = /\.m3u8(\?|$)|\/hls\/|\/api\/playlist\/master\//i.test(url);
    const isDashUrl = /\.mpd(\?|$)/i.test(url);

    if (isHlsUrl || isDashUrl) {
      const res = await fetch(url);
      if (!res.ok) {
        return { ok: false, message: `Impossibile leggere il manifest (HTTP ${res.status}).` };
      }
      const text = await res.text();
      const ct = (res.headers.get('content-type') || '').toLowerCase();

      if (text.trimStart().startsWith('#EXTM3U') || ct.includes('mpegurl')) {
        const parsed = parseHlsPlaylist(text, url);
        if (parsed.drmProtected) {
          return {
            ok: false,
            drmProtected: true,
            message: 'Questo flusso HLS utilizza crittografia DRM (Widevine/FairPlay) e non può essere scaricato.',
          };
        }
        return {
          ok: true,
          engine: 'wasm',
          drmProtected: false,
          videos: [
            {
              id: 'wasm-hls',
              title: cleanTitle,
              thumbnail: null,
              duration: parsed.totalDuration || 0,
              durationText: '',
              uploader: 'Motore interno WASM',
              webpageUrl: pageUrl || url,
              sourceUrl: url,
              extractor: 'WASM HLS',
              isLive: Boolean(parsed.isLive),
              options: parsed.options,
            },
          ],
        };
      }

      if (isDashUrl || ct.includes('dash+xml') || /<MPD\b/i.test(text)) {
        const parsed = parseDashManifest(text, url);
        if (parsed.drmProtected) {
          return {
            ok: false,
            drmProtected: true,
            message: 'Questo flusso DASH utilizza crittografia DRM (Widevine/PlayReady) e non può essere scaricato.',
          };
        }
        return {
          ok: true,
          engine: 'wasm',
          drmProtected: false,
          videos: [
            {
              id: 'wasm-dash',
              title: cleanTitle,
              thumbnail: null,
              duration: parsed.duration || 0,
              durationText: '',
              uploader: 'Motore interno WASM',
              webpageUrl: pageUrl || url,
              sourceUrl: url,
              extractor: 'WASM DASH',
              isLive: false,
              options: parsed.options,
            },
          ],
        };
      }
    }

    if (/\.(mp4|webm|mkv|mov|m4v|mp3|m4a)(\?|$)/i.test(url)) {
      const extMatch = url.match(/\.([a-z0-9]{2,4})(\?|$)/i);
      const ext = extMatch ? extMatch[1].toLowerCase() : 'mp4';
      return {
        ok: true,
        engine: 'wasm',
        drmProtected: false,
        videos: [
          {
            id: 'wasm-direct',
            title: cleanTitle,
            thumbnail: null,
            duration: 0,
            durationText: '',
            uploader: 'Download diretto browser',
            webpageUrl: pageUrl || url,
            sourceUrl: url,
            extractor: 'Diretto',
            isLive: false,
            options: [
              {
                id: 'direct-best',
                source: 'manifest',
                streamType: 'direct',
                mode: 'video',
                label: `File originale (.${ext.toUpperCase()}) • Video + Audio`,
                shortLabel: `${ext.toUpperCase()} Diretto`,
              },
              {
                id: 'audio-mp3',
                source: 'manifest',
                streamType: 'direct',
                mode: 'audio',
                audioFormat: 'mp3',
                label: 'Solo Audio — MP3 (192 kbps)',
                shortLabel: 'Solo Audio MP3',
              },
            ],
          },
        ],
      };
    }

    const lang = await getActiveLang();
    return {
      ok: false,
      message: translate(lang, 'wasmProbeFallbackMsg'),
    };
  } catch (err) {
    return { ok: false, message: `Errore analisi in-browser: ${err.message}` };
  } finally {
    await removeDnrHeaderRules(ruleIds);
  }
}

// ===== Start In-Browser WASM Download =====
async function startWasmDownload({
  url,
  pageUrl = '',
  pageTitle = '',
  title = '',
  formatOption = {},
  headers = {},
  sourceTabId = -1,
}) {
  const cleanTitle = cleanMediaTitle(title || pageTitle || '', 'Video');

  // Only bypass OPFS Worker streaming when the user explicitly requests raw browser download
  if (formatOption.engine === 'browser') {
    const extMatch = url.match(/\.([a-z0-9]{2,4})(\?|$)/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : 'mp4';
    const fname = `${cleanTitle}.${ext}`;
    pendingDownloadFilenames.set(url, fname);
    const downloadId = await chrome.downloads.download({
      url,
      filename: fname,
      conflictAction: 'uniquify',
      saveAs: false,
    });
    const id = `browser_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const job = {
      id,
      engine: 'wasm',
      url,
      title: fname,
      qualityLabel: formatOption.shortLabel || `${ext.toUpperCase()} Diretto`,
      mode: 'video',
      status: 'completed',
      percent: 100,
      speed: '',
      eta: '',
      chromeDownloadId: downloadId,
      outputPath: 'browser',
      fileSize: null,
      error: null,
      countedForSupport: true,
      createdAt: Date.now(),
    };
    wasmJobs.set(id, job);
    recordCompletedDownload(0);
    return { ok: true, job };
  }

  let streamType = formatOption.streamType || (
    /\.mpd(\?|$)/i.test(url) ? 'dash' : /\.m3u8(\?|$)|\/hls\/|\/api\/playlist\/master\//i.test(url) ? 'hls' : 'direct'
  );
  let videoPlaylistUrl = formatOption.videoPlaylistUrl || url;
  let audioPlaylistUrl = formatOption.audioPlaylistUrl || '';
  const mode = formatOption.mode === 'audio' ? 'audio' : 'video';
  const audioFormat = formatOption.audioFormat || 'mp3';

  const effectiveHeaders = {
    referer: headers.referer || pageUrl || '',
    origin: headers.origin || '',
    authorization: headers.authorization || '',
    cookie: headers.cookie || '',
  };

  if (streamType === 'hls' && !formatOption.videoPlaylistUrl) {
    const tempRules = await addDnrHeaderRules([url], effectiveHeaders);
    try {
      const res = await fetch(url);
      if (res.ok) {
        const parsed = parseHlsPlaylist(await res.text(), url);
        if (parsed.drmProtected) {
          return { ok: false, error: 'Flusso protetto da DRM: impossibile scaricare.' };
        }
        if (parsed.isMaster && parsed.variants.length > 0) {
          const cap = formatOption.nominalHeight || 9999;
          const chosen =
            parsed.variants.find((v) => v.nominalHeight > 0 && v.nominalHeight <= cap) ||
            parsed.variants[0];
          videoPlaylistUrl = chosen.url;
          audioPlaylistUrl = chosen.audioUrl || '';
        }
      }
    } finally {
      await removeDnrHeaderRules(tempRules);
    }
  }

  const jobId = `wasm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const qualityTag = formatOption.nominalHeight ? ` [${formatOption.nominalHeight}p]` : '';
  const directExtMatch = streamType === 'direct' ? url.match(/\.([a-z0-9]{2,4})(\?|$)/i) : null;
  const directExt = directExtMatch && ['mp4', 'webm', 'mkv', 'mov', 'm4v', 'mp3', 'm4a'].includes(directExtMatch[1].toLowerCase())
    ? directExtMatch[1].toLowerCase()
    : 'mp4';
  const ext = mode === 'audio' ? (audioFormat === 'm4a' ? 'm4a' : 'mp3') : directExt;
  const finalFilename = mode === 'audio' ? `${cleanTitle}.${ext}` : `${cleanTitle}${qualityTag}.${ext}`;

  const job = {
    id: jobId,
    engine: 'wasm',
    sourceTabId,
    url,
    title: finalFilename,
    qualityLabel: formatOption.shortLabel || (mode === 'audio' ? `Audio ${ext.toUpperCase()}` : `${ext.toUpperCase()} WASM`),
    mode,
    audioFormat: mode === 'audio' ? ext : null,
    status: 'downloading',
    phase: 'downloading',
    percent: 1,
    phasePercent: 0,
    processedSec: 0,
    totalSec: formatOption.duration || 0,
    downloadedBytes: 0,
    outputBytes: 0,
    phaseStartedAt: Date.now(),
    speed: '',
    eta: '',
    chromeDownloadId: null,
    outputPath: null,
    fileSize: null,
    error: null,
    logs: [],
    createdAt: Date.now(),
  };
  wasmJobs.set(jobId, job);
  pushDiagLog(jobId, `Avvio WASM (${streamType.toUpperCase()} | ${mode === 'audio' ? `Audio ${ext.toUpperCase()}` : job.qualityLabel}) -> ${finalFilename}`);

  let fallbackAudioPlaylistUrl = '';
  if (streamType === 'hls' && !audioPlaylistUrl && sourceTabId >= 0) {
    try {
      const tabState = await getTabState(sourceTabId);
      const candidates = [
        ...(tabState.streams || []).filter((s) => s.type === 'hls').map((s) => s.url),
        ...(tabState.childVariantUrls || []),
      ].filter(
        (u) =>
          u &&
          u !== url &&
          u !== videoPlaylistUrl &&
          /(^|[/_.-])(audio|aud|sound|aac|m4a|eng|ita)([/_.-]|\.(m3u8|m4a|aac)(\?|$)|$)/i.test(u)
      );
      const nonDolby = candidates.filter((u) => !/ec-?3|eac-?3|ac-?3|atmos/i.test(u));
      fallbackAudioPlaylistUrl = nonDolby[0] || candidates[0] || '';
    } catch {}
  }

  const dashTargetUrl = formatOption.dashUrl || url;
  const ruleIds = streamType === 'hls'
    ? await prepareHlsDnrRules(
        [url, videoPlaylistUrl, audioPlaylistUrl, fallbackAudioPlaylistUrl],
        [videoPlaylistUrl, audioPlaylistUrl, fallbackAudioPlaylistUrl],
        effectiveHeaders
      )
    : streamType === 'dash'
      ? await prepareDashDnrRules([url, dashTargetUrl], dashTargetUrl, effectiveHeaders)
      : await addDnrHeaderRules([url], effectiveHeaders);
  jobDnrRuleIds.set(jobId, ruleIds);

  try {
    await ensureOffscreenDocument();
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_START_JOB',
      job: {
        jobId,
        title: finalFilename,
        qualityLabel: job.qualityLabel,
        url,
        masterUrl: url,
        streamType,
        videoPlaylistUrl,
        audioPlaylistUrl,
        fallbackAudioPlaylistUrl,
        dashUrl: dashTargetUrl,
        dashVideoIdx: formatOption.dashVideoIdx || 0,
        dashAudioId: formatOption.dashAudioId || '',
        duration: formatOption.duration || 0,
        mode,
        audioFormat,
      },
    });
    refreshGlobalProgressBadge();
    return { ok: true, job };
  } catch (err) {
    await removeDnrHeaderRules(jobDnrRuleIds.get(jobId));
    jobDnrRuleIds.delete(jobId);
    job.status = 'failed';
    job.error = err?.message || 'Impossibile avviare il worker WASM.';
    refreshGlobalProgressBadge();
    return { ok: false, error: job.error, job };
  }
}

// Track Brave native download completion for WASM blobs so we clean OPFS/Blob immediately after save
chrome.downloads.onChanged.addListener((delta) => {
  const jobId = chromeDownloadToWasmJob.get(delta.id);
  if (!jobId) return;

  if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') {
    const job = wasmJobs.get(jobId);
    if (job) {
      if (delta.state.current === 'complete') {
        job.status = 'completed';
        job.percent = 100;
        job.outputPath = 'browser';
        if (!job.countedForSupport) {
          job.countedForSupport = true;
          recordCompletedDownload(job.fileSize || 0);
        }
        const totalSec = ((Date.now() - (job.createdAt || Date.now())) / 1000).toFixed(1);
        pushDiagLog(jobId, `Salvato nei Download di Brave ✓ (tempo totale: ${totalSec}s)`);
        refreshGlobalProgressBadge({ justCompleted: true });
        getActiveLang().then((lang) => {
          notifyTabToast(
            job.sourceTabId,
            translate(lang, job.mode === 'audio' ? 'toastWasmDoneAudio' : 'toastWasmDoneVideo')
          );
        });
      } else if (job.status !== 'canceled') {
        job.status = 'failed';
        job.error = translate(resolveUiLanguage('auto'), 'toastDownloadInterrupted');
        refreshGlobalProgressBadge();
      }
    }
    chromeDownloadToWasmJob.delete(delta.id);
    chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_CLEANUP_BLOB',
      jobId,
    }).catch?.(() => {});
  }
});

function buildQuickFormatOption(preset) {
  switch (preset) {
    case '1080p':
      return {
        id: 'quick-1080',
        mode: 'video',
        nominalHeight: 1080,
        selector: 'bestvideo[height<=1080]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best',
        shortLabel: '1080p MP4',
      };
    case '720p':
      return {
        id: 'quick-720',
        mode: 'video',
        nominalHeight: 720,
        selector: 'bestvideo[height<=720]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best',
        shortLabel: '720p MP4',
      };
    case '480p':
      return {
        id: 'quick-480',
        mode: 'video',
        nominalHeight: 480,
        selector: 'bestvideo[height<=480]+bestaudio[ext=m4a]/bestvideo[height<=480]+bestaudio/best[height<=480]/best',
        shortLabel: '480p MP4',
      };
    case 'audio-mp3':
      return {
        id: 'audio-mp3',
        mode: 'audio',
        audioFormat: 'mp3',
        selector: 'bestaudio/best',
        shortLabel: 'Solo Audio MP3',
      };
    default:
      return {
        id: 'best',
        mode: 'video',
        nominalHeight: 0,
        selector: 'bestvideo+bestaudio[ext=m4a]/bestvideo+bestaudio/best',
        shortLabel: 'Max MP4',
      };
  }
}

function pickBestParsedOptionForPreset(parsedOptions, preset) {
  if (!Array.isArray(parsedOptions) || parsedOptions.length === 0) return null;
  if (preset === 'audio-mp3') {
    return parsedOptions.find((o) => o.id === 'audio-mp3') || parsedOptions[0];
  }
  const capMap = { '1080p': 1080, '720p': 720, '480p': 480 };
  const cap = capMap[preset];
  if (!cap) return parsedOptions[0];
  const videoOpts = parsedOptions.filter((o) => o.mode === 'video' && o.nominalHeight > 0 && o.id !== 'best');
  const matching = videoOpts.find((o) => o.nominalHeight <= cap);
  return matching || videoOpts[videoOpts.length - 1] || parsedOptions[0];
}

function ensureCompanionFormatOption(opt = {}) {
  if (opt.selector) return opt;
  if (opt.mode === 'audio') {
    return {
      ...opt,
      selector: opt.audioFormat === 'm4a' ? 'bestaudio[ext=m4a]/bestaudio/best' : 'bestaudio/best',
    };
  }
  const cap = opt.nominalHeight > 0 && opt.id !== 'best' ? opt.nominalHeight : 0;
  const selector = cap
    ? `bestvideo[height<=${cap}]+bestaudio[ext=m4a]/bestvideo[height<=${cap}]+bestaudio/best[height<=${cap}]/best`
    : 'bestvideo+bestaudio[ext=m4a]/bestvideo+bestaudio/best';
  return { ...opt, selector };
}

// ===== Message Router =====
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.target === 'offscreen') return false;

  (async () => {
    switch (msg.type) {
      case 'WASM_HEARTBEAT': {
        sendResponse({ ok: true });
        return;
      }

      case 'WASM_JOB_LOG': {
        pushDiagLog(msg.jobId, msg.text);
        sendResponse({ ok: true });
        return;
      }

      case 'GET_DIAG_LOGS': {
        sendResponse({ ok: true, logs: diagnosticLogs.slice(-120) });
        return;
      }

      case 'CLEAR_DIAG_LOGS': {
        diagnosticLogs.length = 0;
        sendResponse({ ok: true });
        return;
      }

      case 'GET_SUPPORT_STATE': {
        const stats = await getSupportStats();
        sendResponse({
          ok: true,
          kofiUrl: KOFI_URL,
          stats,
          showBanner: shouldShowSupportBanner(stats),
        });
        return;
      }

      case 'DISMISS_SUPPORT_BANNER': {
        const stats = await mutateSupportStats((s) => applySupportDismissed(s));
        sendResponse({ ok: true, kofiUrl: KOFI_URL, stats, showBanner: false });
        return;
      }

      case 'CLICK_SUPPORT_LINK': {
        const stats = await mutateSupportStats((s) => applySupportClicked(s));
        if (msg.openTab !== false) {
          try {
            await chrome.tabs.create({ url: KOFI_URL });
          } catch {}
        }
        sendResponse({ ok: true, kofiUrl: KOFI_URL, stats, showBanner: false });
        return;
      }

      case 'WASM_JOB_PROGRESS': {
        const job = wasmJobs.get(msg.jobId);
        if (job && job.status !== 'canceled') {
          const prevStatus = job.status;
          const prevPhase = job.phase;
          job.status = msg.status || 'downloading';
          if (msg.phase) job.phase = msg.phase;
          if (job.status !== prevStatus || job.phase !== prevPhase) {
            job.phaseStartedAt = Date.now();
          }
          if (typeof msg.percent === 'number') {
            job.percent = msg.percent;
          }
          if (typeof msg.phasePercent === 'number') job.phasePercent = msg.phasePercent;
          if (typeof msg.processedSec === 'number') job.processedSec = msg.processedSec;
          if (typeof msg.totalSec === 'number' && msg.totalSec > 0) job.totalSec = msg.totalSec;
          if (typeof msg.downloadedBytes === 'number') job.downloadedBytes = msg.downloadedBytes;
          if (typeof msg.outputBytes === 'number') job.outputBytes = msg.outputBytes;
          if (msg.speed !== undefined) job.speed = msg.speed;
          refreshGlobalProgressBadge();
        }
        sendResponse({ ok: true });
        return;
      }

      case 'WASM_JOB_READY_TO_SAVE': {
        let job = wasmJobs.get(msg.jobId);
        await removeDnrHeaderRules(jobDnrRuleIds.get(msg.jobId));
        jobDnrRuleIds.delete(msg.jobId);

        if (job && job.status === 'canceled') {
          chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_CLEANUP_BLOB', jobId: msg.jobId }).catch?.(() => {});
          sendResponse({ ok: true });
          return;
        }

        if (!job) {
          const fallbackExt = msg.ext || 'mp4';
          const fallbackMode = msg.mode || (fallbackExt === 'mp3' || fallbackExt === 'm4a' ? 'audio' : 'video');
          job = {
            id: msg.jobId,
            engine: 'wasm',
            sourceTabId: -1,
            url: '',
            title: msg.title || `Video.${fallbackExt}`,
            qualityLabel: msg.qualityLabel || 'MP4 WASM',
            mode: fallbackMode,
            audioFormat: fallbackMode === 'audio' ? (msg.audioFormat || fallbackExt) : null,
            status: 'merging',
            phase: fallbackMode === 'audio' ? (fallbackExt === 'm4a' ? 'finalizing_m4a' : 'converting_mp3') : 'muxing_mp4',
            percent: 99,
            phasePercent: 99,
            processedSec: 0,
            totalSec: 0,
            downloadedBytes: 0,
            outputBytes: msg.fileSize || 0,
            phaseStartedAt: Date.now(),
            speed: '',
            eta: '',
            chromeDownloadId: null,
            outputPath: null,
            fileSize: msg.fileSize || null,
            error: null,
            createdAt: Date.now(),
          };
          wasmJobs.set(msg.jobId, job);
        }

        job.fileSize = msg.fileSize || null;
        job.percent = 99;
        pushDiagLog(msg.jobId, `Output pronto (${((msg.fileSize || 0) / 1048576).toFixed(2)} MB), invio a Brave Downloads...`);
        pendingDownloadFilenames.set(msg.blobUrl, job.title);
        try {
          const dlId = await chrome.downloads.download({
            url: msg.blobUrl,
            filename: job.title,
            conflictAction: 'uniquify',
            saveAs: false,
          });
          job.chromeDownloadId = dlId;
          chromeDownloadToWasmJob.set(dlId, msg.jobId);
        } catch (err) {
          job.status = 'failed';
          job.error = `Errore salvataggio file: ${err.message}`;
          refreshGlobalProgressBadge();
          chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_CLEANUP_BLOB', jobId: msg.jobId }).catch?.(() => {});
        }
        sendResponse({ ok: true });
        return;
      }

      case 'WASM_JOB_ERROR': {
        const job = wasmJobs.get(msg.jobId);
        await removeDnrHeaderRules(jobDnrRuleIds.get(msg.jobId));
        jobDnrRuleIds.delete(msg.jobId);
        if (job) {
          job.status = msg.canceled ? 'canceled' : 'failed';
          job.error = msg.canceled ? null : (msg.error || 'Errore WASM.');
          pushDiagLog(msg.jobId, msg.canceled ? 'Annullato dall\'utente.' : `ERRORE: ${job.error}`);
          if (!msg.canceled) notifyTabToast(job.sourceTabId, job.error, true);
        }
        refreshGlobalProgressBadge();
        sendResponse({ ok: true });
        return;
      }

      case 'REPORT_MAIN_STREAM': {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
          sendResponse({ ok: false });
          return;
        }
        if (isRestrictedStoreHost(msg.url) || isRestrictedStoreHost(msg.pageUrl) || isRestrictedStoreHost(sender.tab?.url)) {
          sendResponse({ ok: false });
          return;
        }
        const classified = classifyStream(msg.url, '', 0, msg.hintType || '');
        if (classified) {
          await recordStreamInTab(tabId, {
            url: msg.url,
            type: classified.type,
            isMaster: classified.isMaster,
            heuristic: Boolean(classified.heuristic),
            verifiedMaster: false,
            label: classified.label,
            contentType: '',
            totalBytes: 0,
            headers: {
              referer: msg.pageUrl || '',
              origin: '',
              authorization: '',
              cookie: '',
              userAgent: navigator.userAgent,
            },
            detectedAt: Date.now(),
          });
        }
        sendResponse({ ok: true });
        return;
      }

      case 'REPORT_PAGE_MEDIA': {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
          sendResponse({ ok: false });
          return;
        }
        if (isRestrictedStoreHost(msg.pageUrl) || isRestrictedStoreHost(sender.tab?.url)) {
          sendResponse({ ok: false });
          return;
        }
        await enqueueTabMutation(tabId, (state) => {
          if (sender.frameId === 0) {
            if (msg.pageUrl) state.pageUrl = msg.pageUrl;
            if (msg.pageTitle) state.pageTitle = msg.pageTitle;
            if (msg.pageThumbnail) state.pageThumbnail = msg.pageThumbnail;
          } else if (msg.pageThumbnail && !state.pageThumbnail) {
            state.pageThumbnail = msg.pageThumbnail;
          }
          if (msg.drmDetected) state.drmDetected = true;
          if (Array.isArray(msg.domVideos)) {
            const seen = new Set(state.domVideos.map((v) => v.src));
            for (const v of msg.domVideos) {
              if (v.src && !v.src.startsWith('blob:') && !seen.has(v.src)) {
                seen.add(v.src);
                state.domVideos.push(v);
              }
            }
            if (state.domVideos.length > 20) state.domVideos.length = 20;
          }
          if (Array.isArray(msg.embeds)) {
            const seenE = new Set(state.embeds.map((e) => e.url));
            for (const e of msg.embeds) {
              if (e.url && !seenE.has(e.url)) {
                seenE.add(e.url);
                state.embeds.push(e);
              }
            }
            if (state.embeds.length > 15) state.embeds.length = 15;
          }
        });
        sendResponse({ ok: true });
        return;
      }

      case 'GET_TAB_STATE': {
        let tabId = msg.tabId;
        let tab = null;
        if (typeof tabId !== 'number') {
          let tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tabs.length) {
            tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          }
          tab = tabs[0] || null;
          tabId = tab?.id;
        } else {
          try { tab = await chrome.tabs.get(tabId); } catch {}
        }

        if (typeof tabId !== 'number') {
          sendResponse({ ok: false, error: 'Nessuna scheda attiva.' });
          return;
        }

        const state = await getTabState(tabId);
        const pageUrl = tab?.url || state.pageUrl || '';
        const pageTitle = tab?.title || state.pageTitle || '';
        const restrictedSite = isRestrictedStoreHost(pageUrl);

        sendResponse({
          ok: true,
          tabId,
          pageUrl,
          pageTitle,
          pageThumbnail: restrictedSite ? '' : (state.pageThumbnail || ''),
          cleanTitle: cleanMediaTitle(pageTitle, 'Video'),
          isKnownPlatform: restrictedSite ? false : isKnownVideoPlatform(pageUrl),
          drmDetected: restrictedSite ? false : Boolean(state.drmDetected),
          storeBuild: STORE_BUILD,
          restrictedSite,
          streams: restrictedSite ? [] : (state.streams || []),
          domVideos: restrictedSite ? [] : (state.domVideos || []),
          embeds: restrictedSite ? [] : (state.embeds || []),
        });
        return;
      }

      case 'COMPANION_HEALTH': {
        const mode = await getEngineMode();
        if (mode === 'wasm') {
          sendResponse({
            reachable: false,
            engineMode: 'wasm',
            storeBuild: STORE_BUILD,
            wasmReady: true,
            extensionId: chrome.runtime.id,
            data: { ok: false, wasmOnly: true },
          });
          return;
        }
        const res = await ensureCompanionAwake();
        sendResponse({ ...res, engineMode: mode, storeBuild: STORE_BUILD, wasmReady: true, extensionId: chrome.runtime.id });
        return;
      }

      case 'COMPANION_SETUP_YTDLP': {
        const res = await callCompanionWithWake('/api/setup-ytdlp', { method: 'POST', body: {}, timeoutMs: 180000 });
        sendResponse(res);
        return;
      }

      case 'COMPANION_PROBE': {
        if (isRestrictedStoreHost(msg.url) || isRestrictedStoreHost(msg.pageUrl)) {
          const lang = await getActiveLang();
          sendResponse({
            reachable: true,
            status: 200,
            engine: 'wasm',
            data: {
              ok: false,
              restrictedSite: true,
              message: translate(lang, 'restrictedError'),
            },
          });
          return;
        }
        const mode = await getEngineMode();
        const preferWasm = mode === 'wasm' || msg.forceEngine === 'wasm';
        const cleanedTitle = cleanMediaTitle(msg.pageTitle || '', 'Video');

        if (!preferWasm) {
          const cookies = await exportCookiesForUrls([msg.url, msg.pageUrl]);
          const headers = {
            referer: msg.headers?.referer || msg.pageUrl || '',
            origin: msg.headers?.origin || '',
            authorization: msg.headers?.authorization || '',
            userAgent: msg.headers?.userAgent || navigator.userAgent,
          };
          const compRes = await callCompanionWithWake('/api/probe', {
            method: 'POST',
            body: {
              url: msg.url,
              pageUrl: msg.pageUrl || '',
              pageTitle: cleanedTitle,
              headers,
              cookies,
            },
            timeoutMs: 55000,
          });
          if (compRes.reachable) {
            sendResponse(compRes);
            return;
          }
          if (mode === 'companion') {
            sendResponse(compRes);
            return;
          }
        }

        const wasmRes = await probeInBrowser({
          url: msg.url,
          pageUrl: msg.pageUrl || '',
          pageTitle: cleanedTitle,
          headers: msg.headers || {},
        });
        sendResponse({ reachable: true, status: 200, engine: 'wasm', data: wasmRes });
        return;
      }

      case 'COMPANION_DOWNLOAD': {
        if (isRestrictedStoreHost(msg.url) || isRestrictedStoreHost(msg.pageUrl)) {
          const lang = await getActiveLang();
          sendResponse({
            reachable: true,
            engine: 'wasm',
            data: {
              ok: false,
              restrictedSite: true,
              error: translate(lang, 'restrictedError'),
            },
          });
          return;
        }
        const mode = await getEngineMode();
        const opt = msg.formatOption || {};
        const cleanedTitle = cleanMediaTitle(msg.title || msg.pageTitle || '', 'Video');
        const targetTabId = typeof msg.tabId === 'number' ? msg.tabId : (sender.tab?.id ?? -1);

        if (msg.directBrowserDownload && msg.url) {
          const res = await startWasmDownload({
            url: msg.url,
            pageUrl: msg.pageUrl,
            pageTitle: cleanedTitle,
            title: cleanedTitle,
            formatOption: { engine: 'browser', streamType: 'direct', mode: 'video', shortLabel: 'Diretto Brave' },
            headers: msg.headers || {},
            sourceTabId: targetTabId,
          });
          sendResponse({ reachable: true, data: res });
          return;
        }

        const useWasmOnly =
          mode === 'wasm' ||
          Boolean(opt.forceWasm) ||
          opt.engine === 'browser';

        if (!useWasmOnly) {
          const cookies = await exportCookiesForUrls([msg.url, msg.pageUrl]);
          const headers = {
            referer: msg.headers?.referer || msg.pageUrl || '',
            origin: msg.headers?.origin || '',
            authorization: msg.headers?.authorization || '',
            userAgent: msg.headers?.userAgent || navigator.userAgent,
          };
          const compOpt = ensureCompanionFormatOption(opt);
          const compRes = await callCompanionWithWake('/api/download', {
            method: 'POST',
            body: {
              url: msg.url,
              pageUrl: msg.pageUrl || '',
              pageTitle: cleanedTitle,
              title: cleanedTitle,
              thumbnail: msg.thumbnail || null,
              formatOption: compOpt,
              headers,
              cookies,
              deliverViaBrowser: true,
            },
            timeoutMs: 15000,
          });
          if (compRes.reachable && compRes.data?.ok && compRes.data.job) {
            pushDiagLog(compRes.data.job.id, `Avvio Companion Native (yt-dlp + FFmpeg | ${compRes.data.job.qualityLabel})`);
            companionJobMeta.set(compRes.data.job.id, {
              tabId: targetTabId,
              deliverViaBrowser: true,
              deliveredToBrowser: false,
              chromeDownloadId: null,
            });
            startCompanionJobWatcher();
            sendResponse(compRes);
            return;
          }
          if (compRes.reachable || mode === 'companion') {
            sendResponse(compRes);
            return;
          }
        }

        const wasmRes = await startWasmDownload({
          url: msg.url,
          pageUrl: msg.pageUrl || '',
          pageTitle: cleanedTitle,
          title: cleanedTitle,
          formatOption: opt,
          headers: msg.headers || {},
          sourceTabId: targetTabId,
        });
        sendResponse({ reachable: true, engine: 'wasm', data: wasmRes });
        return;
      }

      case 'COMPANION_QUICK_DOWNLOAD': {
        const mode = await getEngineMode();
        const tabId = sender.tab?.id ?? -1;
        const tabUrl = sender.tab?.url || msg.pageUrl || '';
        if (isRestrictedStoreHost(tabUrl) || isRestrictedStoreHost(msg.videoSrc)) {
          const lang = await getActiveLang();
          sendResponse({
            reachable: true,
            engine: 'wasm',
            data: {
              ok: false,
              restrictedSite: true,
              error: translate(lang, 'restrictedError'),
            },
          });
          return;
        }
        const tabTitle = cleanMediaTitle(sender.tab?.title || msg.pageTitle || '', 'Video');
        const state = tabId >= 0 ? await getTabState(tabId) : emptyTabState(tabUrl, tabTitle);

        let targetUrl = tabUrl;
        let targetHeaders = { referer: tabUrl, userAgent: navigator.userAgent };
        let targetStream = null;

        if (!isKnownVideoPlatform(tabUrl) || mode === 'wasm') {
          if (state.streams && state.streams.length > 0) {
            targetStream = state.streams.find((s) => s.verifiedMaster) || state.streams[0];
            targetUrl = targetStream.url;
            targetHeaders = targetStream.headers || targetHeaders;
          } else if (msg.videoSrc && /^https?:\/\//i.test(msg.videoSrc)) {
            targetUrl = msg.videoSrc;
          } else if (state.embeds && state.embeds.length > 0) {
            targetUrl = state.embeds[0].url;
          }
        }

        const preset = msg.preset || 'best';
        const formatOption = buildQuickFormatOption(preset);

        if (mode !== 'wasm') {
          const cookies = await exportCookiesForUrls([targetUrl, tabUrl]);
          const compRes = await callCompanionWithWake('/api/download', {
            method: 'POST',
            body: {
              url: targetUrl,
              pageUrl: tabUrl,
              pageTitle: tabTitle,
              title: tabTitle,
              formatOption,
              headers: targetHeaders,
              cookies,
              deliverViaBrowser: true,
            },
            timeoutMs: 15000,
          });
          if (compRes.reachable && compRes.data?.ok && compRes.data.job) {
            pushDiagLog(compRes.data.job.id, `Avvio Companion Native (yt-dlp + FFmpeg | ${compRes.data.job.qualityLabel})`);
            companionJobMeta.set(compRes.data.job.id, {
              tabId,
              deliverViaBrowser: true,
              deliveredToBrowser: false,
              chromeDownloadId: null,
            });
            startCompanionJobWatcher();
            sendResponse(compRes);
            return;
          }
        }

        // Fallback or explicit WASM mode: pick exact resolution from pre-parsed Master playlist!
        if (targetStream || /\.(m3u8|mpd|mp4|webm)(\?|$)|\/hls\//i.test(targetUrl)) {
          const matchedParsed = pickBestParsedOptionForPreset(targetStream?.parsedOptions, preset);
          const wasmOpt = matchedParsed || {
            ...formatOption,
            engine: 'wasm',
            streamType:
              targetStream?.type ||
              (/\.mpd(\?|$)/i.test(targetUrl) ? 'dash' : /\.m3u8(\?|$)|\/hls\//i.test(targetUrl) ? 'hls' : 'direct'),
          };
          const wasmRes = await startWasmDownload({
            url: targetUrl,
            pageUrl: tabUrl,
            pageTitle: tabTitle,
            title: tabTitle,
            formatOption: wasmOpt,
            headers: targetHeaders,
            sourceTabId: tabId,
          });
          sendResponse({ reachable: true, engine: 'wasm', data: wasmRes });
          return;
        }

        const lang = await getActiveLang();
        sendResponse({
          reachable: false,
          data: { ok: false, offline: true, error: translate(lang, 'openPopupHint') },
        });
        return;
      }

      case 'COMPANION_JOBS': {
        const mode = await getEngineMode();
        let compJobs = [];
        if (mode !== 'wasm') {
          const compRes = await callCompanionRaw('/api/jobs', { timeoutMs: 1500 });
          if (compRes.reachable && compRes.data?.ok) {
            compJobs = (compRes.data.jobs || []).map((j) => {
              const meta = companionJobMeta.get(j.id);
              return {
                ...j,
                engine: 'companion',
                chromeDownloadId: meta?.chromeDownloadId ?? null,
              };
            });
          }
        }
        const merged = [...Array.from(wasmJobs.values()), ...compJobs]
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          .slice(0, 50);

        sendResponse({ reachable: true, data: { ok: true, jobs: merged } });
        return;
      }

      case 'COMPANION_CANCEL_JOB': {
        if (wasmJobs.has(msg.jobId)) {
          const job = wasmJobs.get(msg.jobId);
          job.status = 'canceled';
          await removeDnrHeaderRules(jobDnrRuleIds.get(msg.jobId));
          jobDnrRuleIds.delete(msg.jobId);
          refreshGlobalProgressBadge();
          chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_CANCEL_JOB', jobId: msg.jobId }).catch?.(() => {});
          sendResponse({ reachable: true, data: { ok: true } });
          return;
        }
        const res = await callCompanionRaw(`/api/jobs/${encodeURIComponent(msg.jobId)}/cancel`, {
          method: 'POST',
          body: {},
          timeoutMs: 8000,
        });
        sendResponse(res);
        return;
      }

      case 'COMPANION_REVEAL_JOB': {
        if (wasmJobs.has(msg.jobId)) {
          const job = wasmJobs.get(msg.jobId);
          if (typeof job.chromeDownloadId === 'number') {
            chrome.downloads.show(job.chromeDownloadId);
          } else {
            chrome.downloads.showDefaultFolder();
          }
          sendResponse({ reachable: true, data: { ok: true } });
          return;
        }
        const meta = companionJobMeta.get(msg.jobId);
        if (typeof meta?.chromeDownloadId === 'number') {
          chrome.downloads.show(meta.chromeDownloadId);
          sendResponse({ reachable: true, data: { ok: true } });
          return;
        }
        const res = await callCompanionWithWake(`/api/jobs/${encodeURIComponent(msg.jobId)}/reveal`, {
          method: 'POST',
          body: {},
          timeoutMs: 8000,
        });
        sendResponse(res);
        return;
      }

      case 'COMPANION_CLEAR_JOBS': {
        for (const [id, job] of wasmJobs.entries()) {
          if (job.status === 'completed' || job.status === 'failed' || job.status === 'canceled') {
            wasmJobs.delete(id);
          }
        }
        await callCompanionRaw('/api/jobs/clear', { method: 'POST', body: {}, timeoutMs: 2500 });
        sendResponse({ reachable: true, data: { ok: true } });
        return;
      }

      case 'COMPANION_OPEN_FOLDER': {
        chrome.downloads.showDefaultFolder();
        sendResponse({ reachable: true, data: { ok: true } });
        return;
      }

      case 'COMPANION_SAVE_CONFIG': {
        const res = await callCompanionWithWake('/api/config', {
          method: 'POST',
          body: { downloadDir: msg.downloadDir },
          timeoutMs: 8000,
        });
        sendResponse(res);
        return;
      }

      default:
        sendResponse({ ok: false, error: 'Messaggio non gestito.' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || 'Errore interno.' });
  });

  return true;
});
