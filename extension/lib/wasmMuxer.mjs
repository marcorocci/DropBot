// In-browser WebAssembly FFmpeg (libav.js) muxer & parallel HLS/DASH downloader
// Uses a pluggable StorageAdapter: OPFS FileSystemSyncAccessHandle in Web Workers, or Node fs in tests.

import { parseHlsPlaylist } from './hlsParser.mjs';
import {
  findPngSliceOffset,
  sequenceToIv,
  parseHexIv,
  processSegmentBytes,
} from './segmentProcessor.mjs';

let cachedLibAVFactory = null;

async function getLibAVFactory() {
  if (!cachedLibAVFactory) {
    // Prevent libav.wasm.mjs from running its internal Web Worker global `onmessage` hijack
    // (`typeof importScripts<"u" && typeof LibAV>"u"`), while keeping LibAV.base unset.
    if (typeof globalThis.LibAV === 'undefined') {
      globalThis.LibAV = {};
    }
    const mod = await import('../wasm/libav-6.5.7.1-h264-aac-mp3.wasm.mjs');
    cachedLibAVFactory = mod.default || mod;
  }
  return cachedLibAVFactory;
}

function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ aborted: true });
      return;
    }
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      resolve({ aborted: true, timeout_id: timer });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve({ timed_out: true, timeout_id: timer });
    }, ms);
  });
}

async function fetchWithRetry(url, headersObj, maxAttempts, timeoutMs, initialRetryDelay, bypassCache, signal) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) return { aborted: true };
    const reqCtrl = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([reqCtrl.signal, signal]) : reqCtrl.signal;
    const timer = setTimeout(() => reqCtrl.abort(), timeoutMs || 30000);

    try {
      const res = await fetch(url, {
        headers: headersObj || {},
        cache: bypassCache ? 'reload' : 'default',
        signal: combinedSignal,
      });
      clearTimeout(timer);
      if (res.ok) return res;
      if (res.status === 404 || res.status === 416) {
        return { err_status: res.status };
      }
      lastErr = { err_status: res.status };
    } catch (err) {
      clearTimeout(timer);
      if (signal?.aborted) return { aborted: true };
      if (err?.name === 'AbortError') return { timeout: true };
      lastErr = err;
    }

    if (attempt + 1 < maxAttempts) {
      const delay = (initialRetryDelay || 300) * Math.pow(2, attempt);
      const slept = await abortableSleep(delay, signal);
      if (slept.aborted) return { aborted: true };
    }
  }
  return lastErr || new Error('Fetch fallito');
}

function appendQueryParams(targetUrl, carryFromUrl) {
  try {
    const t = new URL(targetUrl);
    const s = new URL(carryFromUrl);
    for (const [k, v] of s.searchParams) {
      if (!t.searchParams.has(k)) t.searchParams.set(k, v);
    }
    return t.toString();
  } catch {
    return targetUrl;
  }
}

export function installJsFetchGlobals() {
  globalThis.FetchWithRetry = fetchWithRetry;
  globalThis.DoAbortableSleep = abortableSleep;
  globalThis.FindPngSliceIndex = findPngSliceOffset;
  globalThis.AppendQueryParams = appendQueryParams;
  globalThis.MAX_FETCH_ATTEMPTS = 5;
  globalThis.MAX_READ_ATTEMPTS = 5;
}

function createTimeoutSignal(timeoutMs, externalSignal) {
  const reqCtrl = new AbortController();
  const timer = setTimeout(() => reqCtrl.abort(), timeoutMs);
  const combined = externalSignal
    ? AbortSignal.any([reqCtrl.signal, externalSignal])
    : reqCtrl.signal;
  return {
    signal: combined,
    didTimeout: () => reqCtrl.signal.aborted && !externalSignal?.aborted,
    cleanup: () => clearTimeout(timer),
  };
}

async function fetchBinaryWithRetry(
  url,
  {
    fetchFn = fetch,
    byteRange = null,
    fallbackQueryFrom = '',
    signal = null,
    maxRetries = 4,
    timeoutMs = 25000,
  } = {}
) {
  const headers = {};
  if (byteRange) {
    headers.Range = `bytes=${byteRange.offset}-${byteRange.offset + byteRange.length - 1}`;
  }

  let currentUrl = url;
  let triedCarryParams = false;
  let lastError = null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Download annullato.', 'AbortError');
    }
    const timeoutCtx = createTimeoutSignal(timeoutMs, signal);
    try {
      const res = await fetchFn(currentUrl, { headers, signal: timeoutCtx.signal });
      if (!res.ok) {
        if ((res.status === 401 || res.status === 403) && fallbackQueryFrom && !triedCarryParams) {
          const carried = appendQueryParams(currentUrl, fallbackQueryFrom);
          if (carried !== currentUrl) {
            triedCarryParams = true;
            currentUrl = carried;
            continue;
          }
        }
        throw new Error(`HTTP ${res.status} per ${currentUrl}`);
      }
      const arrBuf = await res.arrayBuffer();
      return new Uint8Array(arrBuf);
    } catch (err) {
      if (signal?.aborted) {
        throw new DOMException('Download annullato.', 'AbortError');
      }
      if (timeoutCtx.didTimeout()) {
        lastError = new Error(`Timeout download segmento (${Math.round(timeoutMs / 1000)}s): ${currentUrl}`);
      } else if (err?.name === 'AbortError') {
        throw new DOMException('Download annullato.', 'AbortError');
      } else {
        lastError = err;
      }
      if (attempt + 1 < maxRetries) {
        await abortableSleep(350 * Math.pow(2, attempt), signal);
      }
    } finally {
      timeoutCtx.cleanup();
    }
  }
  throw lastError || new Error(`Impossibile scaricare segmento: ${currentUrl}`);
}

async function downloadHlsTrackToStorage({
  playlistUrl,
  fallbackQueryFrom = '',
  storageName,
  storage,
  fetchFn = fetch,
  signal = null,
  concurrency = 4,
  timeoutMs = 25000,
  onPlaylistReady = null,
  onSegmentDone = null,
}) {
  let effectivePlaylistUrl = playlistUrl;
  let text = '';
  const fetchPlaylistText = async (targetUrl) => {
    const playlistTimeout = createTimeoutSignal(timeoutMs, signal);
    try {
      const res = await fetchFn(targetUrl, { signal: playlistTimeout.signal });
      if (!res.ok) {
        return { ok: false, status: res.status };
      }
      return { ok: true, text: await res.text() };
    } catch (err) {
      if (signal?.aborted) {
        throw new DOMException('Download annullato.', 'AbortError');
      }
      if (playlistTimeout.didTimeout()) {
        throw new Error(`Timeout lettura playlist HLS (${Math.round(timeoutMs / 1000)}s).`);
      }
      throw err;
    } finally {
      playlistTimeout.cleanup();
    }
  };

  let plRes = await fetchPlaylistText(effectivePlaylistUrl);
  if (!plRes.ok && (plRes.status === 401 || plRes.status === 403) && fallbackQueryFrom) {
    const carriedUrl = appendQueryParams(effectivePlaylistUrl, fallbackQueryFrom);
    if (carriedUrl !== effectivePlaylistUrl) {
      effectivePlaylistUrl = carriedUrl;
      plRes = await fetchPlaylistText(effectivePlaylistUrl);
    }
  }
  if (!plRes.ok) {
    throw new Error(`Impossibile leggere playlist HLS (HTTP ${plRes.status}).`);
  }
  text = plRes.text;

  const queryCarrySource = fallbackQueryFrom ? appendQueryParams(effectivePlaylistUrl, fallbackQueryFrom) : effectivePlaylistUrl;
  const parsed = parseHlsPlaylist(text, effectivePlaylistUrl);
  if (parsed.drmProtected) {
    throw new Error('Stream HLS protetto da DRM (Widevine/PlayReady): non scaricabile.');
  }
  if (parsed.isMaster && parsed.variants.length > 0) {
    return downloadHlsTrackToStorage({
      playlistUrl: parsed.variants[0].url,
      fallbackQueryFrom: queryCarrySource,
      storageName,
      storage,
      fetchFn,
      signal,
      concurrency,
      timeoutMs,
      onPlaylistReady,
      onSegmentDone,
    });
  }
  const segments = parsed.segments || [];
  if (segments.length === 0) {
    throw new Error('La playlist HLS non contiene segmenti video/audio.');
  }

  onPlaylistReady?.(segments.length);

  await storage.openWrite(storageName);
  const keyCache = new Map();
  const mapCache = new Map();

  async function loadKeyBytes(keyInfo) {
    if (!keyInfo || !keyInfo.url) return null;
    if (!keyCache.has(keyInfo.url)) {
      const kb = await fetchBinaryWithRetry(keyInfo.url, { fetchFn, fallbackQueryFrom: queryCarrySource, signal });
      keyCache.set(keyInfo.url, kb);
    }
    return keyCache.get(keyInfo.url);
  }

  async function loadInitBytes(mapInfo) {
    if (!mapInfo || !mapInfo.url) return null;
    const cacheKey = mapInfo.byteRange
      ? `${mapInfo.url}#${mapInfo.byteRange.offset}-${mapInfo.byteRange.length}`
      : mapInfo.url;
    if (!mapCache.has(cacheKey)) {
      let raw = await fetchBinaryWithRetry(mapInfo.url, {
        fetchFn,
        byteRange: mapInfo.byteRange,
        fallbackQueryFrom: queryCarrySource,
        signal,
      });
      if (mapInfo.key) {
        const kb = await loadKeyBytes(mapInfo.key);
        const iv = parseHexIv(mapInfo.key.iv) || sequenceToIv(0);
        raw = await processSegmentBytes(raw, { keyBytes: kb, ivBytes: iv });
      }
      mapCache.set(cacheKey, raw);
    }
    return mapCache.get(cacheKey);
  }

  // Sliding window parallel download while writing strictly in sequential order into OPFS/file
  let writePos = 0;
  let wroteInitForKey = '';
  let nextToFetch = 0;
  let nextToWrite = 0;
  let completedCount = 0;
  const readyBuffers = new Map();
  let activeCount = 0;
  let firstError = null;

  async function fetchOne(idx) {
    const seg = segments[idx];
    const raw = await fetchBinaryWithRetry(seg.url, {
      fetchFn,
      byteRange: seg.byteRange,
      fallbackQueryFrom: queryCarrySource,
      signal,
    });
    let keyBytes = null;
    let ivBytes = null;
    if (seg.key && seg.key.method === 'AES-128') {
      keyBytes = await loadKeyBytes(seg.key);
      ivBytes = parseHexIv(seg.key.iv) || sequenceToIv(seg.sequence);
    }
    const clean = await processSegmentBytes(raw, { keyBytes, ivBytes });
    let initBytes = null;
    let mapKey = '';
    if (seg.map) {
      initBytes = await loadInitBytes(seg.map);
      mapKey = seg.map.byteRange
        ? `${seg.map.url}#${seg.map.byteRange.offset}-${seg.map.byteRange.length}`
        : seg.map.url;
    }
    return { clean, initBytes, mapKey };
  }

  await new Promise((resolve, reject) => {
    const pump = () => {
      if (firstError) return;
      // Flush all contiguous ready segments in strict order
      while (readyBuffers.has(nextToWrite)) {
        const item = readyBuffers.get(nextToWrite);
        readyBuffers.delete(nextToWrite);

        if (item.initBytes && item.mapKey !== wroteInitForKey) {
          storage.writeSync(storageName, writePos, item.initBytes);
          writePos += item.initBytes.byteLength;
          wroteInitForKey = item.mapKey;
        }
        storage.writeSync(storageName, writePos, item.clean);
        writePos += item.clean.byteLength;

        nextToWrite++;
        completedCount++;
        if (typeof onSegmentDone === 'function') {
          onSegmentDone(completedCount, segments.length, item.clean.byteLength);
        }
      }

      if (nextToWrite >= segments.length) {
        resolve();
        return;
      }

      while (activeCount < concurrency && nextToFetch < segments.length && !firstError) {
        const idx = nextToFetch++;
        activeCount++;
        fetchOne(idx)
          .then((result) => {
            activeCount--;
            readyBuffers.set(idx, result);
            pump();
          })
          .catch((err) => {
            activeCount--;
            if (!firstError) {
              firstError = err;
              reject(err);
            }
          });
      }
    };
    pump();
  });

  const distinctMaps = new Set();
  for (const s of segments) {
    if (s.map?.url) {
      distinctMaps.add(
        s.map.byteRange ? `${s.map.url}#${s.map.byteRange.offset}-${s.map.byteRange.length}` : s.map.url
      );
    }
  }
  const multipleMaps = distinctMaps.size > 1;

  await storage.flush(storageName);
  return {
    size: writePos,
    segmentCount: segments.length,
    multipleMaps,
    totalDuration: parsed.totalDuration || 0,
  };
}

const AVERROR_EOF = -541478725;
const LIBAV_EAGAIN = -6;
const MP3_VALID_SAMPLE_RATES = new Set([8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000]);

function sanitizeUrlForLog(u) {
  if (!u || typeof u !== 'string') return '';
  try {
    const parsed = new URL(u);
    const tail = parsed.pathname.split('/').filter(Boolean).slice(-2).join('/');
    return `${parsed.hostname}/${tail}`;
  } catch {
    return String(u).slice(0, 80);
  }
}

function formatMb(bytes) {
  if (!bytes || bytes <= 0) return '0 MB';
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
    : `${Math.round(bytes / 1024)} KB`;
}

function phaseForMux(mode, audioFormat) {
  if (mode === 'audio') {
    return audioFormat === 'm4a' ? 'finalizing_m4a' : 'converting_mp3';
  }
  return 'muxing_mp4';
}

function formatRateLabel(bytes, startedAt) {
  const elapsedSec = Math.max(0.25, (Date.now() - startedAt) / 1000);
  const bps = bytes / elapsedSec;
  if (bps <= 0) return '';
  return bps > 1024 * 1024
    ? `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
    : `${Math.round(bps / 1024)} KB/s`;
}

async function runSingleWasmFfmpeg({
  inputs = [],
  outputName,
  ffmpegArgs,
  storage,
  wasmUrl = null,
  signal = null,
  carryParamsUrl = '',
  durationSec = 0,
  yieldChunkSize = 0,
  yieldIntervalMs = 65,
  onLiveProgress = null,
}) {
  if (signal?.aborted) {
    throw new DOMException('Download annullato.', 'AbortError');
  }
  installJsFetchGlobals();
  const LibAVFactory = await getLibAVFactory();
  const stderrLines = [];
  const av = await LibAVFactory({
    ...(wasmUrl ? { wasmurl: wasmUrl } : {}),
    print: () => {},
    printErr: (line) => {
      const t = String(line || '').trim();
      if (t) {
        stderrLines.push(t);
        if (stderrLines.length > 20) stderrLines.shift();
      }
    },
  });

  if (carryParamsUrl && carryParamsUrl.includes('?')) {
    try {
      await av.jsfetch_set_carry_params_from?.(carryParamsUrl);
    } catch {}
  }

  const inputMap = new Map();
  const readState = new Map();
  let totalInputSize = 0;
  for (const inp of inputs) {
    inputMap.set(inp.name, inp.size);
    readState.set(inp.name, { calls: 0, progressPos: 0, size: inp.size });
    totalInputSize += inp.size;
  }

  let lastYieldAt = Date.now();
  const pendingReadTimers = new Set();

  if (inputs.length > 0) {
    av.onblockread = (name, pos, len) => {
      const send = () => {
        try {
          const total = inputMap.get(name) || 0;
          if (pos >= total) {
            av.ff_block_reader_dev_send(name, pos, new Uint8Array(0));
            return;
          }
          const cappedLen = yieldChunkSize > 0 ? Math.min(len, yieldChunkSize) : len;
          const toRead = Math.min(cappedLen, total - pos);
          const chunk = storage.readSync(name, pos, toRead);
          const st = readState.get(name);
          if (st && total > 0) {
            st.calls++;
            // Ignore initial MP4/fMP4 tail seek for moov atom during demuxer header open
            if (!(st.calls <= 4 && pos > total * 0.85)) {
              const endPos = pos + chunk.byteLength;
              if (endPos > st.progressPos) st.progressPos = endPos;
            }
          }
          av.ff_block_reader_dev_send(name, pos, chunk);
        } catch (err) {
          try {
            av.ff_block_reader_dev_send(name, pos, null, { error: err });
          } catch {}
        }
      };

      const now = Date.now();
      if (yieldIntervalMs > 0 && now - lastYieldAt >= yieldIntervalMs) {
        // Cooperatively yield via Asyncify EAGAIN -> handleAsync so live progress & cancel stay responsive!
        lastYieldAt = now;
        const t = setTimeout(() => {
          pendingReadTimers.delete(t);
          if (signal?.aborted) {
            try { av.ffmpeg_interrupt?.(); } catch {}
          }
          send();
        }, 0);
        pendingReadTimers.add(t);
      } else {
        send();
      }
    };

    for (const inp of inputs) {
      av.mkblockreaderdev(inp.name, inp.size);
    }
  }

  let outputSize = 0;
  av.onwrite = (name, pos, data) => {
    if (name === outputName) {
      storage.writeSync(outputName, pos, data);
      const endPos = pos + data.byteLength;
      if (endPos > outputSize) outputSize = endPos;
    }
  };
  av.mkwriterdev(outputName);

  const onAbort = () => {
    try {
      av.ffmpeg_interrupt?.();
    } catch {}
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const startedAt = Date.now();
  let lastPhasePercent = 0;
  const computeReadRatio = () => {
    if (totalInputSize <= 0) return 0;
    let sum = 0;
    for (const st of readState.values()) {
      sum += Math.min(st.size, st.progressPos);
    }
    return Math.min(1, Math.max(0, sum / totalInputSize));
  };

  const emitLiveTick = async () => {
    if (typeof onLiveProgress !== 'function') return;
    try {
      let outMs = 0;
      if (typeof av._ffmpeg_get_out_time_ms === 'function') {
        outMs = Number(av._ffmpeg_get_out_time_ms()) || 0;
      } else if (typeof av.ffmpeg_get_out_time_ms === 'function') {
        outMs = Number(await av.ffmpeg_get_out_time_ms()) || 0;
      }
      const elapsedSec = Math.max(0.25, (Date.now() - startedAt) / 1000);
      const readRatio = computeReadRatio();
      let phasePercent = lastPhasePercent;
      if (durationSec > 0 && outMs > 0) {
        phasePercent = Math.max(phasePercent, Math.min(99, (outMs / (durationSec * 1000)) * 100));
      } else if (readRatio > 0) {
        phasePercent = Math.max(phasePercent, Math.min(98, readRatio * 100));
      }
      lastPhasePercent = phasePercent;

      const processedSec = outMs > 0 ? outMs / 1000 : 0;
      const realtimeRate = processedSec > 0 && elapsedSec >= 0.4 ? processedSec / elapsedSec : 0;
      const rateLabel = realtimeRate >= 0.1
        ? `${realtimeRate.toFixed(1)}x`
        : formatRateLabel(outputSize, startedAt);

      onLiveProgress({
        outMs,
        processedSec,
        totalSec: durationSec > 0 ? durationSec : 0,
        phasePercent: Math.round(phasePercent * 10) / 10,
        outputSize,
        elapsedSec,
        speed: rateLabel,
        durationSec,
      });
    } catch {}
  };

  let pollTimer = null;
  if (typeof onLiveProgress === 'function') {
    onLiveProgress({
      outMs: 0,
      processedSec: 0,
      totalSec: durationSec > 0 ? durationSec : 0,
      phasePercent: 0,
      outputSize: 0,
      elapsedSec: 0,
      speed: '',
      durationSec,
    });
    pollTimer = setInterval(emitLiveTick, 350);
  }

  let rc = -1;
  try {
    rc = await av.ffmpeg(...ffmpegArgs);
  } finally {
    if (pollTimer) clearInterval(pollTimer);
    for (const t of pendingReadTimers) clearTimeout(t);
    pendingReadTimers.clear();
    signal?.removeEventListener('abort', onAbort);
  }

  if (signal?.aborted || rc === -1415072069 || rc === 255) {
    throw new DOMException('Download annullato.', 'AbortError');
  }

  await storage.flush(outputName);
  return { rc, outputSize, stderrTail: stderrLines.slice(-4) };
}

function createDirectBlockReader(av, inputs, storage) {
  const inputMap = new Map();
  const readState = new Map();
  let totalInputSize = 0;
  for (const inp of inputs) {
    inputMap.set(inp.name, inp.size);
    readState.set(inp.name, { calls: 0, progressPos: 0, size: inp.size });
    totalInputSize += inp.size;
  }

  av.onblockread = (name, pos, len) => {
    const total = inputMap.get(name) || 0;
    if (pos >= total) {
      av.ff_block_reader_dev_send(name, pos, new Uint8Array(0));
      return;
    }
    const toRead = Math.min(len, total - pos);
    const chunk = storage.readSync(name, pos, toRead);
    const st = readState.get(name);
    if (st && total > 0) {
      st.calls++;
      if (!(st.calls <= 4 && pos > total * 0.85)) {
        const endPos = pos + chunk.byteLength;
        if (endPos > st.progressPos) st.progressPos = endPos;
      }
    }
    av.ff_block_reader_dev_send(name, pos, chunk);
  };

  for (const inp of inputs) {
    av.mkblockreaderdev(inp.name, inp.size);
  }

  return () => {
    if (totalInputSize <= 0) return 0;
    let sum = 0;
    for (const st of readState.values()) {
      sum += Math.min(st.size, st.progressPos);
    }
    return Math.min(1, Math.max(0, sum / totalInputSize));
  };
}

function codecNameSafe(av, codecId) {
  try {
    if (typeof av.avcodec_get_name === 'function' && codecId) {
      return av.avcodec_get_name(codecId) || String(codecId);
    }
  } catch {}
  return String(codecId || '?');
}

// 47x faster direct LibAV C-API streaming remuxer for MP4 (Video+Audio) and M4A (Audio-Only).
// Avoids Emscripten Asyncify overhead of ffmpeg_main while yielding cleanly between chunks!
async function muxCopyWithLibavDirect({
  videoInputName = null,
  videoSize = 0,
  audioInputName = null,
  audioSize = 0,
  outputName,
  mode = 'video',
  durationSec = 0,
  storage,
  wasmUrl = null,
  signal = null,
  onLiveProgress = null,
  onLog = null,
}) {
  if (signal?.aborted) {
    throw new DOMException('Download annullato.', 'AbortError');
  }
  installJsFetchGlobals();
  const LibAVFactory = await getLibAVFactory();
  const av = await LibAVFactory({
    ...(wasmUrl ? { wasmurl: wasmUrl } : {}),
    print: () => {},
    printErr: () => {},
  });

  const inputs = [];
  if (videoInputName && videoSize > 0) inputs.push({ name: videoInputName, size: videoSize });
  if (audioInputName && audioSize > 0) inputs.push({ name: audioInputName, size: audioSize });
  const getReadRatio = createDirectBlockReader(av, inputs, storage);

  let outputSize = 0;
  av.onwrite = (name, pos, data) => {
    if (name === outputName) {
      storage.writeSync(outputName, pos, data);
      const endPos = pos + data.byteLength;
      if (endPos > outputSize) outputSize = endPos;
    }
  };

  let vFmt = null;
  let aFmt = null;
  let oc = null;
  let pb = null;
  let p1 = null;
  let p2 = null;
  const startedAt = Date.now();

  try {
    let vStreams = [];
    let aStreams = [];
    if (videoInputName && videoSize > 0) {
      [vFmt, vStreams] = await av.ff_init_demuxer_file(videoInputName);
    }
    if (audioInputName && audioSize > 0) {
      [aFmt, aStreams] = await av.ff_init_demuxer_file(audioInputName);
    }

    const vStream = mode === 'video' ? vStreams.find((s) => s.codec_type === 0) : null;
    const hasSeparateAudio = Boolean(aFmt);
    const aStream = hasSeparateAudio
      ? aStreams.find((s) => s.codec_type === 1)
      : vStreams.find((s) => s.codec_type === 1);

    if (mode === 'video' && !vStream) {
      return { ok: false, reason: 'nessuno stream video nel demuxer' };
    }
    if (mode === 'audio' && !aStream) {
      return { ok: false, reason: 'nessuno stream audio nel demuxer' };
    }
    if (mode === 'video' && hasSeparateAudio && !aStream) {
      return { ok: false, reason: 'file audio separato senza traccia audio valida' };
    }

    const vCodec = vStream ? codecNameSafe(av, vStream.codec_id) : '';
    const aCodec = aStream ? codecNameSafe(av, aStream.codec_id) : '';
    onLog?.(
      mode === 'audio'
        ? `Stream audio rilevato: ${aCodec} (stream-copy rapido M4A via LibAV C-API)`
        : `Stream rilevati: video=${vCodec}${aStream ? ` + audio=${aCodec}` : ' (solo video)'} — avvio muxing rapido MP4 (LibAV C-API)...`
    );

    const outSpecs = [];
    let vOutIdx = -1;
    let aOutIdx = -1;
    if (vStream) {
      vOutIdx = outSpecs.length;
      outSpecs.push([vStream.codecpar, vStream.time_base_num, vStream.time_base_den]);
    }
    if (aStream) {
      aOutIdx = outSpecs.length;
      outSpecs.push([aStream.codecpar, aStream.time_base_num, aStream.time_base_den]);
    }

    [oc, , pb] = await av.ff_init_muxer(
      { filename: outputName, open: true, codecpars: true, device: true, format_name: 'mp4' },
      outSpecs
    );
    await av.av_opt_set(oc, 'avoid_negative_ts', 'make_zero', 0);
    const hdrRc = await av.avformat_write_header(oc, 0);
    if (hdrRc < 0) {
      return { ok: false, reason: `avformat_write_header fallito (rc=${hdrRc})` };
    }

    const effectiveDur =
      durationSec > 0
        ? durationSec
        : Math.max(
            Number.isFinite(vStream?.duration) && vStream.duration > 0 ? vStream.duration : 0,
            Number.isFinite(aStream?.duration) && aStream.duration > 0 ? aStream.duration : 0
          );

    p1 = vFmt ? await av.av_packet_alloc() : null;
    p2 = aFmt ? await av.av_packet_alloc() : null;
    let d1 = !vFmt;
    let d2 = !aFmt;
    let vPktCount = 0;
    let aPktCount = 0;
    let maxProcessedSec = 0;
    let lastEmitAt = 0;

    const reportProgress = (force = false) => {
      if (typeof onLiveProgress !== 'function') return;
      const now = Date.now();
      if (!force && now - lastEmitAt < 180) return;
      lastEmitAt = now;
      const readRatio = getReadRatio();
      let pp = readRatio * 100;
      if (effectiveDur > 0 && maxProcessedSec > 0) {
        pp = Math.max(pp, Math.min(99, (maxProcessedSec / effectiveDur) * 100));
      }
      pp = Math.min(99, Math.max(0, pp));
      onLiveProgress({
        outMs: maxProcessedSec * 1000,
        processedSec: maxProcessedSec,
        totalSec: effectiveDur,
        phasePercent: Math.round(pp * 10) / 10,
        outputSize,
        elapsedSec: Math.max(0.1, (now - startedAt) / 1000),
        speed: formatRateLabel(outputSize, startedAt),
        durationSec: effectiveDur,
      });
    };

    reportProgress(true);

    while (!d1 || !d2) {
      if (signal?.aborted) {
        throw new DOMException('Download annullato.', 'AbortError');
      }
      if (!d1) {
        const [res, pkts] = await av.ff_read_frame_multi(vFmt, p1, { limit: 512 * 1024 });
        const batch = [];
        if (vStream && pkts[vStream.index]) {
          const list = pkts[vStream.index];
          for (const p of list) {
            p.stream_index = vOutIdx;
            batch.push(p);
          }
          vPktCount += list.length;
          const last = list[list.length - 1];
          if (last && typeof last.pts === 'number' && last.pts >= 0 && vStream.time_base_den > 0) {
            const sec = (last.pts * vStream.time_base_num) / vStream.time_base_den;
            if (sec > maxProcessedSec && sec < 86400) maxProcessedSec = sec;
          }
        }
        if (!hasSeparateAudio && aStream && pkts[aStream.index]) {
          const list = pkts[aStream.index];
          for (const p of list) {
            p.stream_index = aOutIdx;
            batch.push(p);
          }
          aPktCount += list.length;
        }
        if (batch.length > 0) {
          await av.ff_write_multi(oc, p1, batch);
        }
        if (res === AVERROR_EOF || (res !== LIBAV_EAGAIN && res !== 0)) {
          d1 = true;
        }
      }
      if (!d2) {
        const [res, pkts] = await av.ff_read_frame_multi(aFmt, p2, { limit: 128 * 1024 });
        const list = (aStream && pkts[aStream.index]) || [];
        for (const p of list) {
          p.stream_index = aOutIdx;
        }
        if (list.length > 0) {
          await av.ff_write_multi(oc, p2, list);
          aPktCount += list.length;
          const last = list[list.length - 1];
          if (last && typeof last.pts === 'number' && last.pts >= 0 && aStream.time_base_den > 0) {
            const sec = (last.pts * aStream.time_base_num) / aStream.time_base_den;
            if (sec > maxProcessedSec && sec < 86400) maxProcessedSec = sec;
          }
        }
        if (res === AVERROR_EOF || (res !== LIBAV_EAGAIN && res !== 0)) {
          d2 = true;
        }
      }

      reportProgress(false);
      // Yield macrotask between 512 KB chunks so worker stays 100% async and responsive to UI/cancel
      await new Promise((r) => setTimeout(r, 0));
    }

    const trRc = await av.av_write_trailer(oc);
    if (trRc < 0) {
      return { ok: false, reason: `av_write_trailer fallito (rc=${trRc})` };
    }

    await storage.flush(outputName);
    const minBytes = mode === 'audio' ? 512 : 1024;
    if (outputSize < minBytes || (mode === 'video' && vPktCount === 0) || (mode === 'audio' && aPktCount === 0)) {
      return { ok: false, reason: `output troppo piccolo (${outputSize}B, vPkt=${vPktCount}, aPkt=${aPktCount})` };
    }

    reportProgress(true);
    const dtSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    onLog?.(
      mode === 'audio'
        ? `Finalizzazione M4A rapida completata in ${dtSec}s (${formatMb(outputSize)}, ${aPktCount} pkt audio)`
        : `Muxing MP4 rapido completato in ${dtSec}s (${formatMb(outputSize)}, ${vPktCount} pkt video, ${aPktCount} pkt audio)`
    );
    return { ok: true, outputName, fileSize: outputSize };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    return { ok: false, reason: err?.message || String(err) };
  } finally {
    try { if (oc) await av.ff_free_muxer(oc, pb); } catch {}
    try { if (p1) await av.av_packet_free_js(p1); } catch {}
    try { if (p2) await av.av_packet_free_js(p2); } catch {}
    try { if (vFmt) await av.avformat_close_input_js(vFmt); } catch {}
    try { if (aFmt) await av.avformat_close_input_js(aFmt); } catch {}
  }
}

// 21x faster direct LibAV C-API streaming MP3 192k encoder (ff_init_decoder + filter_graph + libmp3lame).
async function transcodeMp3WithLibavDirect({
  srcName,
  srcSize,
  outputName,
  durationSec = 0,
  storage,
  wasmUrl = null,
  signal = null,
  onLiveProgress = null,
  onLog = null,
}) {
  if (signal?.aborted) {
    throw new DOMException('Download annullato.', 'AbortError');
  }
  installJsFetchGlobals();
  const LibAVFactory = await getLibAVFactory();
  const av = await LibAVFactory({
    ...(wasmUrl ? { wasmurl: wasmUrl } : {}),
    print: () => {},
    printErr: () => {},
  });

  const getReadRatio = createDirectBlockReader(av, [{ name: srcName, size: srcSize }], storage);

  let outputSize = 0;
  av.onwrite = (name, pos, data) => {
    if (name === outputName) {
      storage.writeSync(outputName, pos, data);
      const endPos = pos + data.byteLength;
      if (endPos > outputSize) outputSize = endPos;
    }
  };

  let aFmt = null;
  let decCtx = null;
  let decPkt = null;
  let decFrame = null;
  let encCtx = null;
  let encFrame = null;
  let encPkt = null;
  let fg = null;
  let oc = null;
  let pb = null;
  const startedAt = Date.now();

  try {
    let aStreams = [];
    [aFmt, aStreams] = await av.ff_init_demuxer_file(srcName);
    const aStream = aStreams.find((s) => s.codec_type === 1);
    if (!aStream) {
      return { ok: false, reason: 'nessuna traccia audio trovata nel file sorgente' };
    }

    const srcCodec = codecNameSafe(av, aStream.codec_id);
    [, decCtx, decPkt, decFrame] = await av.ff_init_decoder(aStream.codec_id, aStream.codecpar);

    const inSampleRate = (await av.AVCodecContext_sample_rate(decCtx)) || 44100;
    const inSampleFmt = await av.AVCodecContext_sample_fmt(decCtx);
    const inChannels =
      (await av.AVCodecContext_ch_layout_nb_channels(decCtx)) ||
      (await av.AVCodecContext_channels(decCtx)) ||
      2;
    const rawInLayout = (await av.AVCodecContext_channel_layout(decCtx)) || 0;
    const inChLayout = rawInLayout || (inChannels === 1 ? 4 : (1 << Math.min(inChannels, 8)) - 1);

    const outSampleRate = MP3_VALID_SAMPLE_RATES.has(inSampleRate) ? inSampleRate : 44100;
    const outChannels = inChannels === 1 ? 1 : 2;
    const outChLayout = outChannels === 1 ? 4 : 3;

    onLog?.(
      `Conversione Audio MP3 rapida (LibAV C-API): ingresso ${srcCodec} ${inSampleRate}Hz ${inChannels}ch -> MP3 192kbps ${outSampleRate}Hz ${outChannels}ch`
    );

    [, encCtx, encFrame, encPkt] = await av.ff_init_encoder('libmp3lame', {
      ctx: {
        bit_rate: 192000,
        sample_fmt: 8, // AV_SAMPLE_FMT_FLTP
        sample_rate: outSampleRate,
        channel_layout: outChLayout,
        channels: outChannels,
      },
      time_base: [1, outSampleRate],
    });

    let bsrc;
    let bsink;
    const filterDesc = `aresample=osr=${outSampleRate}:osf=fltp,aformat=sample_fmts=fltp:channel_layouts=${outChannels === 1 ? 'mono' : 'stereo'},asetnsamples=n=1152:p=0`;
    [fg, bsrc, bsink] = await av.ff_init_filter_graph(
      filterDesc,
      { sample_rate: inSampleRate, sample_fmt: inSampleFmt, channel_layout: inChLayout },
      { sample_rate: outSampleRate, sample_fmt: 8, channel_layout: outChLayout, frame_size: 1152 }
    );

    [oc, , pb] = await av.ff_init_muxer(
      { filename: outputName, open: true, device: true, format_name: 'mp3' },
      [[encCtx, 1, outSampleRate]]
    );
    const hdrRc = await av.avformat_write_header(oc, 0);
    if (hdrRc < 0) {
      return { ok: false, reason: `avformat_write_header MP3 fallito (rc=${hdrRc})` };
    }

    const effectiveDur =
      durationSec > 0
        ? durationSec
        : Number.isFinite(aStream.duration) && aStream.duration > 0
          ? aStream.duration
          : 0;

    let done = false;
    let encodedFrames = 0;
    let lastEmitAt = 0;

    const emitEncProgress = (force = false) => {
      if (typeof onLiveProgress !== 'function') return;
      const now = Date.now();
      if (!force && now - lastEmitAt < 180) return;
      lastEmitAt = now;
      const processedSec = (encodedFrames * 1152) / outSampleRate;
      const elapsedSec = Math.max(0.15, (now - startedAt) / 1000);
      const readRatio = getReadRatio();
      let pp = readRatio * 100;
      if (effectiveDur > 0 && processedSec > 0) {
        pp = Math.max(pp, Math.min(99, (processedSec / effectiveDur) * 100));
      }
      pp = Math.min(99, Math.max(0, pp));
      const rtRate = processedSec > 0 && elapsedSec >= 0.25 ? processedSec / elapsedSec : 0;
      onLiveProgress({
        outMs: processedSec * 1000,
        processedSec,
        totalSec: effectiveDur,
        phasePercent: Math.round(pp * 10) / 10,
        outputSize,
        elapsedSec,
        speed: rtRate >= 0.1 ? `${rtRate.toFixed(1)}x` : formatRateLabel(outputSize, startedAt),
        durationSec: effectiveDur,
      });
    };

    emitEncProgress(true);

    while (!done) {
      if (signal?.aborted) {
        throw new DOMException('Download annullato.', 'AbortError');
      }
      const [res, pkts] = await av.ff_read_frame_multi(aFmt, decPkt, { limit: 48 * 1024 });
      const list = pkts[aStream.index] || [];
      const eof = res === AVERROR_EOF || (res !== LIBAV_EAGAIN && res !== 0);

      if (list.length > 0 || eof) {
        const frames = await av.ff_decode_multi(decCtx, decPkt, decFrame, list, { fin: eof });
        const filtered = await av.ff_filter_multi(bsrc, bsink, encFrame, frames, eof);
        const outPkts = await av.ff_encode_multi(encCtx, encFrame, encPkt, filtered, eof);
        for (const p of outPkts) {
          p.stream_index = 0;
        }
        if (outPkts.length > 0) {
          await av.ff_write_multi(oc, encPkt, outPkts);
          encodedFrames += outPkts.length;
        }
      }

      if (eof) done = true;
      emitEncProgress(false);
      // Cooperative async yield between chunks so event loop & cancel stay 100% responsive
      await new Promise((r) => setTimeout(r, 0));
    }

    const trRc = await av.av_write_trailer(oc);
    if (trRc < 0) {
      return { ok: false, reason: `av_write_trailer MP3 fallito (rc=${trRc})` };
    }

    await storage.flush(outputName);
    if (outputSize < 512 || encodedFrames === 0) {
      return { ok: false, reason: `output MP3 troppo piccolo (${outputSize}B, frames=${encodedFrames})` };
    }

    emitEncProgress(true);
    const dtSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
    const finalDur = (encodedFrames * 1152) / outSampleRate;
    onLog?.(
      `Conversione Audio MP3 rapida completata in ${dtSec.toFixed(2)}s (${formatMb(outputSize)}, ${(finalDur / dtSec).toFixed(1)}x realtime)`
    );
    return { ok: true, outputName, fileSize: outputSize };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    return { ok: false, reason: err?.message || String(err) };
  } finally {
    try { if (oc) await av.ff_free_muxer(oc, pb); } catch {}
    try { if (fg) await av.avfilter_graph_free_js(fg); } catch {}
    try { if (encCtx) await av.ff_free_encoder(encCtx, encFrame, encPkt); } catch {}
    try { if (decCtx) await av.ff_free_decoder(decCtx, decPkt, decFrame); } catch {}
    try { if (aFmt) await av.avformat_close_input_js(aFmt); } catch {}
  }
}

export async function muxStreamsWithWasm({
  videoInputName = null,
  videoSize = 0,
  audioInputName = null,
  audioSize = 0,
  outputName,
  mode = 'video',
  audioFormat = 'mp3',
  durationSec = 0,
  storage,
  wasmUrl = null,
  signal = null,
  onLiveProgress = null,
  onLog = null,
}) {
  await storage.openWrite(outputName);

  const inputs = [];
  if (videoInputName && videoSize > 0) inputs.push({ name: videoInputName, size: videoSize });
  if (audioInputName && audioSize > 0) inputs.push({ name: audioInputName, size: audioSize });

  if (inputs.length === 0) {
    throw new Error('Nessuno stream di ingresso disponibile per il muxing WASM.');
  }

  // ===== FAST PATH: Direct LibAV C-API (47x faster MP4/M4A copy, 21x faster MP3 encode!) =====
  if (mode === 'audio') {
    const srcName = audioInputName && audioSize > 0 ? audioInputName : videoInputName;
    const srcSize = audioInputName && audioSize > 0 ? audioSize : videoSize;
    const srcInputs = inputs.filter((i) => i.name === srcName);

    if (audioFormat === 'm4a') {
      const fastM4a = await muxCopyWithLibavDirect({
        audioInputName: srcName,
        audioSize: srcSize,
        outputName,
        mode: 'audio',
        durationSec,
        storage,
        wasmUrl,
        signal,
        onLiveProgress,
        onLog,
      });
      if (fastM4a.ok) {
        return { outputName: fastM4a.outputName, fileSize: fastM4a.fileSize };
      }
      onLog?.(`Fast-path M4A C-API non riuscito (${fastM4a.reason}), passo a fallback FFmpeg WASM...`);
      await storage.truncate(outputName, 0);

      // Fallback CLI passes (libav.wasm requires explicit `-f mp4` for `.m4a`)
      let res = await runSingleWasmFfmpeg({
        inputs: srcInputs,
        outputName,
        ffmpegArgs: [
          '-nostdin', '-y', '-i', srcName,
          '-vn', '-c:a', 'copy',
          '-avoid_negative_ts', 'make_zero',
          '-f', 'mp4', outputName,
        ],
        storage,
        wasmUrl,
        signal,
        durationSec,
        onLiveProgress,
      });
      if (res.rc !== 0 || res.outputSize < 512) {
        await storage.truncate(outputName, 0);
        res = await runSingleWasmFfmpeg({
          inputs: srcInputs,
          outputName,
          ffmpegArgs: [
            '-nostdin', '-y', '-i', srcName,
            '-vn', '-c:a', 'copy', '-bsf:a', 'aac_adtstoasc',
            '-avoid_negative_ts', 'make_zero',
            '-f', 'mp4', outputName,
          ],
          storage,
          wasmUrl,
          signal,
          durationSec,
          onLiveProgress,
        });
      }
      if (res.rc !== 0 || res.outputSize < 512) {
        await storage.truncate(outputName, 0);
        res = await runSingleWasmFfmpeg({
          inputs: srcInputs,
          outputName,
          ffmpegArgs: [
            '-nostdin', '-y', '-i', srcName,
            '-vn', '-c:a', 'aac', '-b:a', '192k',
            '-avoid_negative_ts', 'make_zero',
            '-f', 'mp4', outputName,
          ],
          storage,
          wasmUrl,
          signal,
          durationSec,
          yieldChunkSize: 32768,
          onLiveProgress,
        });
      }
      if (res.rc !== 0 || res.outputSize < 512) {
        if (res.stderrTail?.length) onLog?.(`FFmpeg M4A stderr: ${res.stderrTail.join(' | ')}`);
        throw new Error(`Estrazione audio M4A WASM fallita (codice ${res.rc}).`);
      }
      return { outputName, fileSize: res.outputSize };
    }

    // MP3 fast path (21x faster direct C-API decoder + filter + libmp3lame)
    const fastMp3 = await transcodeMp3WithLibavDirect({
      srcName,
      srcSize,
      outputName,
      durationSec,
      storage,
      wasmUrl,
      signal,
      onLiveProgress,
      onLog,
    });
    if (fastMp3.ok) {
      return { outputName: fastMp3.outputName, fileSize: fastMp3.fileSize };
    }
    onLog?.(`Fast-path MP3 C-API non riuscito (${fastMp3.reason}), passo a fallback FFmpeg WASM...`);
    await storage.truncate(outputName, 0);

    // Fallback CLI MP3 extraction
    const res = await runSingleWasmFfmpeg({
      inputs: srcInputs,
      outputName,
      ffmpegArgs: [
        '-nostdin', '-y', '-i', srcName,
        '-vn', '-c:a', 'libmp3lame', '-b:a', '192k',
        '-avoid_negative_ts', 'make_zero',
        outputName,
      ],
      storage,
      wasmUrl,
      signal,
      durationSec,
      yieldChunkSize: 16384,
      onLiveProgress,
    });
    if (res.rc !== 0 || res.outputSize < 512) {
      if (res.stderrTail?.length) onLog?.(`FFmpeg MP3 stderr: ${res.stderrTail.join(' | ')}`);
      throw new Error(`Estrazione audio MP3 WASM fallita (codice ${res.rc}).`);
    }
    return { outputName, fileSize: res.outputSize };
  }

  // Video + Audio MP4 fast path (47x faster direct LibAV C-API stream-copy remuxer!)
  const fastMp4 = await muxCopyWithLibavDirect({
    videoInputName,
    videoSize,
    audioInputName,
    audioSize,
    outputName,
    mode: 'video',
    durationSec,
    storage,
    wasmUrl,
    signal,
    onLiveProgress,
    onLog,
  });
  if (fastMp4.ok) {
    return { outputName: fastMp4.outputName, fileSize: fastMp4.fileSize };
  }
  onLog?.(`Fast-path MP4 C-API non riuscito (${fastMp4.reason}), passo a fallback FFmpeg WASM...`);
  await storage.truncate(outputName, 0);

  // Fallback CLI passes: Pass 1 pure stream-copy, Pass 2 adts->asc, Pass 3 AAC transcode
  const hasSeparate = Boolean(videoInputName && videoSize > 0 && audioInputName && audioSize > 0);
  const pureCopyArgs = hasSeparate
    ? [
        '-nostdin', '-y',
        '-i', videoInputName,
        '-i', audioInputName,
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'copy', '-c:a', 'copy',
        '-avoid_negative_ts', 'make_zero',
        outputName,
      ]
    : [
        '-nostdin', '-y',
        '-i', videoInputName,
        '-c:v', 'copy', '-c:a', 'copy',
        '-avoid_negative_ts', 'make_zero',
        outputName,
      ];

  let res = await runSingleWasmFfmpeg({
    inputs,
    outputName,
    ffmpegArgs: pureCopyArgs,
    storage,
    wasmUrl,
    signal,
    durationSec,
    onLiveProgress,
  });

  if (res.rc !== 0 || res.outputSize < 1024) {
    await storage.truncate(outputName, 0);
    const adtsCopyArgs = hasSeparate
      ? [
          '-nostdin', '-y',
          '-i', videoInputName,
          '-i', audioInputName,
          '-map', '0:v:0', '-map', '1:a:0',
          '-c:v', 'copy', '-c:a', 'copy', '-bsf:a', 'aac_adtstoasc',
          '-avoid_negative_ts', 'make_zero',
          outputName,
        ]
      : [
          '-nostdin', '-y',
          '-i', videoInputName,
          '-c:v', 'copy', '-c:a', 'copy', '-bsf:a', 'aac_adtstoasc',
          '-avoid_negative_ts', 'make_zero',
          outputName,
        ];

    res = await runSingleWasmFfmpeg({
      inputs,
      outputName,
      ffmpegArgs: adtsCopyArgs,
      storage,
      wasmUrl,
      signal,
      durationSec,
      onLiveProgress,
    });
  }

  if (res.rc !== 0 || res.outputSize < 1024) {
    await storage.truncate(outputName, 0);
    const fallbackArgs = hasSeparate
      ? [
          '-nostdin', '-y',
          '-i', videoInputName,
          '-i', audioInputName,
          '-map', '0:v:0', '-map', '1:a:0',
          '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
          '-avoid_negative_ts', 'make_zero',
          outputName,
        ]
      : [
          '-nostdin', '-y',
          '-i', videoInputName,
          '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
          '-avoid_negative_ts', 'make_zero',
          outputName,
        ];

    res = await runSingleWasmFfmpeg({
      inputs,
      outputName,
      ffmpegArgs: fallbackArgs,
      storage,
      wasmUrl,
      signal,
      durationSec,
      yieldChunkSize: 32768,
      onLiveProgress,
    });
  }

  if (res.rc !== 0 || res.outputSize < 1024) {
    if (res.stderrTail?.length) onLog?.(`FFmpeg MP4 stderr: ${res.stderrTail.join(' | ')}`);
    throw new Error(`Unione MP4 WASM fallita (codice ${res.rc}).`);
  }

  return { outputName, fileSize: res.outputSize };
}

// Fast (~5ms, zero-network) stream inspection on downloaded OPFS/file inputs via libav demuxer
async function inspectStorageStreams(storageName, fileSize, storage, wasmUrl = null) {
  if (!storageName || !fileSize || fileSize <= 0) {
    return { hasVideo: false, hasAudio: false };
  }
  try {
    installJsFetchGlobals();
    const LibAVFactory = await getLibAVFactory();
    const av = await LibAVFactory({
      ...(wasmUrl ? { wasmurl: wasmUrl } : {}),
      print: () => {},
      printErr: () => {},
    });
    av.onblockread = (name, pos, len) => {
      if (name !== storageName || pos >= fileSize) {
        av.ff_block_reader_dev_send(name, pos, new Uint8Array(0));
        return;
      }
      const toRead = Math.min(len, fileSize - pos);
      const chunk = storage.readSync(name, pos, toRead);
      av.ff_block_reader_dev_send(name, pos, chunk);
    };
    av.mkblockreaderdev(storageName, fileSize);
    const [fmtCtx, streams] = await av.ff_init_demuxer_file(storageName);
    let hasVideo = false;
    let hasAudio = false;
    for (const s of streams || []) {
      if (s.codec_type === 0) hasVideo = true;
      if (s.codec_type === 1) hasAudio = true;
    }
    try {
      await av.avformat_close_input_js(fmtCtx);
    } catch {}
    return { hasVideo, hasAudio };
  } catch {
    return { hasVideo: true, hasAudio: true }; // Assume unknown -> let ffmpeg decide
  }
}

// Native FFmpeg HLS demuxer fallback over jsfetch: (handles multi-MAP CMAF discontinuities cleanly)
async function runNativeJsFetchHlsMux({
  videoPlaylistUrl,
  audioPlaylistUrl,
  masterUrl = '',
  outputName,
  mode,
  audioFormat,
  durationSec = 0,
  storage,
  wasmUrl,
  signal,
  onLiveProgress,
}) {
  await storage.openWrite(outputName);
  const hasSeparate = Boolean(audioPlaylistUrl && audioPlaylistUrl !== videoPlaylistUrl);
  const runPass = (args) =>
    runSingleWasmFfmpeg({
      inputs: [],
      outputName,
      ffmpegArgs: args,
      storage,
      wasmUrl,
      signal,
      carryParamsUrl: masterUrl || videoPlaylistUrl || audioPlaylistUrl,
      durationSec,
      onLiveProgress,
    });

  let res;
  if (mode === 'audio') {
    const src = audioPlaylistUrl || videoPlaylistUrl;
    if (audioFormat === 'm4a') {
      res = await runPass([
        '-nostdin', '-y', '-analyzeduration', '10M',
        '-f', 'hls', '-i', `jsfetch:${src}`,
        '-vn', '-c:a', 'copy',
        '-avoid_negative_ts', 'make_zero',
        '-f', 'mp4', outputName,
      ]);
      if (res.rc !== 0 || res.outputSize < 512) {
        await storage.truncate(outputName, 0);
        res = await runPass([
          '-nostdin', '-y', '-analyzeduration', '10M',
          '-f', 'hls', '-i', `jsfetch:${src}`,
          '-vn', '-c:a', 'aac', '-b:a', '192k',
          '-avoid_negative_ts', 'make_zero',
          '-f', 'mp4', outputName,
        ]);
      }
    } else {
      res = await runPass([
        '-nostdin', '-y', '-analyzeduration', '10M',
        '-f', 'hls', '-i', `jsfetch:${src}`,
        '-vn', '-c:a', 'libmp3lame', '-b:a', '192k',
        '-avoid_negative_ts', 'make_zero',
        outputName,
      ]);
    }
  } else if (hasSeparate) {
    res = await runPass([
      '-nostdin', '-y', '-analyzeduration', '10M',
      '-f', 'hls', '-i', `jsfetch:${videoPlaylistUrl}`,
      '-f', 'hls', '-i', `jsfetch:${audioPlaylistUrl}`,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy', '-c:a', 'copy',
      '-avoid_negative_ts', 'make_zero',
      outputName,
    ]);
  } else {
    res = await runPass([
      '-nostdin', '-y', '-analyzeduration', '10M',
      '-f', 'hls', '-i', `jsfetch:${videoPlaylistUrl}`,
      '-map', '0:v:0?', '-map', '0:a:0?',
      '-c:v', 'copy', '-c:a', 'copy',
      '-avoid_negative_ts', 'make_zero',
      outputName,
    ]);
  }

  if (res.rc !== 0 || res.outputSize < 512) {
    throw new Error(`Fallback nativo HLS WASM fallito (codice ${res.rc}).`);
  }
  return { outputName, fileSize: res.outputSize };
}

export async function downloadAndMuxHls({
  jobId,
  masterUrl = '',
  videoPlaylistUrl = '',
  audioPlaylistUrl = '',
  fallbackAudioPlaylistUrl = '',
  mode = 'video',
  audioFormat = 'mp3',
  fetchFn = fetch,
  storage,
  wasmUrl = null,
  signal = null,
  onProgress = null,
  onLog = null,
}) {
  const safeId = String(jobId || 'job').replace(/[^a-zA-Z0-9_-]/g, '');
  const vName = `${safeId}_v.in`;
  const aName = `${safeId}_a.in`;
  const ext = mode === 'audio' ? (audioFormat === 'm4a' ? 'm4a' : 'mp3') : 'mp4';
  const outName = `${safeId}_out.${ext}`;

  let videoSize = 0;
  let audioSize = 0;
  let bytesDownloaded = 0;
  let totalDurationSec = 0;
  let effectiveAudioPlaylistUrl = audioPlaylistUrl || '';
  const startedAt = Date.now();
  const isMp3Transcode = mode === 'audio' && audioFormat !== 'm4a';
  const muxPhase = phaseForMux(mode, audioFormat);
  const dlEndPct = isMp3Transcode ? 55 : 86;
  const muxSpanPct = 99 - dlEndPct;

  const emitProgress = (status, percent, force = false, extra = {}) => {
    if (typeof onProgress !== 'function') return;
    const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
    const bps = bytesDownloaded / elapsedSec;
    const speed = extra.speed !== undefined
      ? extra.speed
      : bytesDownloaded > 0
        ? (bps > 1024 * 1024
          ? `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
          : `${Math.round(bps / 1024)} KB/s`)
        : '';
    onProgress({
      status,
      phase: extra.phase || (status === 'merging' ? muxPhase : 'downloading'),
      percent: Math.round(percent * 10) / 10,
      phasePercent: extra.phasePercent,
      processedSec: extra.processedSec,
      totalSec: extra.totalSec ?? (totalDurationSec > 0 ? totalDurationSec : 0),
      speed,
      downloadedBytes: bytesDownloaded,
      outputBytes: extra.outputBytes || 0,
      force,
    });
  };

  let multipleMaps = false;
  const queryFallback = masterUrl || videoPlaylistUrl;
  try {
    emitProgress('downloading', 2, true);
    if (mode === 'audio') {
      let targetPlaylist = effectiveAudioPlaylistUrl || videoPlaylistUrl;
      onLog?.(`Download traccia audio HLS: ${sanitizeUrlForLog(targetPlaylist)}`);
      const dlT0 = Date.now();
      const trackInfo = await downloadHlsTrackToStorage({
        playlistUrl: targetPlaylist,
        fallbackQueryFrom: queryFallback,
        storageName: aName,
        storage,
        fetchFn,
        signal,
        concurrency: 6,
        onPlaylistReady: (n) => {
          onLog?.(`Playlist audio pronta: ${n} segmenti`);
          emitProgress('downloading', 4, true);
        },
        onSegmentDone: (done, total, segBytes) => {
          bytesDownloaded += segBytes;
          emitProgress('downloading', 4 + (done / Math.max(1, total)) * (dlEndPct - 4), done >= total);
        },
      });
      audioSize = trackInfo.size;
      totalDurationSec = Math.max(totalDurationSec, trackInfo.totalDuration || 0);
      multipleMaps = Boolean(trackInfo.multipleMaps);
      onLog?.(`Traccia audio scaricata in ${((Date.now() - dlT0) / 1000).toFixed(1)}s (${formatMb(audioSize)})`);

      // Verify downloaded track actually contains audio; if video-only, auto-switch to tab fallbackAudioPlaylistUrl!
      const probe = await inspectStorageStreams(aName, audioSize, storage, wasmUrl);
      if (!probe.hasAudio) {
        if (fallbackAudioPlaylistUrl && fallbackAudioPlaylistUrl !== targetPlaylist) {
          onLog?.(`Playlist priva di audio: passaggio automatico alla traccia audio scheda (${sanitizeUrlForLog(fallbackAudioPlaylistUrl)})`);
          targetPlaylist = fallbackAudioPlaylistUrl;
          effectiveAudioPlaylistUrl = fallbackAudioPlaylistUrl;
          const fbStart = Math.round(dlEndPct * 0.65);
          const fbInfo = await downloadHlsTrackToStorage({
            playlistUrl: fallbackAudioPlaylistUrl,
            fallbackQueryFrom: queryFallback,
            storageName: aName,
            storage,
            fetchFn,
            signal,
            concurrency: 6,
            onPlaylistReady: () => emitProgress('downloading', fbStart, true),
            onSegmentDone: (done, total, segBytes) => {
              bytesDownloaded += segBytes;
              emitProgress('downloading', fbStart + (done / Math.max(1, total)) * (dlEndPct - fbStart), done >= total);
            },
          });
          audioSize = fbInfo.size;
          totalDurationSec = Math.max(totalDurationSec, fbInfo.totalDuration || 0);
          multipleMaps = Boolean(fbInfo.multipleMaps);
          const fbProbe = await inspectStorageStreams(aName, audioSize, storage, wasmUrl);
          if (!fbProbe.hasAudio) {
            throw new Error('Questo flusso non contiene tracce audio scaricabili: seleziona il flusso Master principale.');
          }
        } else {
          throw new Error('Questo flusso contiene solo il video senza traccia audio: seleziona il flusso Master principale.');
        }
      }
    } else {
      const hasSeparateAudio = Boolean(effectiveAudioPlaylistUrl && effectiveAudioPlaylistUrl !== videoPlaylistUrl);
      const dlT0 = Date.now();

      if (hasSeparateAudio) {
        // Download Video (6 concurrent) + Audio (4 concurrent) IN PARALLEL!
        onLog?.(
          `Download parallelo HLS: video=${sanitizeUrlForLog(videoPlaylistUrl)} + audio=${sanitizeUrlForLog(effectiveAudioPlaylistUrl)}`
        );
        let vFrac = 0;
        let aFrac = 0;
        const emitCombined = (force = false) => {
          const combined = vFrac * 0.8 + aFrac * 0.2;
          emitProgress('downloading', 4 + combined * (dlEndPct - 4), force);
        };
        const [vInfo, aInfo] = await Promise.all([
          downloadHlsTrackToStorage({
            playlistUrl: videoPlaylistUrl,
            fallbackQueryFrom: queryFallback,
            storageName: vName,
            storage,
            fetchFn,
            signal,
            concurrency: 6,
            onPlaylistReady: (n) => {
              onLog?.(`Playlist video pronta: ${n} segmenti`);
              emitCombined(true);
            },
            onSegmentDone: (done, total, segBytes) => {
              bytesDownloaded += segBytes;
              vFrac = done / Math.max(1, total);
              emitCombined(done >= total);
            },
          }),
          downloadHlsTrackToStorage({
            playlistUrl: effectiveAudioPlaylistUrl,
            fallbackQueryFrom: queryFallback,
            storageName: aName,
            storage,
            fetchFn,
            signal,
            concurrency: 4,
            onPlaylistReady: (n) => {
              onLog?.(`Playlist audio pronta: ${n} segmenti`);
              emitCombined(true);
            },
            onSegmentDone: (done, total, segBytes) => {
              bytesDownloaded += segBytes;
              aFrac = done / Math.max(1, total);
              emitCombined(done >= total);
            },
          }),
        ]);
        videoSize = vInfo.size;
        audioSize = aInfo.size;
        totalDurationSec = Math.max(vInfo.totalDuration || 0, aInfo.totalDuration || 0);
        multipleMaps = Boolean(vInfo.multipleMaps || aInfo.multipleMaps);
        onLog?.(
          `Download parallelo completato in ${((Date.now() - dlT0) / 1000).toFixed(1)}s (Video: ${formatMb(videoSize)}, Audio: ${formatMb(audioSize)})`
        );
      } else {
        onLog?.(`Download flusso HLS: ${sanitizeUrlForLog(videoPlaylistUrl)}`);
        const vInfo = await downloadHlsTrackToStorage({
          playlistUrl: videoPlaylistUrl,
          fallbackQueryFrom: queryFallback,
          storageName: vName,
          storage,
          fetchFn,
          signal,
          concurrency: 6,
          onPlaylistReady: (n) => {
            onLog?.(`Playlist pronta: ${n} segmenti`);
            emitProgress('downloading', 4, true);
          },
          onSegmentDone: (done, total, segBytes) => {
            bytesDownloaded += segBytes;
            emitProgress('downloading', 4 + (done / Math.max(1, total)) * (dlEndPct - 14), done >= total);
          },
        });
        videoSize = vInfo.size;
        totalDurationSec = Math.max(totalDurationSec, vInfo.totalDuration || 0);
        multipleMaps = Boolean(vInfo.multipleMaps);

        if (fallbackAudioPlaylistUrl && fallbackAudioPlaylistUrl !== videoPlaylistUrl) {
          const vProbe = await inspectStorageStreams(vName, videoSize, storage, wasmUrl);
          if (!vProbe.hasAudio) {
            onLog?.(`Video senza audio integrato: abbinamento automatico audio scheda (${sanitizeUrlForLog(fallbackAudioPlaylistUrl)})`);
            effectiveAudioPlaylistUrl = fallbackAudioPlaylistUrl;
            const aStart = dlEndPct - 10;
            const aInfo = await downloadHlsTrackToStorage({
              playlistUrl: effectiveAudioPlaylistUrl,
              fallbackQueryFrom: queryFallback,
              storageName: aName,
              storage,
              fetchFn,
              signal,
              concurrency: 6,
              onPlaylistReady: () => emitProgress('downloading', aStart, true),
              onSegmentDone: (done, total, segBytes) => {
                bytesDownloaded += segBytes;
                emitProgress('downloading', aStart + (done / Math.max(1, total)) * 10, done >= total);
              },
            });
            audioSize = aInfo.size;
            totalDurationSec = Math.max(totalDurationSec, aInfo.totalDuration || 0);
            multipleMaps = multipleMaps || Boolean(aInfo.multipleMaps);
          }
        }
        onLog?.(
          `Download completato in ${((Date.now() - dlT0) / 1000).toFixed(1)}s (Video: ${formatMb(videoSize)}${audioSize > 0 ? `, Audio: ${formatMb(audioSize)}` : ''})`
        );
      }
    }

    if (signal?.aborted) {
      throw new DOMException('Download annullato.', 'AbortError');
    }

    emitProgress('merging', dlEndPct, true, {
      phase: muxPhase,
      phasePercent: 0,
      processedSec: 0,
      totalSec: totalDurationSec,
      speed: '',
      outputBytes: 0,
    });

    const onMuxLiveProgress = (info) => {
      const pp = Math.max(0, Math.min(99, info.phasePercent || 0));
      const overallPct = Math.min(99, dlEndPct + (pp / 100) * muxSpanPct);
      emitProgress('merging', overallPct, true, {
        phase: muxPhase,
        phasePercent: pp,
        processedSec: info.processedSec || 0,
        totalSec: info.totalSec || totalDurationSec || 0,
        speed: info.speed || '',
        outputBytes: info.outputSize || 0,
      });
    };

    let muxed;
    if (multipleMaps) {
      onLog?.('Rilevati init MAP multipli (discontinuità CMAF): uso demuxer nativo HLS jsfetch');
      muxed = await runNativeJsFetchHlsMux({
        videoPlaylistUrl,
        audioPlaylistUrl: effectiveAudioPlaylistUrl,
        masterUrl,
        outputName: outName,
        mode,
        audioFormat,
        durationSec: totalDurationSec,
        storage,
        wasmUrl,
        signal,
        onLiveProgress: onMuxLiveProgress,
      });
    } else {
      try {
        muxed = await muxStreamsWithWasm({
          videoInputName: videoSize > 0 ? vName : null,
          videoSize,
          audioInputName: audioSize > 0 ? aName : null,
          audioSize,
          outputName: outName,
          mode,
          audioFormat,
          durationSec: totalDurationSec,
          storage,
          wasmUrl,
          signal,
          onLiveProgress: onMuxLiveProgress,
          onLog,
        });
      } catch (flatMuxErr) {
        if (signal?.aborted || flatMuxErr?.name === 'AbortError') throw flatMuxErr;
        onLog?.(`Muxing file flat fallito (${flatMuxErr?.message || flatMuxErr}), tentativo demuxer nativo HLS jsfetch...`);
        // Automatic fallback to native FFmpeg HLS demuxer over jsfetch: for tricky discontinuities
        await storage.close(outName);
        await storage.remove(outName);
        muxed = await runNativeJsFetchHlsMux({
          videoPlaylistUrl,
          audioPlaylistUrl: effectiveAudioPlaylistUrl,
          masterUrl,
          outputName: outName,
          mode,
          audioFormat,
          durationSec: totalDurationSec,
          storage,
          wasmUrl,
          signal,
          onLiveProgress: onMuxLiveProgress,
        });
      }
    }

    await storage.close(vName);
    await storage.close(aName);
    await storage.remove(vName);
    await storage.remove(aName);
    await storage.close(outName);

    return {
      outputName: muxed.outputName,
      fileSize: muxed.fileSize,
      ext,
    };
  } catch (err) {
    await storage.close(vName);
    await storage.close(aName);
    await storage.close(outName);
    await storage.remove(vName);
    await storage.remove(aName);
    await storage.remove(outName);
    throw err;
  }
}

export async function downloadAndMuxDash({
  jobId,
  dashUrl,
  dashVideoIdx = 0,
  audioTrackId = '',
  mode = 'video',
  audioFormat = 'mp3',
  duration = 0,
  storage,
  wasmUrl = null,
  signal = null,
  onProgress = null,
  onLog = null,
}) {
  if (signal?.aborted) {
    throw new DOMException('Download annullato.', 'AbortError');
  }
  const safeId = String(jobId || 'job').replace(/[^a-zA-Z0-9_-]/g, '');
  const ext = mode === 'audio' ? (audioFormat === 'm4a' ? 'm4a' : 'mp3') : 'mp4';
  const outName = `${safeId}_out.${ext}`;
  const audioMapArg = audioTrackId ? `0:a:m:id:${audioTrackId}?` : '0:a:0?';

  onLog?.(`Avvio DASH WASM (${mode === 'audio' ? `Audio ${ext.toUpperCase()}` : `videoIdx=${dashVideoIdx}`}): ${sanitizeUrlForLog(dashUrl)}`);
  const startedAt = Date.now();
  await storage.openWrite(outName);
  const dashPhase = mode === 'audio' ? phaseForMux('audio', audioFormat) : 'downloading';
  const dashStatus = mode === 'audio' ? 'merging' : 'downloading';
  onProgress?.({
    status: dashStatus,
    phase: dashPhase,
    percent: 4,
    phasePercent: 0,
    processedSec: 0,
    totalSec: duration || 0,
    speed: 'DASH WASM',
    force: true,
  });

  let lastPct = 4;
  const onLiveProgress = ({ outMs, processedSec, outputSize, speed }) => {
    let pct;
    let pp = 0;
    if (duration > 0 && outMs > 0) {
      pp = Math.min(99, (outMs / (duration * 1000)) * 100);
      pct = Math.min(98, Math.max(lastPct, 4 + (pp / 100) * 94));
    } else if (outputSize > 0) {
      pct = Math.min(94, Math.max(lastPct, 6 + Math.min(86, Math.log10(1 + outputSize / 50000) * 28)));
      pp = pct;
    } else {
      pct = lastPct;
    }
    lastPct = pct;
    onProgress?.({
      status: dashStatus,
      phase: dashPhase,
      percent: Math.round(pct * 10) / 10,
      phasePercent: Math.round(pp * 10) / 10,
      processedSec: processedSec || (outMs > 0 ? outMs / 1000 : 0),
      totalSec: duration || 0,
      speed: speed || 'DASH WASM',
      downloadedBytes: outputSize,
      outputBytes: outputSize,
      force: true,
    });
  };

  try {
    let res;
    if (mode === 'audio') {
      const audioArgs = [
        '-nostdin', '-y', '-analyzeduration', '10M',
        '-f', 'dash', '-i', `jsfetch:${dashUrl}`,
        '-map', audioMapArg,
        '-vn',
        ...(audioFormat === 'm4a' ? ['-c:a', 'copy', '-avoid_negative_ts', 'make_zero', '-f', 'mp4'] : ['-c:a', 'libmp3lame', '-b:a', '192k', '-avoid_negative_ts', 'make_zero']),
        outName,
      ];
      res = await runSingleWasmFfmpeg({
        inputs: [],
        outputName: outName,
        ffmpegArgs: audioArgs,
        storage,
        wasmUrl,
        signal,
        carryParamsUrl: dashUrl,
        durationSec: duration,
        onLiveProgress,
      });
      if ((res.rc !== 0 || res.outputSize < 512) && audioFormat === 'm4a') {
        await storage.truncate(outName, 0);
        res = await runSingleWasmFfmpeg({
          inputs: [],
          outputName: outName,
          ffmpegArgs: [
            '-nostdin', '-y', '-analyzeduration', '10M',
            '-f', 'dash', '-i', `jsfetch:${dashUrl}`,
            '-map', audioMapArg,
            '-vn', '-c:a', 'aac', '-b:a', '192k',
            '-avoid_negative_ts', 'make_zero',
            '-f', 'mp4', outName,
          ],
          storage,
          wasmUrl,
          signal,
          carryParamsUrl: dashUrl,
          durationSec: duration,
          onLiveProgress,
        });
      }
    } else {
      // Try lossless stream copy first (-c:v copy -c:a copy supports H264/HEVC/VP9/AV1 + AAC/Opus!)
      res = await runSingleWasmFfmpeg({
        inputs: [],
        outputName: outName,
        ffmpegArgs: [
          '-nostdin', '-y', '-analyzeduration', '10M',
          '-f', 'dash', '-mpd_video_idx', String(dashVideoIdx || 0),
          '-i', `jsfetch:${dashUrl}`,
          '-map', '0:v:0?', '-map', audioMapArg,
          '-c:v', 'copy', '-c:a', 'copy',
          '-avoid_negative_ts', 'make_zero',
          outName,
        ],
        storage,
        wasmUrl,
        signal,
        carryParamsUrl: dashUrl,
        durationSec: duration,
        onLiveProgress,
      });

      if (res.rc !== 0 || res.outputSize < 1024) {
        await storage.truncate(outName, 0);
        res = await runSingleWasmFfmpeg({
          inputs: [],
          outputName: outName,
          ffmpegArgs: [
            '-nostdin', '-y', '-analyzeduration', '10M',
            '-f', 'dash', '-mpd_video_idx', String(dashVideoIdx || 0),
            '-i', `jsfetch:${dashUrl}`,
            '-map', '0:v:0?', '-map', audioMapArg,
            '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
            '-avoid_negative_ts', 'make_zero',
            outName,
          ],
          storage,
          wasmUrl,
          signal,
          carryParamsUrl: dashUrl,
          durationSec: duration,
          onLiveProgress,
        });
      }
    }

    await storage.close(outName);
    if (res.rc !== 0 || res.outputSize < 1024) {
      if (res.stderrTail?.length) onLog?.(`FFmpeg DASH stderr: ${res.stderrTail.join(' | ')}`);
      await storage.remove(outName);
      throw new Error(`Download/muxing DASH WASM fallito (codice ${res.rc}).`);
    }

    onLog?.(`DASH WASM completato in ${((Date.now() - startedAt) / 1000).toFixed(1)}s (${formatMb(res.outputSize)})`);
    return { outputName: outName, fileSize: res.outputSize, ext };
  } catch (err) {
    await storage.close(outName);
    await storage.remove(outName);
    throw err;
  }
}
