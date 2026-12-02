// Offscreen Document bridge between MV3 Service Worker and Dedicated WASM Workers.
// Spawns one isolated Web Worker per active WASM job for true multi-core parallelism,
// instant memory reclamation on finish, and hard-terminate cancelation safety.

const jobWorkers = new Map(); // jobId -> { worker, title, qualityLabel, mode, audioFormat, ready, canceled, bootTimer, cancelTimer }
const blobRegistry = new Map(); // jobId -> { blobUrl, outputName }
let heartbeatTimer = null;

function syncHeartbeat() {
  const hasActive = jobWorkers.size > 0 || blobRegistry.size > 0;
  if (hasActive && !heartbeatTimer) {
    heartbeatTimer = setInterval(() => {
      chrome.runtime.sendMessage({ type: 'WASM_HEARTBEAT' }).catch?.(() => {});
    }, 20000);
  } else if (!hasActive && heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function mimeForExt(ext) {
  const e = String(ext || '').toLowerCase();
  if (e === 'mp3') return 'audio/mpeg';
  if (e === 'm4a') return 'audio/mp4';
  if (e === 'webm') return 'video/webm';
  return 'video/mp4';
}

function safeIdForJob(jobId) {
  return String(jobId || 'job').replace(/[^a-zA-Z0-9_-]/g, '');
}

async function removeJobOpfsFiles(jobId) {
  const prefix = `${safeIdForJob(jobId)}_`;
  try {
    const root = await navigator.storage.getDirectory();
    for await (const [name] of root.entries()) {
      if (name.startsWith(prefix)) {
        try {
          await root.removeEntry(name);
        } catch {}
      }
    }
  } catch {}
}

async function cleanStaleOpfsFiles() {
  if (jobWorkers.size > 0 || blobRegistry.size > 0) return;
  try {
    const root = await navigator.storage.getDirectory();
    for await (const [name] of root.entries()) {
      if (/_(v|a|src)\.in$|_out\.(mp4|mp3|m4a|webm|mkv|mov|m4v)$/.test(name)) {
        try {
          await root.removeEntry(name);
        } catch {}
      }
    }
  } catch {}
}

cleanStaleOpfsFiles();

function disposeJobWorker(jobId) {
  const entry = jobWorkers.get(jobId);
  if (!entry) return null;
  if (entry.bootTimer) clearTimeout(entry.bootTimer);
  if (entry.cancelTimer) clearTimeout(entry.cancelTimer);
  jobWorkers.delete(jobId);
  try {
    entry.worker.terminate();
  } catch {}
  syncHeartbeat();
  return entry;
}

function spawnWorkerForJob(job, wasmUrl) {
  const jobId = job.jobId;
  // Clean up any stale worker with the same ID
  disposeJobWorker(jobId);

  const worker = new Worker('./worker.js', { type: 'module' });
  const entry = {
    worker,
    title: job.title || '',
    qualityLabel: job.qualityLabel || '',
    mode: job.mode || 'video',
    audioFormat: job.audioFormat || 'mp3',
    ready: false,
    canceled: false,
    bootTimer: null,
    cancelTimer: null,
  };
  jobWorkers.set(jobId, entry);
  syncHeartbeat();

  entry.bootTimer = setTimeout(() => {
    if (!entry.ready && jobWorkers.get(jobId) === entry) {
      disposeJobWorker(jobId);
      chrome.runtime.sendMessage({
        type: 'WASM_JOB_ERROR',
        jobId,
        canceled: false,
        error: 'Timeout avvio Web Worker WASM.',
      }).catch?.(() => {});
    }
  }, 15000);

  worker.addEventListener('message', async (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (jobWorkers.get(jobId) !== entry) return;

    if (msg.type === 'WORKER_READY') {
      entry.ready = true;
      if (entry.bootTimer) {
        clearTimeout(entry.bootTimer);
        entry.bootTimer = null;
      }
      if (entry.canceled) {
        disposeJobWorker(jobId);
        await removeJobOpfsFiles(jobId);
        return;
      }
      worker.postMessage({
        type: 'START_WASM_JOB',
        job: { ...job, wasmUrl },
      });
      return;
    }

    if (msg.type === 'WASM_JOB_LOG') {
      chrome.runtime.sendMessage({
        type: 'WASM_JOB_LOG',
        jobId,
        text: msg.text,
      }).catch?.(() => {});
      return;
    }

    if (msg.type === 'WASM_JOB_PROGRESS') {
      if (entry.canceled) return;
      chrome.runtime.sendMessage({
        type: 'WASM_JOB_PROGRESS',
        jobId,
        status: msg.status,
        phase: msg.phase,
        percent: msg.percent,
        phasePercent: msg.phasePercent,
        processedSec: msg.processedSec,
        totalSec: msg.totalSec,
        speed: msg.speed,
        downloadedBytes: msg.downloadedBytes,
        outputBytes: msg.outputBytes,
      }).catch?.(() => {});
      return;
    }

    if (msg.type === 'WASM_JOB_DONE') {
      const wasCanceled = entry.canceled;
      const meta = disposeJobWorker(jobId) || entry;
      if (wasCanceled) {
        await removeJobOpfsFiles(jobId);
        return;
      }
      try {
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle(msg.outputName);
        const file = await handle.getFile();
        // Wrap OPFS File in Blob with explicit MIME type (zero RAM copy; Blob references OPFS file)
        const typedBlob = new Blob([file], { type: mimeForExt(msg.ext) });
        const blobUrl = URL.createObjectURL(typedBlob);
        blobRegistry.set(jobId, { blobUrl, outputName: msg.outputName });
        syncHeartbeat();

        chrome.runtime.sendMessage({
          type: 'WASM_JOB_READY_TO_SAVE',
          jobId,
          blobUrl,
          fileSize: file.size || msg.fileSize,
          ext: msg.ext,
          title: meta.title || '',
          qualityLabel: meta.qualityLabel || '',
          mode: meta.mode || 'video',
          audioFormat: meta.audioFormat || 'mp3',
        }).catch?.(() => {});
      } catch (err) {
        await removeJobOpfsFiles(jobId);
        chrome.runtime.sendMessage({
          type: 'WASM_JOB_ERROR',
          jobId,
          canceled: false,
          error: `Errore apertura output OPFS: ${err.message}`,
        }).catch?.(() => {});
      }
      return;
    }

    if (msg.type === 'WASM_JOB_ERROR') {
      const wasCanceled = entry.canceled || Boolean(msg.canceled);
      disposeJobWorker(jobId);
      if (wasCanceled) {
        await removeJobOpfsFiles(jobId);
      }
      chrome.runtime.sendMessage({
        type: 'WASM_JOB_ERROR',
        jobId,
        canceled: wasCanceled,
        error: msg.error,
      }).catch?.(() => {});
    }
  });

  worker.addEventListener('error', async (errEvent) => {
    if (jobWorkers.get(jobId) !== entry) return;
    const wasCanceled = entry.canceled;
    disposeJobWorker(jobId);
    await removeJobOpfsFiles(jobId);
    chrome.runtime.sendMessage({
      type: 'WASM_JOB_ERROR',
      jobId,
      canceled: wasCanceled,
      error: errEvent?.message || 'Errore critico nel worker WASM.',
    }).catch?.(() => {});
  });

  worker.addEventListener('messageerror', async () => {
    if (jobWorkers.get(jobId) !== entry) return;
    const wasCanceled = entry.canceled;
    disposeJobWorker(jobId);
    await removeJobOpfsFiles(jobId);
    chrome.runtime.sendMessage({
      type: 'WASM_JOB_ERROR',
      jobId,
      canceled: wasCanceled,
      error: 'Errore serializzazione messaggi del worker WASM.',
    }).catch?.(() => {});
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;

  (async () => {
    if (msg.type === 'OFFSCREEN_PING') {
      sendResponse({ ok: true, ready: true, activeWorkers: jobWorkers.size });
      return;
    }

    if (msg.type === 'OFFSCREEN_START_JOB') {
      const wasmUrl = chrome.runtime.getURL('wasm/libav-6.5.7.1-h264-aac-mp3.wasm.wasm');
      if (!msg.job?.jobId) {
        sendResponse({ ok: false, error: 'jobId mancante' });
        return;
      }
      spawnWorkerForJob(msg.job, wasmUrl);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'OFFSCREEN_CANCEL_JOB') {
      const entry = jobWorkers.get(msg.jobId);
      if (entry) {
        entry.canceled = true;
        try {
          entry.worker.postMessage({ type: 'CANCEL_WASM_JOB', jobId: msg.jobId });
        } catch {}
        // Safety hard-terminate fallback if worker is busy in heavy WASM frame
        if (!entry.cancelTimer) {
          entry.cancelTimer = setTimeout(async () => {
            if (jobWorkers.get(msg.jobId) === entry) {
              disposeJobWorker(msg.jobId);
              await removeJobOpfsFiles(msg.jobId);
              chrome.runtime.sendMessage({
                type: 'WASM_JOB_ERROR',
                jobId: msg.jobId,
                canceled: true,
                error: "Annullato dall'utente.",
              }).catch?.(() => {});
            }
          }, 700);
        }
      } else {
        await removeJobOpfsFiles(msg.jobId);
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'OFFSCREEN_CLEANUP_BLOB') {
      const entry = blobRegistry.get(msg.jobId);
      if (entry) {
        try { URL.revokeObjectURL(entry.blobUrl); } catch {}
        try {
          const root = await navigator.storage.getDirectory();
          await root.removeEntry(entry.outputName);
        } catch {}
        blobRegistry.delete(msg.jobId);
        syncHeartbeat();
      }
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false });
  })();

  return true;
});
