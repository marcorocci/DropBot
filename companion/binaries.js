'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, execFile } = require('node:child_process');
const { BIN_DIR } = require('./config');

const YTDLP_RELEASE_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe';
const LOCAL_YTDLP_PATH = path.join(BIN_DIR, 'yt-dlp.exe');
const FALLBACK_FFMPEG_DIRS = [
  'C:\\ffmpeg-8.0-essentials_build\\bin',
  'C:\\ffmpeg\\bin',
  'C:\\Program Files\\ffmpeg\\bin',
  BIN_DIR,
];

let cachedYtDlpVersion = null;
let cachedYtDlpMtime = 0;
let cachedResolvedBins = null;
let cachedResolvedAt = 0;
const BINARIES_CACHE_TTL_MS = 15000;

function findExecutableOnPath(exeName) {
  try {
    const out = execFileSync('where.exe', [exeName], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const lines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const candidate of lines) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // Not on PATH
  }
  return null;
}

function findInDirs(filename, dirs) {
  for (const dir of dirs) {
    const full = path.join(dir, filename);
    if (fs.existsSync(full)) {
      return full;
    }
  }
  return null;
}

function getYtDlpVersionSync(ytDlpPath) {
  if (!ytDlpPath || !fs.existsSync(ytDlpPath)) {
    return null;
  }
  try {
    const stat = fs.statSync(ytDlpPath);
    if (cachedYtDlpVersion && cachedYtDlpMtime === stat.mtimeMs) {
      return cachedYtDlpVersion;
    }
    const ver = execFileSync(ytDlpPath, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15000,
    }).trim();
    cachedYtDlpVersion = ver || null;
    cachedYtDlpMtime = stat.mtimeMs;
    return cachedYtDlpVersion;
  } catch {
    return null;
  }
}

function resolveBinaries({ includeVersion = false, bypassCache = false } = {}) {
  const now = Date.now();
  if (
    !bypassCache &&
    cachedResolvedBins &&
    now - cachedResolvedAt < BINARIES_CACHE_TTL_MS &&
    (!includeVersion || cachedResolvedBins.ytDlpVersion || !cachedResolvedBins.ytDlpPath)
  ) {
    return { ...cachedResolvedBins };
  }

  let ffmpegPath = findExecutableOnPath('ffmpeg');
  if (!ffmpegPath) {
    ffmpegPath = findInDirs('ffmpeg.exe', FALLBACK_FFMPEG_DIRS);
  }

  let ffprobePath = null;
  if (ffmpegPath) {
    const sibling = path.join(path.dirname(ffmpegPath), 'ffprobe.exe');
    if (fs.existsSync(sibling)) {
      ffprobePath = sibling;
    }
  }
  if (!ffprobePath) {
    ffprobePath = findExecutableOnPath('ffprobe') || findInDirs('ffprobe.exe', FALLBACK_FFMPEG_DIRS);
  }

  let ytDlpPath = null;
  if (fs.existsSync(LOCAL_YTDLP_PATH)) {
    ytDlpPath = LOCAL_YTDLP_PATH;
  } else {
    ytDlpPath = findExecutableOnPath('yt-dlp');
  }

  const ytDlpVersion = includeVersion && ytDlpPath ? getYtDlpVersionSync(ytDlpPath) : cachedYtDlpVersion;

  const result = {
    nodePath: process.execPath,
    nodeVersion: process.version,
    ffmpegPath,
    ffmpegDir: ffmpegPath ? path.dirname(ffmpegPath) : null,
    ffprobePath,
    ytDlpPath,
    ytDlpVersion,
  };
  cachedResolvedBins = result;
  cachedResolvedAt = now;
  return { ...result };
}

function execYtDlpVersion(ytDlpPath) {
  return new Promise((resolve, reject) => {
    execFile(
      ytDlpPath,
      ['--version'],
      { windowsHide: true, timeout: 20000 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`Verifica yt-dlp fallita: ${stderr || err.message}`));
          return;
        }
        resolve(stdout.trim());
      }
    );
  });
}

async function installOrUpdateYtDlp(onProgress) {
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const tmpPath = LOCAL_YTDLP_PATH + '.tmp';

  const res = await fetch(YTDLP_RELEASE_URL, {
    redirect: 'follow',
    headers: {
      'User-Agent': 'BraveVideoDownloaderCompanion/1.0',
    },
  });

  if (!res.ok) {
    throw new Error(`Download yt-dlp fallito: HTTP ${res.status} ${res.statusText}`);
  }

  const total = Number(res.headers.get('content-length') || 0);
  const fileStream = fs.createWriteStream(tmpPath);
  const reader = res.body.getReader();

  let downloaded = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      downloaded += value.byteLength;
      if (!fileStream.write(value)) {
        await new Promise((resolve) => fileStream.once('drain', resolve));
      }
      if (typeof onProgress === 'function') {
        const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
        onProgress({ downloaded, total, percent });
      }
    }
    await new Promise((resolve, reject) => {
      fileStream.end((err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    fileStream.destroy();
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }

  const stat = fs.statSync(tmpPath);
  if (stat.size < 5 * 1024 * 1024) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw new Error(`File yt-dlp.exe scaricato troppo piccolo (${stat.size} byte), download corrotto.`);
  }

  // Atomic replace on Windows
  if (fs.existsSync(LOCAL_YTDLP_PATH)) {
    fs.rmSync(LOCAL_YTDLP_PATH, { force: true });
  }
  fs.renameSync(tmpPath, LOCAL_YTDLP_PATH);

  const version = await execYtDlpVersion(LOCAL_YTDLP_PATH);
  cachedYtDlpVersion = version;
  cachedYtDlpMtime = fs.statSync(LOCAL_YTDLP_PATH).mtimeMs;
  cachedResolvedBins = null;
  cachedResolvedAt = 0;

  return {
    path: LOCAL_YTDLP_PATH,
    version,
    size: stat.size,
  };
}

module.exports = {
  YTDLP_RELEASE_URL,
  LOCAL_YTDLP_PATH,
  resolveBinaries,
  installOrUpdateYtDlp,
  getYtDlpVersionSync,
};
