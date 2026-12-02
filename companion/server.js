'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { URL } = require('node:url');
const { loadConfig, saveConfig, ensureDirs, cleanTempDir } = require('./config');
const { resolveBinaries, installOrUpdateYtDlp } = require('./binaries');
const { JobManager } = require('./jobManager');
const { isNativeHostRegistered } = require('./nativeSetup');

const VERSION = '1.0.0';
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes auto-shutdown when started on-demand via Native Messaging

function isOriginAllowed(origin) {
  if (!origin) return true; // Local CLI / test runner without Origin header
  return typeof origin === 'string' && origin.startsWith('chrome-extension://');
}

function sendJson(res, statusCode, payload, origin) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (origin && origin.startsWith('chrome-extension://')) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, DELETE, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Access-Control-Allow-Private-Network'] = 'true';
    headers['Vary'] = 'Origin';
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Richiesta troppo grande.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Body JSON non valido.'));
      }
    });
    req.on('error', reject);
  });
}

function createCompanionServer(options = {}) {
  const config = loadConfig();
  if (options.downloadDir) {
    config.downloadDir = options.downloadDir;
  }
  ensureDirs(config);
  cleanTempDir();

  const jobManager = new JobManager();
  let setupPromise = null;
  let server = null;
  let lastActivityAt = Date.now();

  const touchActivity = () => {
    lastActivityAt = Date.now();
  };

  const hasActiveWork = () => {
    if (setupPromise) return true;
    return jobManager.listJobs().some((j) => j.status === 'downloading' || j.status === 'merging');
  };

  const getHealthPayload = () => {
    const currentCfg = loadConfig();
    if (options.downloadDir) currentCfg.downloadDir = options.downloadDir;
    const bins = resolveBinaries({ includeVersion: true });
    return {
      ok: true,
      version: VERSION,
      autoIdle: Boolean(options.autoIdle),
      nativeMessaging: isNativeHostRegistered(),
      binaries: {
        ytDlp: Boolean(bins.ytDlpPath),
        ytDlpPath: bins.ytDlpPath,
        ytDlpVersion: bins.ytDlpVersion,
        ffmpeg: Boolean(bins.ffmpegPath),
        ffprobe: Boolean(bins.ffprobePath),
        node: bins.nodeVersion,
      },
      config: {
        port: options.port ?? currentCfg.port,
        downloadDir: currentCfg.downloadDir,
      },
    };
  };

  server = http.createServer(async (req, res) => {
    touchActivity();
    const origin = req.headers.origin || '';

    if (!isOriginAllowed(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Origin non consentito.' }));
      return;
    }

    if (req.method === 'OPTIONS') {
      const headers = {
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Private-Network': 'true',
      };
      if (origin && origin.startsWith('chrome-extension://')) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Vary'] = 'Origin';
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }

    let pathname = '/';
    let parsedUrl = null;
    try {
      parsedUrl = new URL(req.url, 'http://127.0.0.1');
      pathname = parsedUrl.pathname;
    } catch {
      sendJson(res, 400, { ok: false, error: 'URL richiesta non valido.' }, origin);
      return;
    }

    try {
      // GET /api/health
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, getHealthPayload(), origin);
        return;
      }

      // POST /api/setup-ytdlp
      if (req.method === 'POST' && pathname === '/api/setup-ytdlp') {
        if (!setupPromise) {
          setupPromise = installOrUpdateYtDlp().finally(() => {
            setupPromise = null;
          });
        }
        const installed = await setupPromise;
        sendJson(res, 200, {
          ok: true,
          installed,
          ...getHealthPayload(),
        }, origin);
        return;
      }

      // POST /api/probe
      if (req.method === 'POST' && pathname === '/api/probe') {
        const body = await readJsonBody(req);
        const result = await jobManager.probeUrl({
          url: body.url,
          pageUrl: body.pageUrl || '',
          pageTitle: body.pageTitle || '',
          headers: body.headers || {},
          cookies: body.cookies || '',
        });
        sendJson(res, 200, result, origin);
        return;
      }

      // POST /api/download
      if (req.method === 'POST' && pathname === '/api/download') {
        const body = await readJsonBody(req);
        const job = jobManager.startDownload({
          url: body.url,
          pageUrl: body.pageUrl || '',
          pageTitle: body.pageTitle || '',
          title: body.title || '',
          thumbnail: body.thumbnail || null,
          formatOption: body.formatOption || {},
          headers: body.headers || {},
          cookies: body.cookies || '',
          downloadDir: body.downloadDir || options.downloadDir || '',
          deliverViaBrowser: Boolean(body.deliverViaBrowser),
        });
        sendJson(res, 200, { ok: true, job }, origin);
        return;
      }

      // GET /api/jobs/:id/file?token=... (streams completed file to Brave native chrome.downloads)
      const fileMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/file$/);
      if (req.method === 'GET' && fileMatch) {
        const jobId = decodeURIComponent(fileMatch[1]);
        const token = parsedUrl?.searchParams?.get('token') || '';
        const info = jobManager.consumeJobFile(jobId, token);
        if (!info.ok) {
          sendJson(res, info.statusCode || 404, { ok: false, error: info.error }, origin);
          return;
        }
        const stat = fs.statSync(info.filePath);
        const ext = path.extname(info.filename).toLowerCase();
        const contentType =
          ext === '.mp3' ? 'audio/mpeg' : ext === '.m4a' ? 'audio/mp4' : 'video/mp4';
        const asciiName = info.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': String(stat.size),
          'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(info.filename)}`,
          'Cache-Control': 'no-store',
        });
        const stream = fs.createReadStream(info.filePath);
        stream.on('error', () => {
          try { res.end(); } catch {}
        });
        res.on('finish', () => {
          if (info.cleanupAfterSend) {
            setTimeout(() => jobManager.cleanupStagedFile(jobId), 1500);
          }
        });
        stream.pipe(res);
        return;
      }

      // GET /api/jobs
      if (req.method === 'GET' && pathname === '/api/jobs') {
        sendJson(res, 200, { ok: true, jobs: jobManager.listJobs() }, origin);
        return;
      }

      // POST /api/jobs/clear
      if (req.method === 'POST' && pathname === '/api/jobs/clear') {
        const removed = jobManager.clearFinished();
        sendJson(res, 200, { ok: true, removed }, origin);
        return;
      }

      // POST /api/jobs/:id/cancel
      const cancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && cancelMatch) {
        const canceled = jobManager.cancelJob(decodeURIComponent(cancelMatch[1]));
        sendJson(res, canceled ? 200 : 404, { ok: canceled }, origin);
        return;
      }

      // POST /api/jobs/:id/reveal
      const revealMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/reveal$/);
      if (req.method === 'POST' && revealMatch) {
        const result = jobManager.revealJobFile(decodeURIComponent(revealMatch[1]));
        sendJson(res, result.ok ? 200 : 404, result, origin);
        return;
      }

      // POST /api/open-folder
      if (req.method === 'POST' && pathname === '/api/open-folder') {
        const result = jobManager.openDownloadFolder();
        sendJson(res, 200, result, origin);
        return;
      }

      // POST /api/config
      if (req.method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const updated = saveConfig({
          downloadDir: body.downloadDir,
        });
        sendJson(res, 200, { ok: true, config: { port: updated.port, downloadDir: updated.downloadDir } }, origin);
        return;
      }

      // POST /api/shutdown
      if (req.method === 'POST' && pathname === '/api/shutdown') {
        sendJson(res, 200, { ok: true, message: 'Arresto del companion in corso...' }, origin);
        jobManager.cancelAll();
        cleanTempDir();
        setTimeout(() => {
          server.close(() => {
            if (options.exitOnShutdown !== false) {
              process.exit(0);
            }
          });
        }, 100);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Endpoint non trovato.' }, origin);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message || 'Errore interno del server.' }, origin);
    }
  });

  let idleTimer = null;
  if (options.autoIdle) {
    idleTimer = setInterval(() => {
      if (!hasActiveWork() && Date.now() - lastActivityAt > IDLE_TIMEOUT_MS) {
        clearInterval(idleTimer);
        cleanTempDir();
        server.close(() => {
          if (options.exitOnShutdown !== false) {
            process.exit(0);
          }
        });
      }
    }, 30000);
    idleTimer.unref();
  }

  return { server, jobManager };
}

function startStandalone() {
  const config = loadConfig();
  const autoIdle = process.argv.includes('--auto-idle');
  const { server, jobManager } = createCompanionServer({ exitOnShutdown: true, autoIdle });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`[companion] Il server è già attivo su http://127.0.0.1:${config.port}`);
      process.exit(0);
    }
    console.error('[companion] Errore server:', err.message);
    process.exit(1);
  });

  server.listen(config.port, '127.0.0.1', () => {
    const bins = resolveBinaries({ includeVersion: true });
    console.log('=====================================================');
    console.log(` DropBot Companion v${VERSION}`);
    console.log(` In ascolto su : http://127.0.0.1:${config.port}`);
    console.log(` Cartella file : ${config.downloadDir}`);
    console.log(` yt-dlp        : ${bins.ytDlpPath ? `v${bins.ytDlpVersion || 'ok'}` : 'NON INSTALLATO (usa popup o npm run setup)'}`);
    console.log(` FFmpeg        : ${bins.ffmpegPath ? 'OK' : 'NON TROVATO'}`);
    console.log('=====================================================');
  });

  const gracefulStop = () => {
    jobManager.cancelAll();
    cleanTempDir();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGINT', gracefulStop);
  process.on('SIGTERM', gracefulStop);
}

if (require.main === module) {
  startStandalone();
}

module.exports = { createCompanionServer };
