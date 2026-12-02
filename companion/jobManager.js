'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { TEMP_DIR, loadConfig } = require('./config');
const { resolveBinaries } = require('./binaries');
const { normalizeProbeResult, normalizeFfprobeResult } = require('./formatNormalizer');

const DRM_REGEX = /DRM\s*protected|Widevine|PlayReady|FairPlay|is\s+DRM|This\s+video\s+is\s+DRM|encrypted\s+stream/i;
const GENERIC_TITLES = new Set(['master', 'index', 'playlist', 'manifest', 'video', 'stream', 'chunklist', 'media']);
const STREAM_URL_REGEX = /\.(m3u8|mpd|mp4|webm|mkv|mov|m4v|mp3|m4a|flv)(\?|$)/i;

function sanitizeHeaderValue(val) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\r\n]+/g, ' ').trim();
}

function sanitizeWindowsFilename(name, maxLen = 130) {
  if (typeof name !== 'string') return 'Video';
  let clean = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!clean) clean = 'Video';
  if (clean.length > maxLen) {
    clean = clean.slice(0, maxLen).trim().replace(/[. ]+$/g, '');
  }
  return clean || 'Video';
}

function isValidHttpUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isGenericTitle(title) {
  if (!title || typeof title !== 'string') return true;
  const normalized = title.trim().toLowerCase().replace(/\.[^.]+$/, '');
  return !normalized || GENERIC_TITLES.has(normalized);
}

function writeTempCookies(cookiesText) {
  if (!cookiesText || typeof cookiesText !== 'string' || !cookiesText.trim()) {
    return { path: null, cleanup: () => {} };
  }
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const cookiePath = path.join(TEMP_DIR, `cookies_${crypto.randomUUID()}.txt`);
  fs.writeFileSync(cookiePath, cookiesText, { encoding: 'utf8', mode: 0o600 });
  let cleaned = false;
  return {
    path: cookiePath,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      try {
        if (fs.existsSync(cookiePath)) {
          fs.rmSync(cookiePath, { force: true });
        }
      } catch {
        // Ignore cleanup failure
      }
    },
  };
}

function buildHeaderArgsForYtDlp(headers = {}, pageUrl = '') {
  const args = [];
  const referer = sanitizeHeaderValue(headers.referer || pageUrl || '');
  const origin = sanitizeHeaderValue(headers.origin || '');
  const userAgent = sanitizeHeaderValue(headers.userAgent || '');
  const authorization = sanitizeHeaderValue(headers.authorization || '');

  if (referer && isValidHttpUrl(referer)) {
    args.push('--add-header', `Referer:${referer}`);
  }
  if (origin && isValidHttpUrl(origin)) {
    args.push('--add-header', `Origin:${origin}`);
  }
  if (authorization) {
    args.push('--add-header', `Authorization:${authorization}`);
  }
  if (userAgent) {
    args.push('--user-agent', userAgent);
  }
  return args;
}

function buildFfmpegHeadersString(headers = {}, pageUrl = '') {
  const lines = [];
  const referer = sanitizeHeaderValue(headers.referer || pageUrl || '');
  const origin = sanitizeHeaderValue(headers.origin || '');
  const userAgent = sanitizeHeaderValue(headers.userAgent || '');
  const authorization = sanitizeHeaderValue(headers.authorization || '');

  if (referer && isValidHttpUrl(referer)) lines.push(`Referer: ${referer}`);
  if (origin && isValidHttpUrl(origin)) lines.push(`Origin: ${origin}`);
  if (authorization) lines.push(`Authorization: ${authorization}`);
  if (userAgent) lines.push(`User-Agent: ${userAgent}`);
  return lines.length > 0 ? lines.join('\r\n') + '\r\n' : '';
}

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        shell: false,
        stdio: 'ignore',
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // Process may already have exited
  }
}

class JobManager {
  constructor() {
    this.jobs = new Map();
    this.processes = new Map();
  }

  listJobs() {
    return Array.from(this.jobs.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 50);
  }

  getJob(id) {
    return this.jobs.get(id) || null;
  }

  clearFinished() {
    let removed = 0;
    for (const [id, job] of this.jobs.entries()) {
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'canceled') {
        this.jobs.delete(id);
        removed++;
      }
    }
    return removed;
  }

  async probeUrl({ url, pageUrl = '', pageTitle = '', headers = {}, cookies = '' }) {
    if (!isValidHttpUrl(url)) {
      throw new Error('URL non valido (richiesto http o https).');
    }

    const bins = resolveBinaries();
    const tempCookies = writeTempCookies(cookies);

    try {
      if (bins.ytDlpPath) {
        const ytResult = await this._runYtDlpProbe(bins, url, pageUrl, headers, tempCookies.path);
        if (ytResult.ok) {
          const normalized = normalizeProbeResult(ytResult.json, url);
          for (const v of normalized.videos) {
            if (pageTitle && isGenericTitle(v.title)) {
              v.title = pageTitle.trim();
            }
          }
          return { ok: true, drmProtected: false, videos: normalized.videos };
        }

        if (ytResult.drmProtected) {
          return {
            ok: false,
            drmProtected: true,
            message: 'Questo contenuto è protetto da DRM (es. Widevine) e non può essere scaricato.',
          };
        }

        // Fallback to ffprobe for raw stream URLs if yt-dlp couldn't extract
        if (bins.ffprobePath && STREAM_URL_REGEX.test(url)) {
          const ffRes = await this._runFfprobe(bins.ffprobePath, url, pageUrl, headers, pageTitle);
          if (ffRes.ok) {
            return { ok: true, drmProtected: false, videos: ffRes.videos };
          }
        }

        return {
          ok: false,
          drmProtected: false,
          message: ytResult.error || 'Impossibile trovare video scaricabili a questo URL.',
        };
      }

      // yt-dlp not installed yet — try ffprobe fallback for direct streams
      if (bins.ffprobePath && STREAM_URL_REGEX.test(url)) {
        const ffRes = await this._runFfprobe(bins.ffprobePath, url, pageUrl, headers, pageTitle);
        if (ffRes.ok) {
          return { ok: true, drmProtected: false, videos: ffRes.videos };
        }
      }

      return {
        ok: false,
        drmProtected: false,
        message: 'yt-dlp non è ancora installato. Clicca "Installa yt-dlp" nell\'estensione.',
      };
    } finally {
      tempCookies.cleanup();
    }
  }

  _runYtDlpProbe(bins, url, pageUrl, headers, cookiePath) {
    return new Promise((resolve) => {
      const args = [
        '--dump-single-json',
        '--no-playlist',
        '--no-warnings',
        '--js-runtimes',
        `node:${bins.nodePath}`,
      ];
      if (bins.ffmpegDir) {
        args.push('--ffmpeg-location', bins.ffmpegDir);
      }
      if (cookiePath) {
        args.push('--cookies', cookiePath);
      }
      args.push(...buildHeaderArgsForYtDlp(headers, pageUrl));
      args.push('--', url);

      const child = spawn(bins.ytDlpPath, args, {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          killProcessTree(child.pid);
          resolve({ ok: false, drmProtected: false, error: 'Timeout analisi video (45s).' });
        }
      }, 45000);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, drmProtected: false, error: err.message });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        if (DRM_REGEX.test(stderr)) {
          resolve({ ok: false, drmProtected: true, error: stderr.trim() });
          return;
        }

        if (code === 0 && stdout.trim()) {
          try {
            // yt-dlp may output multiple JSON lines on rare edge cases; parse first complete JSON object
            const trimmed = stdout.trim();
            const parsed = JSON.parse(trimmed);
            resolve({ ok: true, json: parsed });
            return;
          } catch (parseErr) {
            resolve({ ok: false, drmProtected: false, error: `Errore parsing metadati: ${parseErr.message}` });
            return;
          }
        }

        const errLine = stderr
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-2)
          .join(' | ');
        resolve({
          ok: false,
          drmProtected: false,
          error: errLine || `yt-dlp terminato con codice ${code}`,
        });
      });
    });
  }

  _runFfprobe(ffprobePath, url, pageUrl, headers, pageTitle) {
    return new Promise((resolve) => {
      const args = [
        '-v',
        'quiet',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
      ];
      const headerStr = buildFfmpegHeadersString(headers, pageUrl);
      if (headerStr) {
        args.push('-headers', headerStr);
      }
      args.push('-i', url);

      const child = spawn(ffprobePath, args, {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          killProcessTree(child.pid);
          resolve({ ok: false });
        }
      }, 25000);

      child.stdout.on('data', (c) => {
        stdout += c.toString('utf8');
      });

      child.on('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0 && stdout.trim()) {
          try {
            const json = JSON.parse(stdout);
            const normalized = normalizeFfprobeResult(json, url, pageTitle);
            resolve({ ok: true, videos: normalized.videos });
            return;
          } catch {
            // Fall through
          }
        }
        resolve({ ok: false });
      });
    });
  }

  startDownload({
    url,
    pageUrl = '',
    pageTitle = '',
    title = '',
    thumbnail = null,
    formatOption = {},
    headers = {},
    cookies = '',
    downloadDir = '',
    deliverViaBrowser = false,
  }) {
    if (!isValidHttpUrl(url)) {
      throw new Error('URL di download non valido.');
    }

    const id = crypto.randomUUID();
    const fileToken = crypto.randomUUID();
    const config = loadConfig();
    const stageDir = deliverViaBrowser ? path.join(TEMP_DIR, `stage_${id}`) : null;
    const targetDir = stageDir
      ? stageDir
      : (downloadDir && downloadDir.trim() ? path.resolve(downloadDir.trim()) : config.downloadDir);
    fs.mkdirSync(targetDir, { recursive: true });

    const bins = resolveBinaries();
    const mode = formatOption.mode === 'audio' ? 'audio' : 'video';
    const audioFormat = mode === 'audio' ? (formatOption.audioFormat === 'm4a' ? 'm4a' : 'mp3') : null;
    const qualityLabel = formatOption.shortLabel || formatOption.label || (mode === 'audio' ? `Audio ${audioFormat.toUpperCase()}` : 'Migliore qualità');

    const effectiveTitle = !isGenericTitle(title)
      ? title.trim()
      : (!isGenericTitle(pageTitle) ? pageTitle.trim() : 'Video');

    const job = {
      id,
      fileToken,
      deliverViaBrowser: Boolean(deliverViaBrowser),
      stageDir,
      url,
      pageUrl,
      title: effectiveTitle,
      thumbnail: thumbnail || null,
      qualityLabel,
      mode,
      audioFormat,
      status: 'downloading',
      phase: 'downloading',
      percent: 0,
      phasePercent: 0,
      processedSec: 0,
      totalSec: formatOption.duration || 0,
      outputBytes: 0,
      phaseStartedAt: Date.now(),
      speed: '',
      eta: '',
      outputPath: null,
      fileSize: null,
      error: null,
      logs: [],
      createdAt: Date.now(),
      finishedAt: null,
    };

    const appendJobLog = (text) => {
      const now = new Date();
      const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
      job.logs.push(`[${ts}] [${id.slice(-6)}] ${text}`);
      if (job.logs.length > 30) job.logs.shift();
    };
    job._log = appendJobLog;
    appendJobLog(`Avvio Companion (${mode === 'audio' ? `Audio ${audioFormat.toUpperCase()}` : qualityLabel})`);

    this.jobs.set(id, job);

    const tempCookies = writeTempCookies(cookies);

    if (formatOption.useFfprobeFallback || !bins.ytDlpPath) {
      if (!bins.ffmpegPath) {
        tempCookies.cleanup();
        job.status = 'failed';
        job.error = 'Né yt-dlp né FFmpeg sono disponibili.';
        job.finishedAt = Date.now();
        return job;
      }
      this._runFfmpegDownload(job, bins, targetDir, formatOption, headers, pageUrl, tempCookies);
    } else {
      this._runYtDlpDownload(job, bins, targetDir, formatOption, headers, pageUrl, pageTitle, title, tempCookies);
    }

    return job;
  }

  _runYtDlpDownload(job, bins, targetDir, formatOption, headers, pageUrl, pageTitle, explicitTitle, tempCookies) {
    const mode = formatOption.mode === 'audio' ? 'audio' : 'video';
    const useCustomName = STREAM_URL_REGEX.test(job.url) && (!isGenericTitle(explicitTitle) || !isGenericTitle(pageTitle));
    const safeCustomTitle = sanitizeWindowsFilename(!isGenericTitle(explicitTitle) ? explicitTitle : pageTitle);

    let outputTemplate;
    if (mode === 'audio') {
      outputTemplate = useCustomName
        ? path.join(targetDir, `${safeCustomTitle}.%(ext)s`)
        : path.join(targetDir, '%(title).140B.%(ext)s');
    } else {
      outputTemplate = useCustomName
        ? path.join(targetDir, `${safeCustomTitle}%(height& [{}p]|)s.%(ext)s`)
        : path.join(targetDir, '%(title).140B%(height& [{}p]|)s.%(ext)s');
    }

    const args = [
      '--newline',
      '--no-playlist',
      '--no-simulate',
      '--windows-filenames',
      '--trim-filenames',
      '180',
      '--progress-template',
      'download:__PROG__|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.fragment_index)s|%(progress.fragment_count)s',
      '--print',
      'after_move:__FILEPATH__|%(filepath)s',
      '--js-runtimes',
      `node:${bins.nodePath}`,
      '-o',
      outputTemplate,
    ];

    if (bins.ffmpegDir) {
      args.push('--ffmpeg-location', bins.ffmpegDir);
    }
    if (tempCookies.path) {
      args.push('--cookies', tempCookies.path);
    }

    args.push(...buildHeaderArgsForYtDlp(headers, pageUrl));

    if (mode === 'audio') {
      const audioFmt = formatOption.audioFormat === 'm4a' ? 'm4a' : 'mp3';
      args.push(
        '-f',
        formatOption.selector || 'bestaudio/best',
        '-x',
        '--audio-format',
        audioFmt,
        '--audio-quality',
        '0'
      );
    } else {
      const selector = formatOption.selector || 'bestvideo+bestaudio[ext=m4a]/bestvideo+bestaudio/best';
      args.push('-f', selector);
      if (!formatOption.formatId) {
        // Prefer universally playable H.264 + AAC when user picked auto-best or generic resolution cap
        args.push('-S', 'vcodec:h264,acodec:m4a');
      }
      args.push(
        '--merge-output-format',
        'mp4',
        '--remux-video',
        'mp4',
        '--postprocessor-args',
        'Merger+ffmpeg_o:-c:v copy -c:a aac -b:a 192k'
      );
    }

    args.push('--', job.url);

    const child = spawn(bins.ytDlpPath, args, {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.processes.set(job.id, { child, cleanupCookies: tempCookies.cleanup });

    let stdoutBuf = '';
    let stderrLines = [];
    let reportedFilePath = null;

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      if (trimmed.startsWith('__PROG__|')) {
        const parts = trimmed.split('|');
        const pctRaw = (parts[1] || '').replace('%', '').trim();
        const pct = Number.parseFloat(pctRaw);
        if (Number.isFinite(pct)) {
          job.percent = Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
        } else {
          const fragIdx = Number.parseInt(parts[4] || '', 10);
          const fragCnt = Number.parseInt(parts[5] || '', 10);
          if (Number.isFinite(fragIdx) && Number.isFinite(fragCnt) && fragCnt > 0) {
            job.percent = Math.max(0, Math.min(99, Math.round((fragIdx / fragCnt) * 1000) / 10));
          }
        }
        const spd = (parts[2] || '').trim();
        const eta = (parts[3] || '').trim();
        if (spd && spd !== 'N/A' && spd !== 'Unknown B/s') job.speed = spd;
        if (eta && eta !== 'N/A' && eta !== 'Unknown') job.eta = eta;
        return;
      }

      if (trimmed.startsWith('__FILEPATH__|')) {
        reportedFilePath = trimmed.slice('__FILEPATH__|'.length).trim();
        return;
      }

      if (
        trimmed.startsWith('[Merger]') ||
        trimmed.startsWith('[ExtractAudio]') ||
        trimmed.startsWith('[VideoRemuxer]') ||
        trimmed.startsWith('[FixupM3u8]') ||
        trimmed.startsWith('[FixupM4a]')
      ) {
        const nextPhase =
          job.mode === 'audio' || trimmed.startsWith('[ExtractAudio]')
            ? (job.audioFormat === 'm4a' ? 'finalizing_m4a' : 'converting_mp3')
            : 'muxing_mp4';
        if (job.status !== 'merging' || job.phase !== nextPhase) {
          job.phaseStartedAt = Date.now();
          job._log?.(`Fase post-processing: ${trimmed.slice(0, 90)}`);
        }
        job.status = 'merging';
        job.phase = nextPhase;
        job.percent = Math.max(job.percent || 0, 95);
        job.speed = '';
        job.eta = '';
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const l of lines) handleLine(l);
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      for (const l of text.split(/\r?\n/)) {
        const t = l.trim();
        if (t) {
          stderrLines.push(t);
          if (stderrLines.length > 20) stderrLines.shift();
        }
      }
    });

    child.on('error', (err) => {
      this.processes.delete(job.id);
      tempCookies.cleanup();
      if (job.status !== 'canceled') {
        job.status = 'failed';
        job.error = err.message;
        job.finishedAt = Date.now();
      }
    });

    child.on('close', (code) => {
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      this.processes.delete(job.id);

      if (job.status === 'canceled') {
        tempCookies.cleanup();
        job.finishedAt = Date.now();
        return;
      }

      if (code === 0) {
        tempCookies.cleanup();
        job.status = 'completed';
        job.percent = 100;
        job.speed = '';
        job.eta = '';
        job.finishedAt = Date.now();
        if (reportedFilePath && fs.existsSync(reportedFilePath)) {
          job.outputPath = reportedFilePath;
          try {
            job.fileSize = fs.statSync(reportedFilePath).size;
            job.title = path.basename(reportedFilePath);
            job._log?.(`Completato in ${((Date.now() - job.createdAt) / 1000).toFixed(1)}s (${(job.fileSize / 1048576).toFixed(2)} MB)`);
          } catch {
            // Ignore stat error
          }
        }
        return;
      }

      // If yt-dlp failed on a raw stream and FFmpeg is available, try direct FFmpeg fallback once
      const errText = stderrLines.join(' | ');
      if (!DRM_REGEX.test(errText) && STREAM_URL_REGEX.test(job.url) && bins.ffmpegPath) {
        job.status = 'downloading';
        job.percent = 0;
        this._runFfmpegDownload(job, bins, targetDir, formatOption, headers, pageUrl, tempCookies);
        return;
      }

      tempCookies.cleanup();
      job.status = 'failed';
      job.finishedAt = Date.now();
      if (DRM_REGEX.test(errText)) {
        job.error = 'Contenuto protetto da DRM: impossibile scaricare.';
      } else {
        job.error = stderrLines.slice(-2).join(' | ') || `Download fallito (codice ${code})`;
      }
      job._log?.(`ERRORE yt-dlp: ${job.error}`);
    });
  }

  _runFfmpegDownload(job, bins, targetDir, formatOption, headers, pageUrl, tempCookies) {
    const mode = formatOption.mode === 'audio' ? 'audio' : 'video';
    const ext = mode === 'audio' ? (formatOption.audioFormat === 'm4a' ? 'm4a' : 'mp3') : 'mp4';
    const safeName = sanitizeWindowsFilename(job.title || 'Video');
    let outPath = path.join(targetDir, `${safeName}.${ext}`);
    if (fs.existsSync(outPath)) {
      outPath = path.join(targetDir, `${safeName}_${Date.now()}.${ext}`);
    }

    const args = ['-y'];
    const headerStr = buildFfmpegHeadersString(headers, pageUrl);
    if (headerStr) {
      args.push('-headers', headerStr);
    }
    args.push('-i', job.url);

    if (mode === 'audio') {
      if (ext === 'mp3') {
        args.push('-vn', '-c:a', 'libmp3lame', '-b:a', '320k');
      } else {
        args.push('-vn', '-c:a', 'aac', '-b:a', '192k');
      }
    } else {
      args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart');
    }

    args.push(outPath);

    const child = spawn(bins.ffmpegPath, args, {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    this.processes.set(job.id, { child, cleanupCookies: tempCookies.cleanup });

    let stderrTail = [];
    let stderrBuf = '';
    const parseClockSec = (h, m, s) => Number(h) * 3600 + Number(m) * 60 + Number(s);
    const parseFfmpegLine = (line) => {
      const durMatch = line.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
      if (durMatch) {
        const total = parseClockSec(durMatch[1], durMatch[2], durMatch[3]);
        if (Number.isFinite(total) && total > 0) job.totalSec = total;
      }
      const timeMatch = line.match(/time=(\d+):(\d+):([\d.]+)/);
      if (timeMatch) {
        const sec = parseClockSec(timeMatch[1], timeMatch[2], timeMatch[3]);
        if (Number.isFinite(sec) && sec >= 0) {
          job.processedSec = sec;
          if (job.mode === 'audio') {
            job.status = 'merging';
            job.phase = ext === 'm4a' ? 'finalizing_m4a' : 'converting_mp3';
          }
          if (job.totalSec > 0) {
            const pct = Math.min(99, Math.max(1, (sec / job.totalSec) * 100));
            job.percent = Math.round(pct * 10) / 10;
            job.phasePercent = job.percent;
          } else {
            job.percent = Math.min(92, Math.max(job.percent || 5, Math.round(5 + Math.log10(1 + sec) * 35)));
          }
        }
      }
      const sizeMatch = line.match(/size=\s*(\d+)\s*(KiB|kB|MiB|MB|B)/i);
      if (sizeMatch) {
        const val = Number(sizeMatch[1]) || 0;
        const unit = sizeMatch[2].toLowerCase();
        job.outputBytes = unit.startsWith('m') ? val * 1024 * 1024 : unit.startsWith('k') ? val * 1024 : val;
      }
      const speedMatch = line.match(/speed=\s*([\d.]+x)/i);
      if (speedMatch) {
        job.speed = speedMatch[1];
      }
    };

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const parts = stderrBuf.split(/[\r\n]+/);
      stderrBuf = parts.pop() || '';
      for (const l of parts) {
        const t = l.trim();
        if (!t) continue;
        parseFfmpegLine(t);
        stderrTail.push(t);
        if (stderrTail.length > 15) stderrTail.shift();
      }
    });

    child.on('error', (err) => {
      this.processes.delete(job.id);
      tempCookies.cleanup();
      if (job.status !== 'canceled') {
        job.status = 'failed';
        job.error = err.message;
        job.finishedAt = Date.now();
      }
    });

    child.on('close', (code) => {
      this.processes.delete(job.id);
      tempCookies.cleanup();

      if (job.status === 'canceled') {
        try { if (fs.existsSync(outPath)) fs.rmSync(outPath, { force: true }); } catch {}
        job.finishedAt = Date.now();
        return;
      }

      if (code === 0 && fs.existsSync(outPath)) {
        job.status = 'completed';
        job.percent = 100;
        job.outputPath = outPath;
        try {
          job.fileSize = fs.statSync(outPath).size;
          job.title = path.basename(outPath);
        } catch {}
        job.finishedAt = Date.now();
      } else {
        try { if (fs.existsSync(outPath)) fs.rmSync(outPath, { force: true }); } catch {}
        job.status = 'failed';
        job.error = stderrTail.slice(-2).join(' | ') || `FFmpeg terminato con codice ${code}`;
        job.finishedAt = Date.now();
      }
    });
  }

  cancelJob(id) {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.status = 'canceled';
    job.finishedAt = Date.now();
    const proc = this.processes.get(id);
    if (proc) {
      killProcessTree(proc.child.pid);
      proc.cleanupCookies();
      this.processes.delete(id);
    }
    return true;
  }

  cancelAll() {
    for (const id of Array.from(this.processes.keys())) {
      this.cancelJob(id);
    }
  }

  consumeJobFile(id, token) {
    const job = this.jobs.get(id);
    if (!job) {
      return { ok: false, statusCode: 404, error: 'Job non trovato.' };
    }
    if (!token || job.fileToken !== token) {
      return { ok: false, statusCode: 403, error: 'Token non valido.' };
    }
    if (!job.outputPath || !fs.existsSync(job.outputPath)) {
      return { ok: false, statusCode: 404, error: 'File non disponibile sul disco.' };
    }
    return {
      ok: true,
      filePath: job.outputPath,
      filename: path.basename(job.outputPath),
      stageDir: job.stageDir,
      cleanupAfterSend: Boolean(job.deliverViaBrowser),
    };
  }

  cleanupStagedFile(id) {
    const job = this.jobs.get(id);
    if (!job || !job.stageDir) return;
    try {
      fs.rmSync(job.stageDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failure
    }
  }

  revealJobFile(id) {
    const job = this.jobs.get(id);
    if (!job || !job.outputPath || !fs.existsSync(job.outputPath)) {
      return { ok: false, error: 'File non trovato sul disco.' };
    }
    spawn('explorer.exe', [`/select,${job.outputPath}`], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
    }).unref();
    return { ok: true };
  }

  openDownloadFolder() {
    const config = loadConfig();
    fs.mkdirSync(config.downloadDir, { recursive: true });
    spawn('explorer.exe', [config.downloadDir], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
    }).unref();
    return { ok: true, downloadDir: config.downloadDir };
  }
}

module.exports = {
  JobManager,
  sanitizeWindowsFilename,
  isValidHttpUrl,
};
