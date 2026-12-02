// Dedicated Web Worker running inside the MV3 Offscreen Document.
// Uses OPFS FileSystemSyncAccessHandle for zero-RAM streaming I/O with libav.wasm.

if (typeof globalThis.LibAV === 'undefined') {
  globalThis.LibAV = {};
}

import {
  downloadAndMuxHls,
  downloadAndMuxDash,
  muxStreamsWithWasm,
} from '../lib/wasmMuxer.mjs';

class OpfsStorageAdapter {
  constructor() {
    this.rootPromise = navigator.storage.getDirectory();
    this.handles = new Map(); // filename -> FileSystemSyncAccessHandle
  }

  async openWrite(name) {
    await this.close(name);
    const root = await this.rootPromise;
    const fileHandle = await root.getFileHandle(name, { create: true });
    const syncHandle = await fileHandle.createSyncAccessHandle();
    syncHandle.truncate(0);
    this.handles.set(name, syncHandle);
  }

  writeSync(name, pos, uint8) {
    const h = this.handles.get(name);
    if (!h) throw new Error(`Handle OPFS non aperto: ${name}`);
    h.write(uint8, { at: pos });
  }

  readSync(name, pos, len) {
    const h = this.handles.get(name);
    if (!h) return new Uint8Array(0);
    const buf = new Uint8Array(len);
    const bytesRead = h.read(buf, { at: pos });
    return bytesRead === len ? buf : buf.subarray(0, bytesRead);
  }

  async truncate(name, size = 0) {
    const h = this.handles.get(name);
    if (h) {
      h.truncate(size);
      h.flush();
    }
  }

  async flush(name) {
    const h = this.handles.get(name);
    if (h) h.flush();
  }

  async close(name) {
    const h = this.handles.get(name);
    if (h) {
      try {
        h.flush();
        h.close();
      } catch {
        // Ignore close errors
      }
      this.handles.delete(name);
    }
  }

  async remove(name) {
    await this.close(name);
    try {
      const root = await this.rootPromise;
      await root.removeEntry(name);
    } catch {
      // File may already be deleted
    }
  }
}

const activeJobs = new Map(); // jobId -> AbortController

async function readChunkWithTimeout(reader, timeoutMs, signal) {
  let timer = null;
  let timedOut = false;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve({ timedOut: true });
    }, timeoutMs);
  });
  const abortPromise = signal
    ? new Promise((resolve) => {
        if (signal.aborted) {
          resolve({ aborted: true });
          return;
        }
        signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true });
      })
    : null;

  const racers = [reader.read().then((r) => ({ ...r, timedOut: false, aborted: false })), timeoutPromise];
  if (abortPromise) racers.push(abortPromise);

  try {
    const res = await Promise.race(racers);
    if (res.aborted) {
      try { await reader.cancel(); } catch {}
      throw new DOMException('Download annullato.', 'AbortError');
    }
    if (res.timedOut || timedOut) {
      try { await reader.cancel(); } catch {}
      throw new Error(`Timeout lettura stream (${Math.round(timeoutMs / 1000)}s).`);
    }
    return res;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function streamUrlToStorage(url, storageName, storage, signal, onProgress, { maxPercent = 98, maxRetries = 4, timeoutMs = 25000 } = {}) {
  await storage.openWrite(storageName);
  let offset = 0;
  let total = 0;
  let supportsRange = false;
  const startedAt = Date.now();

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Download annullato.', 'AbortError');
    }
    const headers = {};
    if (offset > 0 && supportsRange) {
      headers.Range = `bytes=${offset}-`;
    } else if (offset > 0) {
      offset = 0;
      await storage.truncate(storageName, 0);
    }

    const reqCtrl = new AbortController();
    const timer = setTimeout(() => reqCtrl.abort(), timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([reqCtrl.signal, signal]) : reqCtrl.signal;

    try {
      const res = await fetch(url, { headers, signal: combinedSignal });
      clearTimeout(timer);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (offset === 0) {
        const cl = Number(res.headers.get('content-length') || 0);
        if (Number.isFinite(cl) && cl > 0) total = cl;
        const ar = (res.headers.get('accept-ranges') || '').toLowerCase();
        supportsRange = ar === 'bytes' || res.status === 206;
      } else if (res.status !== 206) {
        // Server ignored Range header; restart from 0
        offset = 0;
        await storage.truncate(storageName, 0);
      }

      if (!res.body) {
        const buf = new Uint8Array(await res.arrayBuffer());
        storage.writeSync(storageName, offset, buf);
        offset += buf.byteLength;
        break;
      }

      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await readChunkWithTimeout(reader, timeoutMs, signal);
        if (done) break;
        storage.writeSync(storageName, offset, value);
        offset += value.byteLength;
        const elapsed = Math.max(0.2, (Date.now() - startedAt) / 1000);
        const bps = offset / elapsed;
        const speed = bps > 1024 * 1024
          ? `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
          : `${Math.round(bps / 1024)} KB/s`;
        const pct = total > 0
          ? Math.min(maxPercent, 2 + (offset / total) * (maxPercent - 2))
          : Math.min(maxPercent - 4, 5 + Math.log10(1 + offset / 65536) * 28);
        onProgress({ status: 'downloading', percent: Math.round(pct * 10) / 10, speed, downloadedBytes: offset });
      }

      if (total > 0 && offset < total && attempt + 1 < maxRetries) {
        continue;
      }
      break;
    } catch (err) {
      clearTimeout(timer);
      if (signal?.aborted) {
        throw new DOMException('Download annullato.', 'AbortError');
      }
      if (attempt + 1 >= maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 400 * Math.pow(2, attempt)));
    }
  }

  if (offset < 256) {
    throw new Error('File scaricato vuoto o troncato.');
  }
  await storage.flush(storageName);
  return offset;
}

async function downloadDirectVideoWithWasm(job, storage, signal, onProgress) {
  const safeId = String(job.jobId || 'job').replace(/[^a-zA-Z0-9_-]/g, '');
  const extMatch = String(job.url || '').match(/\.([a-z0-9]{2,4})(\?|$)/i);
  const rawExt = extMatch ? extMatch[1].toLowerCase() : 'mp4';
  const ext = ['mp4', 'webm', 'mkv', 'mov', 'm4v', 'mp3', 'm4a'].includes(rawExt) ? rawExt : 'mp4';
  const outName = `${safeId}_out.${ext}`;

  try {
    const fileSize = await streamUrlToStorage(job.url, outName, storage, signal, onProgress, { maxPercent: 98 });
    await storage.close(outName);
    return { outputName: outName, fileSize, ext };
  } catch (err) {
    await storage.close(outName);
    await storage.remove(outName);
    throw err;
  }
}

async function downloadDirectAudioWithWasm(job, storage, signal, onProgress, onLog) {
  const safeId = String(job.jobId || 'job').replace(/[^a-zA-Z0-9_-]/g, '');
  const inName = `${safeId}_src.in`;
  const ext = job.audioFormat === 'm4a' ? 'm4a' : 'mp3';
  const outName = `${safeId}_out.${ext}`;
  const isMp3 = ext !== 'm4a';
  const dlEndPct = isMp3 ? 55 : 86;
  const muxSpanPct = 99 - dlEndPct;
  const phase = isMp3 ? 'converting_mp3' : 'finalizing_m4a';

  try {
    onLog?.(`Download diretto per estrazione audio ${ext.toUpperCase()}...`);
    const dlT0 = Date.now();
    const offset = await streamUrlToStorage(job.url, inName, storage, signal, onProgress, { maxPercent: dlEndPct });
    onLog?.(`File sorgente scaricato in ${((Date.now() - dlT0) / 1000).toFixed(1)}s (${(offset / 1048576).toFixed(2)} MB)`);
    onProgress({
      status: 'merging',
      phase,
      percent: dlEndPct,
      phasePercent: 0,
      processedSec: 0,
      totalSec: job.duration || 0,
      speed: '',
      downloadedBytes: offset,
      outputBytes: 0,
      force: true,
    });

    const muxed = await muxStreamsWithWasm({
      videoInputName: inName,
      videoSize: offset,
      outputName: outName,
      mode: 'audio',
      audioFormat: ext,
      durationSec: job.duration || 0,
      storage,
      wasmUrl: job.wasmUrl,
      signal,
      onLog,
      onLiveProgress: (info) => {
        const pp = Math.max(0, Math.min(99, info.phasePercent || 0));
        const overallPct = Math.min(99, dlEndPct + (pp / 100) * muxSpanPct);
        onProgress({
          status: 'merging',
          phase,
          percent: Math.round(overallPct * 10) / 10,
          phasePercent: Math.round(pp * 10) / 10,
          processedSec: info.processedSec || 0,
          totalSec: info.totalSec || job.duration || 0,
          speed: info.speed || '',
          downloadedBytes: offset,
          outputBytes: info.outputSize || 0,
          force: true,
        });
      },
    });

    await storage.close(inName);
    await storage.remove(inName);
    await storage.close(outName);
    return { outputName: muxed.outputName, fileSize: muxed.fileSize, ext };
  } catch (err) {
    await storage.close(inName);
    await storage.close(outName);
    await storage.remove(inName);
    await storage.remove(outName);
    throw err;
  }
}

async function runJob(job) {
  const controller = new AbortController();
  activeJobs.set(job.jobId, controller);
  const storage = new OpfsStorageAdapter();

  let lastReportAt = 0;
  let lastStatus = '';
  const onProgress = (prog) => {
    const now = Date.now();
    const statusChanged = prog.status !== lastStatus;
    const isUrgent = Boolean(prog.force) || statusChanged || prog.status === 'merging';
    if (!isUrgent && now - lastReportAt < 300) return;
    if (prog.status === 'merging' && !statusChanged && now - lastReportAt < 250) return;
    lastReportAt = now;
    lastStatus = prog.status || '';
    self.postMessage({
      type: 'WASM_JOB_PROGRESS',
      jobId: job.jobId,
      status: prog.status,
      phase: prog.phase,
      percent: prog.percent,
      phasePercent: prog.phasePercent,
      processedSec: prog.processedSec,
      totalSec: prog.totalSec,
      speed: prog.speed,
      downloadedBytes: prog.downloadedBytes,
      outputBytes: prog.outputBytes,
    });
  };

  const onLog = (text) => {
    if (!text) return;
    self.postMessage({
      type: 'WASM_JOB_LOG',
      jobId: job.jobId,
      text: String(text),
    });
  };

  onProgress({ status: 'downloading', percent: 2, speed: 'Avvio worker...', force: true });

  try {
    let result;
    if (job.streamType === 'dash') {
      result = await downloadAndMuxDash({
        jobId: job.jobId,
        dashUrl: job.dashUrl || job.url,
        dashVideoIdx: job.dashVideoIdx || 0,
        audioTrackId: job.dashAudioId || '',
        mode: job.mode || 'video',
        audioFormat: job.audioFormat || 'mp3',
        duration: job.duration || 0,
        storage,
        wasmUrl: job.wasmUrl,
        signal: controller.signal,
        onProgress,
        onLog,
      });
    } else if (job.streamType === 'direct' && job.mode === 'audio') {
      result = await downloadDirectAudioWithWasm(job, storage, controller.signal, onProgress, onLog);
    } else if (job.streamType === 'direct') {
      onLog('Download diretto stream in OPFS...');
      result = await downloadDirectVideoWithWasm(job, storage, controller.signal, onProgress);
      onLog(`Download diretto completato (${(result.fileSize / 1048576).toFixed(2)} MB)`);
    } else {
      result = await downloadAndMuxHls({
        jobId: job.jobId,
        masterUrl: job.masterUrl || job.url || '',
        videoPlaylistUrl: job.videoPlaylistUrl || job.url,
        audioPlaylistUrl: job.audioPlaylistUrl || '',
        fallbackAudioPlaylistUrl: job.fallbackAudioPlaylistUrl || '',
        mode: job.mode || 'video',
        audioFormat: job.audioFormat || 'mp3',
        storage,
        wasmUrl: job.wasmUrl,
        signal: controller.signal,
        onProgress,
        onLog,
      });
    }

    self.postMessage({
      type: 'WASM_JOB_DONE',
      jobId: job.jobId,
      outputName: result.outputName,
      fileSize: result.fileSize,
      ext: result.ext,
    });
  } catch (err) {
    const isAbort = controller.signal.aborted || err?.name === 'AbortError';
    self.postMessage({
      type: 'WASM_JOB_ERROR',
      jobId: job.jobId,
      canceled: isAbort,
      error: isAbort ? 'Annullato dall\'utente.' : (err?.message || String(err)),
    });
  } finally {
    activeJobs.delete(job.jobId);
  }
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

  if (msg.type === 'START_WASM_JOB') {
    runJob(msg.job);
  } else if (msg.type === 'CANCEL_WASM_JOB') {
    const ctrl = activeJobs.get(msg.jobId);
    if (ctrl) ctrl.abort();
  }
});

self.postMessage({ type: 'WORKER_READY' });
