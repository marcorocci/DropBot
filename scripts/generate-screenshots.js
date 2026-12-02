'use strict';

// Generates localized Chrome Web Store showcase screenshots for both store languages:
//  - `screenshots/en/` (5 English screenshots)
//  - `screenshots/it/` (5 Italian screenshots)
//
// Strict Chrome Web Store specs verified on every output file:
//  - Exact dimensions : 1280 x 800 px
//  - Format           : 24-bit PNG (colorType = 2, bitDepth = 8, NO alpha, NO tRNS)
//  - Authentic UI     : Real extension/popup.css + extension/icons/icon*.png rendered at
//                       2x Retina via headless Chromium CDP and Lanczos-downsampled via FFmpeg.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync, spawn } = require('node:child_process');
const { resolveBinaries } = require('../companion/binaries');

const ROOT = path.join(__dirname, '..');
const OUT_ROOT = path.join(ROOT, 'screenshots');
const TMP_DIR = path.join(ROOT, '.test-tmp', 'screenshots-build');
const WIDTH = 1280;
const HEIGHT = 800;

// ===== Pure-Node 24-bit RGB PNG (colorType = 2, NO alpha) Encoder & Validator =====
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgb24Png(width, height, rgb) {
  assert.equal(rgb.length, width * height * 3, `Buffer RGB24 errato (${rgb.length} != ${width * height * 3})`);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8 bits per channel
  ihdr[9] = 2; // Truecolor RGB (24-bit, NO alpha!)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const srcOff = y * stride;
    const dstOff = y * (stride + 1);
    raw[dstOff] = 1; // Filter: Sub
    for (let x = 0; x < stride; x++) {
      const left = x >= 3 ? rgb[srcOff + x - 3] : 0;
      raw[dstOff + 1 + x] = (rgb[srcOff + x] - left) & 0xff;
    }
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function inspectPng(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(buf.subarray(0, 8).equals(sig), `Firma PNG non valida: ${filePath}`);

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  const chunks = [];
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    chunks.push(type);
    if (type === 'IHDR') {
      width = buf.readUInt32BE(pos + 8);
      height = buf.readUInt32BE(pos + 12);
      bitDepth = buf[pos + 16];
      colorType = buf[pos + 17];
    }
    pos += 12 + len;
    if (type === 'IEND') break;
  }
  return { width, height, bitDepth, colorType, chunks, bytes: buf.length };
}

// ===== Browser Binary Discovery & Headless CDP Session =====
function findBrowserBinary() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  throw new Error('Nessun browser Chromium (Chrome/Brave/Edge) trovato per il rendering screenshot.');
}

async function launchHeadlessCdp(browserBin, profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--disable-extensions',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ];

  const child = spawn(browserBin, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const devToolsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`Timeout avvio headless browser. stderr=${stderr.slice(-500)}`));
    }, 15000);

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      const m = stderr.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ wsUrl: m[1], port: Number(m[2]) });
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Browser terminato prematuramente (code=${code}). stderr=${stderr.slice(-500)}`));
    });
  });

  let pageWsUrl = '';
  for (let i = 0; i < 20; i++) {
    const res = await fetch(`http://127.0.0.1:${devToolsUrl.port}/json/list`);
    const targets = await res.json();
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (pageTarget) {
      pageWsUrl = pageTarget.webSocketDebuggerUrl;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!pageWsUrl) {
    try { child.kill(); } catch {}
    throw new Error('Impossibile trovare target pagina CDP.');
  }

  const ws = new WebSocket(pageWsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', (e) => reject(new Error(e?.message || 'Errore WebSocket CDP')), { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 2,
    mobile: false,
  });

  return {
    send,
    async captureHtmlToPng2x(html) {
      const { frameTree } = await send('Page.getFrameTree');
      await send('Page.setDocumentContent', { frameId: frameTree.frame.id, html });
      await send('Runtime.evaluate', {
        expression: `Promise.all([
          document.fonts ? document.fonts.ready : Promise.resolve(),
          ...Array.from(document.images).map((img) => img.complete ? Promise.resolve() : new Promise((r) => { img.onload = r; img.onerror = r; }))
        ]).then(() => true)`,
        awaitPromise: true,
      });
      await new Promise((r) => setTimeout(r, 120));
      const { data } = await send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT, scale: 1 },
      });
      return Buffer.from(data, 'base64');
    },
    async close() {
      try { ws.close(); } catch {}
      try { child.kill(); } catch {}
    },
  };
}

// ===== Shared Assets & Styles =====
const POPUP_CSS = fs.readFileSync(path.join(ROOT, 'extension', 'popup.css'), 'utf8');
const ICON_32_DATA = `data:image/png;base64,${fs.readFileSync(path.join(ROOT, 'extension', 'icons', 'icon32.png')).toString('base64')}`;
const ICON_128_DATA = `data:image/png;base64,${fs.readFileSync(path.join(ROOT, 'extension', 'icons', 'icon128.png')).toString('base64')}`;

const SHOWCASE_CSS = `
  html, body {
    width: 1280px !important;
    height: 800px !important;
    min-height: 800px !important;
    max-height: 800px !important;
    margin: 0 !important;
    padding: 0 !important;
    overflow: hidden !important;
    display: block !important;
    background: #090d16 !important;
    color: #f3f4f6;
    font-family: 'Segoe UI', system-ui, -apple-system, Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }

  .canvas {
    position: relative;
    width: 1280px;
    height: 800px;
    background:
      radial-gradient(circle at 14% 18%, rgba(16, 185, 129, 0.22), transparent 44%),
      radial-gradient(circle at 86% 84%, rgba(251, 84, 43, 0.16), transparent 44%),
      radial-gradient(circle at 75% 15%, rgba(139, 92, 246, 0.16), transparent 40%),
      linear-gradient(135deg, #0b101b 0%, #101726 52%, #0c1220 100%);
    overflow: hidden;
  }

  .grid-overlay {
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(rgba(255,255,255,0.028) 1px, transparent 1px),
      linear-gradient(90deg, rgba(255,255,255,0.028) 1px, transparent 1px);
    background-size: 40px 40px;
    pointer-events: none;
  }

  .split-layout {
    position: relative;
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 100%;
    padding: 46px 54px;
    gap: 40px;
  }

  .hero-col {
    width: 470px;
    flex-shrink: 0;
  }

  .brand-lockup {
    display: inline-flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 20px;
  }

  .brand-lockup img {
    width: 46px;
    height: 46px;
    border-radius: 12px;
    box-shadow: 0 10px 26px rgba(16, 185, 129, 0.3);
  }

  .brand-lockup-name {
    font-size: 22px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: #ffffff;
  }

  .brand-lockup-sub {
    display: block;
    font-size: 12px;
    font-weight: 600;
    color: #34d399;
    letter-spacing: 0.02em;
  }

  .eyebrow-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 13px;
    border-radius: 999px;
    background: rgba(16, 185, 129, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.35);
    color: #6ee7b7;
    font-size: 11.5px;
    font-weight: 700;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    margin-bottom: 18px;
  }

  .eyebrow-pill.purple {
    background: rgba(139, 92, 246, 0.16);
    border-color: rgba(167, 139, 250, 0.38);
    color: #ddd6fe;
  }

  .eyebrow-pill.coral {
    background: rgba(251, 84, 43, 0.16);
    border-color: rgba(251, 146, 60, 0.38);
    color: #fdba74;
  }

  .hero-title {
    font-size: 40px;
    line-height: 1.13;
    font-weight: 800;
    letter-spacing: -0.03em;
    color: #ffffff;
    margin-bottom: 18px;
  }

  .hero-title .hl {
    background: linear-gradient(95deg, #34d399 0%, #6ee7b7 55%, #a7f3d0 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }

  .hero-title .hl-purple {
    background: linear-gradient(95deg, #a78bfa 0%, #34d399 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }

  .hero-title .hl-coral {
    background: linear-gradient(95deg, #ff7a59 0%, #fbbf24 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }

  .hero-lead {
    font-size: 16px;
    line-height: 1.55;
    color: #94a3b8;
    margin-bottom: 24px;
  }

  .feature-list {
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 13px;
  }

  .feature-list li {
    display: flex;
    align-items: flex-start;
    gap: 11px;
    font-size: 14.5px;
    line-height: 1.4;
    color: #e2e8f0;
    font-weight: 500;
  }

  .check-dot {
    width: 22px;
    height: 22px;
    border-radius: 7px;
    background: rgba(16, 185, 129, 0.18);
    border: 1px solid rgba(52, 211, 153, 0.4);
    color: #34d399;
    font-size: 13px;
    font-weight: 800;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 1px;
  }

  .stage-col {
    position: relative;
    flex: 1;
    height: 690px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .browser-frame {
    position: relative;
    background: #141824;
    border: 1px solid rgba(255, 255, 255, 0.13);
    border-radius: 16px;
    overflow: hidden;
    box-shadow:
      0 28px 70px rgba(0, 0, 0, 0.62),
      0 0 0 1px rgba(255, 255, 255, 0.04) inset;
  }

  .browser-bar {
    height: 40px;
    background: #1a2030;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    align-items: center;
    padding: 0 14px;
    gap: 10px;
  }

  .win-dots {
    display: flex;
    gap: 6px;
  }

  .win-dots span {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #334155;
  }
  .win-dots span:nth-child(1) { background: #ef4444; }
  .win-dots span:nth-child(2) { background: #f59e0b; }
  .win-dots span:nth-child(3) { background: #10b981; }

  .url-pill {
    flex: 1;
    height: 24px;
    border-radius: 999px;
    background: #0f131d;
    border: 1px solid rgba(255, 255, 255, 0.07);
    color: #94a3b8;
    font-size: 11.5px;
    display: flex;
    align-items: center;
    padding: 0 12px;
    gap: 6px;
    overflow: hidden;
    white-space: nowrap;
  }

  .toolbar-ext-icon {
    width: 26px;
    height: 26px;
    border-radius: 7px;
    background: rgba(16, 185, 129, 0.18);
    border: 1px solid rgba(52, 211, 153, 0.45);
    display: flex;
    align-items: center;
    justify-content: center;
    position: relative;
  }

  .toolbar-ext-icon img {
    width: 18px;
    height: 18px;
    border-radius: 4px;
  }

  .toolbar-ext-badge {
    position: absolute;
    bottom: -4px;
    right: -5px;
    background: #fb542b;
    color: #fff;
    font-size: 9px;
    font-weight: 800;
    padding: 0 4px;
    border-radius: 4px;
    line-height: 13px;
  }

  .popup-shell {
    width: 404px;
    display: flex;
    flex-direction: column;
    background: var(--bg);
    color: var(--text);
    border: 1px solid rgba(52, 211, 153, 0.28);
    border-radius: 14px;
    overflow: hidden;
    box-shadow:
      0 26px 68px rgba(0, 0, 0, 0.72),
      0 0 0 1px rgba(255, 255, 255, 0.06),
      0 0 38px rgba(16, 185, 129, 0.14);
  }

  .popup-shell .content {
    overflow: hidden;
  }

  .mock-dropdown {
    margin-top: 7px;
    background: #0d1018;
    border: 1px solid rgba(251, 84, 43, 0.5);
    border-radius: 8px;
    padding: 4px;
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.55);
  }

  .mock-opt {
    padding: 6px 8px;
    border-radius: 5px;
    font-size: 11.5px;
    color: #cbd5e1;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .mock-opt.selected {
    background: rgba(251, 84, 43, 0.22);
    color: #ffffff;
    font-weight: 700;
  }

  .mock-opt.audio {
    color: #6ee7b7;
  }

  .tag-mini {
    font-size: 9.5px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 4px;
    background: rgba(255,255,255,0.08);
    color: #cbd5e1;
    flex-shrink: 0;
  }

  .mock-opt.selected .tag-mini {
    background: #fb542b;
    color: #fff;
  }

  .video-stage {
    position: relative;
    background: linear-gradient(160deg, #0f172a 0%, #1e293b 42%, #0f172a 100%);
    overflow: hidden;
  }

  .player-bar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    padding: 10px 14px;
    background: linear-gradient(transparent, rgba(0, 0, 0, 0.85));
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .player-scrub {
    height: 4px;
    background: rgba(255, 255, 255, 0.22);
    border-radius: 99px;
    overflow: hidden;
  }

  .player-scrub-fill {
    height: 100%;
    background: #10b981;
  }

  .player-meta {
    display: flex;
    justify-content: space-between;
    font-size: 11px;
    color: #e2e8f0;
    font-weight: 600;
  }

  .overlay-pill-demo {
    position: absolute;
    top: 14px;
    right: 14px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 999px;
    background: rgba(20, 22, 31, 0.9);
    border: 1px solid rgba(52, 211, 153, 0.55);
    color: #ffffff;
    font-size: 12px;
    font-weight: 700;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
  }

  .overlay-menu-demo {
    position: absolute;
    top: 52px;
    right: 14px;
    width: 245px;
    padding: 7px;
    border-radius: 11px;
    background: rgba(20, 22, 31, 0.96);
    border: 1px solid rgba(255, 255, 255, 0.16);
    box-shadow: 0 14px 32px rgba(0, 0, 0, 0.62);
  }

  .overlay-menu-title {
    font-size: 10.5px;
    color: #9ca3af;
    padding: 4px 8px 6px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    margin-bottom: 4px;
    font-weight: 600;
  }

  .overlay-menu-item {
    font-size: 11.5px;
    color: #f3f4f6;
    padding: 6px 9px;
    border-radius: 6px;
    font-weight: 500;
  }

  .overlay-menu-item.active {
    background: rgba(251, 84, 43, 0.25);
    color: #ffffff;
    font-weight: 700;
  }

  .top-layout {
    position: relative;
    z-index: 2;
    height: 100%;
    padding: 30px 48px 34px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: space-between;
  }

  .top-header {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 24px;
  }

  .top-title {
    font-size: 31px;
    font-weight: 800;
    letter-spacing: -0.025em;
    color: #ffffff;
  }

  .top-sub {
    font-size: 14px;
    color: #94a3b8;
    margin-top: 4px;
  }

  .metric-chips {
    display: flex;
    gap: 10px;
    flex-shrink: 0;
  }

  .metric-chip {
    padding: 8px 14px;
    border-radius: 10px;
    background: rgba(26, 29, 41, 0.9);
    border: 1px solid rgba(255, 255, 255, 0.1);
    text-align: left;
  }

  .metric-chip strong {
    display: block;
    font-size: 14.5px;
    color: #34d399;
    font-weight: 800;
  }

  .metric-chip span {
    font-size: 11px;
    color: #94a3b8;
  }

  .floating-stat {
    position: absolute;
    padding: 10px 14px;
    border-radius: 12px;
    background: rgba(17, 21, 33, 0.94);
    border: 1px solid rgba(52, 211, 153, 0.38);
    box-shadow: 0 14px 32px rgba(0, 0, 0, 0.55);
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .floating-stat .fs-num {
    font-size: 20px;
    font-weight: 800;
    color: #34d399;
    line-height: 1;
  }

  .floating-stat .fs-lbl {
    font-size: 11px;
    color: #cbd5e1;
    line-height: 1.25;
  }
`;

function wrapHtml(lang, bodyContent) {
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8" />
<style>${POPUP_CSS}</style>
<style>${SHOWCASE_CSS}</style>
</head>
<body>
  <div class="canvas">
    <div class="grid-overlay"></div>
    ${bodyContent}
  </div>
</body>
</html>`;
}

function mountainArtworkSvg(titleTag = '4K HDR MASTER') {
  return `
    <svg viewBox="0 0 640 360" width="100%" height="100%" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#0f172a"/>
          <stop offset="48%" stop-color="#1e293b"/>
          <stop offset="78%" stop-color="#0f766e"/>
          <stop offset="100%" stop-color="#fb923c"/>
        </linearGradient>
        <radialGradient id="sun" cx="68%" cy="58%" r="28%">
          <stop offset="0%" stop-color="#fef08a" stop-opacity="0.95"/>
          <stop offset="45%" stop-color="#fb923c" stop-opacity="0.5"/>
          <stop offset="100%" stop-color="#fb923c" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="640" height="360" fill="url(#sky)"/>
      <circle cx="435" cy="205" r="120" fill="url(#sun)"/>
      <circle cx="435" cy="205" r="34" fill="#fef9c3" opacity="0.9"/>
      <polygon points="0,360 110,175 235,295 360,155 510,275 640,185 640,360" fill="#0f2933" opacity="0.88"/>
      <polygon points="0,360 65,245 190,320 315,215 470,325 640,230 640,360" fill="#09151d"/>
      <rect x="18" y="18" width="114" height="24" rx="6" fill="rgba(15,23,42,0.75)" stroke="rgba(52,211,153,0.45)"/>
      <text x="75" y="34" text-anchor="middle" fill="#6ee7b7" font-family="Segoe UI, sans-serif" font-size="11" font-weight="700">${titleTag}</text>
    </svg>
  `;
}

function shaderArtworkSvg() {
  return `
    <svg viewBox="0 0 720 405" width="100%" height="100%" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="bgS" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#090d16"/>
          <stop offset="50%" stop-color="#131c31"/>
          <stop offset="100%" stop-color="#0a1f1d"/>
        </linearGradient>
        <radialGradient id="orb1" cx="35%" cy="48%" r="35%">
          <stop offset="0%" stop-color="#34d399" stop-opacity="0.8"/>
          <stop offset="100%" stop-color="#34d399" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="orb2" cx="62%" cy="42%" r="32%">
          <stop offset="0%" stop-color="#8b5cf6" stop-opacity="0.75"/>
          <stop offset="100%" stop-color="#8b5cf6" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="720" height="405" fill="url(#bgS)"/>
      <circle cx="250" cy="195" r="165" fill="url(#orb1)"/>
      <circle cx="440" cy="170" r="155" fill="url(#orb2)"/>
      <g stroke="rgba(110,231,183,0.3)" fill="none" stroke-width="1.5">
        <ellipse cx="350" cy="200" rx="220" ry="72" transform="rotate(-14 350 200)"/>
        <ellipse cx="350" cy="200" rx="185" ry="60" transform="rotate(20 350 200)" stroke="rgba(167,139,250,0.4)"/>
        <ellipse cx="350" cy="200" rx="125" ry="44" transform="rotate(-38 350 200)" stroke="rgba(251,146,60,0.35)"/>
      </g>
      <circle cx="350" cy="200" r="46" fill="#0f172a" stroke="#34d399" stroke-width="2.5"/>
      <polygon points="341,182 371,200 341,218" fill="#34d399"/>
    </svg>
  `;
}

function podcastThumbDataUri() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="168" height="96" viewBox="0 0 168 96">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1e1b4b"/><stop offset="100%" stop-color="#064e3b"/></linearGradient></defs>
    <rect width="168" height="96" fill="url(#g)"/>
    <g fill="#34d399" opacity="0.9">
      <rect x="26" y="42" width="6" height="16" rx="3"/><rect x="38" y="30" width="6" height="40" rx="3"/>
      <rect x="50" y="20" width="6" height="60" rx="3"/><rect x="62" y="34" width="6" height="32" rx="3"/>
      <rect x="74" y="16" width="6" height="68" rx="3"/><rect x="86" y="26" width="6" height="48" rx="3"/>
      <rect x="98" y="36" width="6" height="28" rx="3"/><rect x="110" y="22" width="6" height="56" rx="3"/>
      <rect x="122" y="32" width="6" height="36" rx="3"/><rect x="134" y="40" width="6" height="20" rx="3"/>
    </g>
  </svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

function mountainThumbDataUri() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="168" height="96" viewBox="0 0 168 96">
    <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#1e293b"/><stop offset="65%" stop-color="#0f766e"/><stop offset="100%" stop-color="#fb923c"/></linearGradient></defs>
    <rect width="168" height="96" fill="url(#g)"/>
    <circle cx="118" cy="48" r="14" fill="#fef08a" opacity="0.9"/>
    <polygon points="0,96 36,44 74,78 110,38 168,72 168,96" fill="#09151d"/>
  </svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

// ===== Localized Copy Dictionaries (EN + IT) =====
const COPY = {
  en: {
    brandSub: 'Video &amp; Audio Downloader',
    popupSub: '100% Browser WASM • Multi-resolution',
    statusWasm: 'Browser WASM',
    tabPage: 'Page',
    tabDownloads: 'Downloads',
    tabSettings: 'Settings',
    analyzeBtn: '🔍 Analyze',
    dlBtn: '⬇ Download',
    openFolder: '📂 Open folder',
    clearDone: '🗑 Clear completed',
    cancelBtn: '✕ Cancel',
    showFile: '📂 Show file',
    copyBtn: '📋 Copy',
    chooseRes: '🔍 Choose resolution',
    dlMaxAudio: '⬇ Download Max + Audio',
    streamsTitle: 'Detected video streams (HLS / DASH / MP4)',
    multiResReady: 'Multi-resolution ready',
    audioOnlyMp3Badge: 'Audio Only MP3',
    audioOnlyM4aBadge: 'Audio Only M4A',

    s1File: '01-multi-resolution-picker.png',
    s1Eyebrow: '⚡ 100% Local WebAssembly • Manifest V3',
    s1Title: 'Save Web Videos in <span class="hl">Up to 4K</span> with Audio',
    s1Lead: 'Automatically detects HLS (.m3u8), MPEG-DASH (.mpd), and direct MP4 streams so you can pick the exact quality before downloading.',
    s1B1: 'Instant resolution picker (4K, 1080p, 720p, 480p)',
    s1B2: 'Guaranteed Video + Stereo AAC Audio MP4 merging',
    s1B3: 'Zero external apps, zero accounts, zero tracking',
    s1PageTitle: 'Alpine Cinematography Masterclass — Lesson 04',
    s1PageSub: 'Adaptive HLS Stream • Non-DRM Educational Archive',
    s1CardTitle: 'Alpine Cinematography Lesson 04',
    s1SelectedTag: 'Selected',
    s1OptMp3: 'Audio Only — MP3 (192 kbps)',
    s1OptM4a: 'Audio Only — M4A (Lossless AAC)',

    s2File: '02-parallel-wasm-downloads.png',
    s2Eyebrow: '🚀 Direct LibAV C-API • Multi-Worker',
    s2Title: 'Blazing-Fast <span class="hl-purple">Parallel Downloads</span>',
    s2Lead: 'Download multiple videos and audio tracks at the same time. Each job runs inside its own dedicated Web Worker with zero browser lag.',
    s2B1: 'Direct LibAV C-API MP4 remuxing (Video + Audio)',
    s2B2: 'Simultaneous video &amp; audio HLS segment fetching',
    s2B3: 'Zero-RAM disk streaming via Origin Private File System',
    s2Job1Status: 'Merging Video + Audio (WASM) • 74% • 15:32/21:00 • 184.2 MB • 39.4x',
    s2Job2Status: 'Downloading • 64% • 312.5 MB • 18.6 MB/s',
    s2Job3Status: 'Completed ✓ • 14.8 MB',
    s2Job4Status: 'Completed ✓ • 54.1 MB',
    s2Stat1Strong: 'Real-time speed',
    s2Stat1Sub: 'LibAV C-API remuxing',
    s2Stat2Strong: 'Zero RAM bloat',
    s2Stat2Sub: 'Direct disk streaming',

    s3File: '03-sidepanel-live-workflow.png',
    s3Eyebrow: '📌 Pinnable Side Panel + Quick Video Overlay',
    s3Title: 'Monitor Streams Live While You Browse',
    s3Sub: 'Pin DropBot in the browser Side Panel or hover over any HTML5 video player for one-click quality downloads.',
    s3Chip1Strong: 'Auto-Sync',
    s3Chip1Sub: 'Follows active tab',
    s3Chip2Strong: '1-Click Menu',
    s3Chip2Sub: 'Hover video overlay',
    s3MenuTitle: 'Quick download (with audio)',
    s3OptBest: '★ Best quality (MP4 + Audio)',
    s3OptMp3: '🎵 Audio Only (MP3)',
    s3CourseTitle: 'WebGL Shaders &amp; Creative Coding — Module 3',
    s3CourseSub: 'Interactive Course Library • MPEG-DASH Adaptive Video',
    s3Toast: '⬇ Download started ✓',

    s4File: '04-audio-extraction-mp3-m4a.png',
    s4Eyebrow: '🎵 Audio-Only Extraction • MP3 &amp; M4A',
    s4Title: 'Extract Clean <span class="hl-coral">MP3 or Lossless M4A</span>',
    s4Lead: 'Turn lectures, talks, and streams into crisp offline audio files in seconds — processed completely inside your browser.',
    s4B1: 'Fast in-browser libmp3lame 192 kbps MP3 encoding',
    s4B2: 'Lossless M4A (AAC stream copy) in milliseconds',
    s4B3: 'Prefers universal Stereo AAC over incompatible tracks',
    s4SectionTitle: 'Active &amp; Recent Audio Exports',
    s4Job1Status: 'Converting MP3 Audio (WASM) • 84% • 35:10/41:45 • 48.2 MB • 24.8x',
    s4Job2Status: 'Completed ✓ • 19.4 MB',
    s4StatStrong: 'Crisp MP3 &amp; M4A',
    s4StatSub: 'In-browser LibAV engine',

    s5File: '05-privacy-diagnostics.png',
    s5Eyebrow: '🔒 100% Private • Open &amp; Transparent',
    s5Title: 'Zero Tracking &amp; <span class="hl">Built-In Diagnostics</span>',
    s5Lead: 'Everything stays on your device with zero telemetry, zero ads, automatic browser language support, and clear technical logs.',
    s5B1: '100% local processing — never phones home',
    s5B2: 'Auto browser language (English &amp; Italian)',
    s5B3: 'Copyable codec, speed &amp; phase Diagnostic Logs',
    s5LangLabel: 'Language',
    s5LangVal: 'Automatic (Browser — English)',
    s5LangDesc: 'Follows your browser language automatically and falls back to English.',
    s5OverlayTitle: 'Quick button over videos',
    s5OverlayDesc: 'Show the "⬇ Download" button when hovering over HTML5 video players on web pages.',
    s5DiagTitle: 'Engine Diagnostics',
    s5DiagWasmLabel: 'Built-in WASM Engine',
    s5DiagWasmVal: 'Ready (LibAV C-API + OPFS)',
    s5DiagPrivLabel: 'Privacy Mode',
    s5DiagPrivVal: '100% Local • Zero Telemetry',
    s5LogsTitle: 'Diagnostic Logs (recent downloads)',
    s5LogsContent: `[18:42:04] [a91f02] Start WASM (HLS | 1080p MP4) -&gt; Alpine_Lesson_04.mp4
[18:42:04] [a91f02] Parallel HLS download: Video (120 seg) + Audio (120 seg)
[18:42:09] [a91f02] Download complete (184.2 MB) -&gt; LibAV C-API MP4 mux
[18:42:10] [a91f02] Fast LibAV C-API MP4 mux done in 0.44s (41.2x)
[18:42:10] [a91f02] Saved to browser Downloads ✓ (total: 6.1s)`,
  },

  it: {
    brandSub: 'Scarica Video e Audio',
    popupSub: '100% Browser WASM • Multi-risoluzione',
    statusWasm: 'Browser WASM',
    tabPage: 'Pagina',
    tabDownloads: 'Download',
    tabSettings: 'Impostazioni',
    analyzeBtn: '🔍 Analizza',
    dlBtn: '⬇ Scarica',
    openFolder: '📂 Apri cartella',
    clearDone: '🗑 Pulisci completati',
    cancelBtn: '✕ Annulla',
    showFile: '📂 Mostra file',
    copyBtn: '📋 Copia',
    chooseRes: '🔍 Scegli risoluzione',
    dlMaxAudio: '⬇ Scarica Max + Audio',
    streamsTitle: 'Flussi video rilevati (HLS / DASH / MP4)',
    multiResReady: 'Multi-risoluzione pronta',
    audioOnlyMp3Badge: 'Solo Audio MP3',
    audioOnlyM4aBadge: 'Solo Audio M4A',

    s1File: '01-scelta-risoluzione.png',
    s1Eyebrow: '⚡ 100% WebAssembly Locale • Manifest V3',
    s1Title: 'Salva Video Web fino in <span class="hl">4K</span> con Audio',
    s1Lead: 'Rileva automaticamente flussi HLS (.m3u8), MPEG-DASH (.mpd) e MP4 diretti per scegliere esattamente la qualità prima di scaricare.',
    s1B1: 'Scelta rapida della risoluzione (4K, 1080p, 720p, 480p)',
    s1B2: 'Unione garantita Video + Audio Stereo AAC in MP4',
    s1B3: 'Zero programmi esterni, zero account, zero tracciamento',
    s1PageTitle: 'Masterclass Riprese Alpine — Lezione 04',
    s1PageSub: 'Stream HLS adattivo • Archivio didattico non-DRM',
    s1CardTitle: 'Masterclass Riprese Alpine Lezione 04',
    s1SelectedTag: 'Scelto',
    s1OptMp3: 'Solo Audio — MP3 (192 kbps)',
    s1OptM4a: 'Solo Audio — M4A (AAC lossless)',

    s2File: '02-download-paralleli-wasm.png',
    s2Eyebrow: '🚀 LibAV C-API Diretto • Multi-Worker',
    s2Title: 'Download <span class="hl-purple">Paralleli Ultra-Rapidi</span>',
    s2Lead: 'Scarica più video e tracce audio nello stesso momento. Ogni download gira in un Web Worker dedicato senza rallentare il browser.',
    s2B1: 'Remuxing MP4 Video + Audio diretto via LibAV C-API',
    s2B2: 'Scaricamento parallelo dei segmenti HLS Video e Audio',
    s2B3: 'Streaming su disco via OPFS senza saturare la RAM',
    s2Job1Status: 'Unione Video + Audio (WASM) • 74% • 15:32/21:00 • 184.2 MB • 39.4x',
    s2Job2Status: 'Scaricamento • 64% • 312.5 MB • 18.6 MB/s',
    s2Job3Status: 'Completato ✓ • 14.8 MB',
    s2Job4Status: 'Completato ✓ • 54.1 MB',
    s2Stat1Strong: 'Velocità reale',
    s2Stat1Sub: 'Remux LibAV C-API',
    s2Stat2Strong: 'Zero spreco RAM',
    s2Stat2Sub: 'Scrittura diretta OPFS',

    s3File: '03-pannello-laterale-live.png',
    s3Eyebrow: '📌 Pannello Laterale Fisso + Pulsante Rapido',
    s3Title: 'Monitora i Flussi Live Mentre Navighi',
    s3Sub: 'Fissa DropBot nel pannello laterale del browser oppure passa il mouse sopra i player HTML5 per scaricare con un clic.',
    s3Chip1Strong: 'Auto-Sync',
    s3Chip1Sub: 'Segue la scheda attiva',
    s3Chip2Strong: 'Menu 1-Clic',
    s3Chip2Sub: 'Overlay sopra i video',
    s3MenuTitle: 'Scaricamento rapido (con audio)',
    s3OptBest: '★ Migliore qualità (MP4 + Audio)',
    s3OptMp3: '🎵 Solo Audio (MP3)',
    s3CourseTitle: 'WebGL Shaders &amp; Creative Coding — Modulo 3',
    s3CourseSub: 'Corso Interattivo • Video Adattivo MPEG-DASH',
    s3Toast: '⬇ Download avviato ✓',

    s4File: '04-estrazione-audio-mp3-m4a.png',
    s4Eyebrow: '🎵 Estrazione Solo Audio • MP3 e M4A',
    s4Title: 'Estrai <span class="hl-coral">MP3 o M4A Lossless</span> in un Clic',
    s4Lead: 'Trasforma lezioni, podcast e conferenze in file audio offline puliti in pochi secondi — tutto elaborato localmente nel browser.',
    s4B1: 'Conversione MP3 192 kbps rapida via libmp3lame WASM',
    s4B2: 'Copia lossless M4A (AAC originale) in millisecondi',
    s4B3: 'Priorità automatica allo Stereo AAC universale',
    s4SectionTitle: 'Esportazioni Audio Attive e Recenti',
    s4Job1Status: 'Conversione Audio MP3 (WASM) • 84% • 35:10/41:45 • 48.2 MB • 24.8x',
    s4Job2Status: 'Completato ✓ • 19.4 MB',
    s4StatStrong: 'MP3 e M4A nitidi',
    s4StatSub: 'Motore LibAV nel browser',

    s5File: '05-privacy-diagnostica.png',
    s5Eyebrow: '🔒 100% Privato • Trasparente e Locale',
    s5Title: 'Zero Tracciamento e <span class="hl">Log Integrati</span>',
    s5Lead: 'Tutto resta sul tuo dispositivo: zero telemetria, zero pubblicità, lingua automatica del browser e diagnostica tecnica trasparente.',
    s5B1: 'Elaborazione 100% locale — nessun server esterno',
    s5B2: 'Lingua automatica del browser (Italiano e Inglese)',
    s5B3: 'Log diagnostici copiabili con codec, fasi e velocità',
    s5LangLabel: 'Lingua interfaccia',
    s5LangVal: 'Automatica (Browser — Italiano)',
    s5LangDesc: 'Usa automaticamente la lingua del browser con fallback in inglese.',
    s5OverlayTitle: 'Pulsante rapido sopra i video',
    s5OverlayDesc: 'Mostra il pulsante "⬇ Scarica" passando il mouse sopra i player HTML5 nelle pagine web.',
    s5DiagTitle: 'Diagnostica Motore',
    s5DiagWasmLabel: 'Motore WASM interno',
    s5DiagWasmVal: 'Pronto (LibAV C-API + OPFS)',
    s5DiagPrivLabel: 'Modalità Privacy',
    s5DiagPrivVal: '100% Locale • Zero Telemetria',
    s5LogsTitle: 'Log Diagnostici (ultimi download)',
    s5LogsContent: `[18:42:04] [a91f02] Avvio WASM (HLS | 1080p MP4) -&gt; Riprese_Lezione_04.mp4
[18:42:04] [a91f02] Download parallelo HLS: Video (120 seg) + Audio (120 seg)
[18:42:09] [a91f02] Download completato (184.2 MB) -&gt; Mux MP4 LibAV C-API
[18:42:10] [a91f02] Muxing MP4 rapido completato in 0.44s (41.2x)
[18:42:10] [a91f02] Salvato nei Download ✓ (totale: 6.1s)`,
  },
};

function buildSlidesForLang(lang) {
  const c = COPY[lang];

  const popupHeader = (hidePin = false) => `
    <header class="header">
      <div class="brand">
        <img src="${ICON_32_DATA}" alt="DropBot" class="brand-icon" />
        <div class="brand-text">
          <h1>DropBot</h1>
          <span class="subtitle">${c.popupSub}</span>
        </div>
      </div>
      <div class="header-right">
        <div class="status-pill status-wasm">
          <span class="dot"></span>
          <span>${c.statusWasm}</span>
        </div>
        <button class="icon-btn support-icon-btn" type="button">☕</button>
        ${hidePin ? '' : '<button class="icon-btn" type="button">📌</button>'}
      </div>
    </header>
  `;

  const popupTabs = (activeTab, { pageBadge = '', dlBadge = '' } = {}) => `
    <nav class="tabs">
      <button class="tab-btn ${activeTab === 'page' ? 'active' : ''}" type="button">
        <span>${c.tabPage}</span>${pageBadge ? `<span class="tab-badge">${pageBadge}</span>` : ''}
      </button>
      <button class="tab-btn ${activeTab === 'downloads' ? 'active' : ''}" type="button">
        <span>${c.tabDownloads}</span>${dlBadge ? `<span class="tab-badge">${dlBadge}</span>` : ''}
      </button>
      <button class="tab-btn ${activeTab === 'settings' ? 'active' : ''}" type="button">
        <span>${c.tabSettings}</span>
      </button>
    </nav>
  `;

  return [
    {
      filename: c.s1File,
      html: wrapHtml(lang, `
        <div class="split-layout">
          <div class="hero-col">
            <div class="brand-lockup">
              <img src="${ICON_128_DATA}" alt="DropBot" />
              <div>
                <span class="brand-lockup-name">DropBot</span>
                <span class="brand-lockup-sub">${c.brandSub}</span>
              </div>
            </div>
            <div class="eyebrow-pill">${c.s1Eyebrow}</div>
            <h2 class="hero-title">${c.s1Title}</h2>
            <p class="hero-lead">${c.s1Lead}</p>
            <ul class="feature-list">
              <li><span class="check-dot">✓</span><span>${c.s1B1}</span></li>
              <li><span class="check-dot">✓</span><span>${c.s1B2}</span></li>
              <li><span class="check-dot">✓</span><span>${c.s1B3}</span></li>
            </ul>
          </div>

          <div class="stage-col">
            <div class="browser-frame" style="position:absolute;left:0;top:24px;width:540px;height:430px;">
              <div class="browser-bar">
                <div class="win-dots"><span></span><span></span><span></span></div>
                <div class="url-pill">🔒 academy.alpinefilm.studio/lessons/04-color-grading</div>
                <div class="toolbar-ext-icon">
                  <img src="${ICON_32_DATA}" alt="" />
                  <span class="toolbar-ext-badge">2</span>
                </div>
              </div>
              <div class="video-stage" style="height:310px;">
                ${mountainArtworkSvg('HLS • 4K UHD')}
                <div class="overlay-pill-demo">${c.dlBtn}</div>
                <div class="player-bar">
                  <div class="player-scrub"><div class="player-scrub-fill" style="width:42%;"></div></div>
                  <div class="player-meta"><span>▶ 08:52 / 21:00</span><span>1080p • Stereo AAC</span></div>
                </div>
              </div>
              <div style="padding:12px 16px;">
                <div style="font-size:14px;font-weight:700;color:#f1f5f9;">${c.s1PageTitle}</div>
                <div style="font-size:11.5px;color:#94a3b8;margin-top:3px;">${c.s1PageSub}</div>
              </div>
            </div>

            <div class="popup-shell" style="position:absolute;right:0;top:52px;height:598px;">
              ${popupHeader(false)}
              ${popupTabs('page', { pageBadge: '2' })}
              <main class="content">
                <section class="tab-panel active">
                  <div class="card page-card">
                    <div class="card-header">
                      <div class="page-meta">
                        <div class="page-title">${c.s1CardTitle}</div>
                        <div class="page-domain">academy.alpinefilm.studio</div>
                      </div>
                      <button class="btn btn-primary btn-sm" type="button">${c.analyzeBtn}</button>
                    </div>
                    <div class="videos-list">
                      <div class="video-item">
                        <div class="video-head">
                          <img class="video-thumb" src="${mountainThumbDataUri()}" alt="" />
                          <div class="video-info">
                            <div class="video-title">${c.s1CardTitle}</div>
                            <div class="video-meta-row">
                              <span>⏱ 21:00</span>
                              <span>${c.multiResReady}</span>
                              <span>HLS</span>
                            </div>
                          </div>
                        </div>
                        <div class="controls-row">
                          <div class="format-select" style="display:flex;justify-content:space-between;align-items:center;border-color:var(--accent);">
                            <span>1080p60 Full HD • 1920×1080 • MP4</span>
                            <span style="color:var(--muted);">▾</span>
                          </div>
                          <button class="btn btn-primary btn-sm" type="button">${c.dlBtn}</button>
                        </div>
                        <div class="mock-dropdown">
                          <div class="mock-opt"><span>2160p 4K UHD • 3840×2160 • MP4 + Audio</span><span class="tag-mini">4K</span></div>
                          <div class="mock-opt selected"><span>1080p60 Full HD • 1920×1080 • MP4 + Audio</span><span class="tag-mini">${c.s1SelectedTag}</span></div>
                          <div class="mock-opt"><span>720p HD • 1280×720 • MP4 + Audio</span><span class="tag-mini">HD</span></div>
                          <div class="mock-opt"><span>480p SD • 854×480 • MP4 + Audio</span><span class="tag-mini">SD</span></div>
                          <div class="mock-opt audio"><span>${c.s1OptMp3}</span><span class="tag-mini">MP3</span></div>
                          <div class="mock-opt audio"><span>${c.s1OptM4a}</span><span class="tag-mini">M4A</span></div>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div class="section">
                    <div class="section-header">
                      <span class="section-title">${c.streamsTitle}</span>
                      <span class="muted-count">2</span>
                    </div>
                    <div class="streams-list">
                      <div class="stream-card">
                        <div class="stream-top">
                          <span class="type-badge">HLS MASTER</span>
                          <span class="stream-size">1920×1080 • cdn.alpinefilm.studio</span>
                        </div>
                        <div class="stream-url">https://cdn.alpinefilm.studio/hls/lesson04/master.m3u8</div>
                      </div>
                    </div>
                  </div>
                </section>
              </main>
            </div>
          </div>
        </div>
      `),
    },

    {
      filename: c.s2File,
      html: wrapHtml(lang, `
        <div class="split-layout">
          <div class="hero-col">
            <div class="eyebrow-pill purple">${c.s2Eyebrow}</div>
            <h2 class="hero-title">${c.s2Title}</h2>
            <p class="hero-lead">${c.s2Lead}</p>
            <ul class="feature-list">
              <li><span class="check-dot">✓</span><span>${c.s2B1}</span></li>
              <li><span class="check-dot">✓</span><span>${c.s2B2}</span></li>
              <li><span class="check-dot">✓</span><span>${c.s2B3}</span></li>
            </ul>
          </div>

          <div class="stage-col">
            <div class="popup-shell" style="width:458px;height:584px;margin-top:-44px;">
              ${popupHeader(false)}
              ${popupTabs('downloads', { pageBadge: '3', dlBadge: '2' })}
              <main class="content">
                <section class="tab-panel active">
                  <div class="toolbar">
                    <button class="btn btn-secondary btn-sm" type="button">${c.openFolder}</button>
                    <button class="btn btn-ghost btn-sm" type="button">${c.clearDone}</button>
                  </div>

                  <div class="jobs-list" style="gap:9px;">
                    <div class="job-card" style="padding:10px 11px;">
                      <div class="job-header">
                        <div class="job-title">Alpine Cinematography Lesson 04 [1080p].mp4</div>
                        <div class="job-badges">
                          <span class="job-engine-pill wasm">WASM</span>
                          <span class="job-quality">1080p MP4</span>
                        </div>
                      </div>
                      <div class="progress-track" style="height:7px;">
                        <div class="progress-fill active-phase wasm" style="width:92%;"></div>
                      </div>
                      <div class="job-footer">
                        <span class="job-status-text" style="color:#ddd6fe;">${c.s2Job1Status}</span>
                        <div class="job-actions-inline">
                          <button class="btn btn-ghost btn-xs" type="button">📄 Log</button>
                          <button class="btn btn-ghost btn-xs" type="button">${c.cancelBtn}</button>
                        </div>
                      </div>
                    </div>

                    <div class="job-card" style="padding:10px 11px;">
                      <div class="job-header">
                        <div class="job-title">Product Design Keynote 2026 [2160p].mp4</div>
                        <div class="job-badges">
                          <span class="job-engine-pill wasm">WASM</span>
                          <span class="job-quality">2160p MP4</span>
                        </div>
                      </div>
                      <div class="progress-track" style="height:7px;">
                        <div class="progress-fill" style="width:64%;"></div>
                      </div>
                      <div class="job-footer">
                        <span class="job-status-text">${c.s2Job2Status}</span>
                        <div class="job-actions-inline">
                          <button class="btn btn-ghost btn-xs" type="button">📄 Log</button>
                          <button class="btn btn-ghost btn-xs" type="button">${c.cancelBtn}</button>
                        </div>
                      </div>
                    </div>

                    <div class="job-card" style="padding:10px 11px;">
                      <div class="job-header">
                        <div class="job-title">Synthwave Studio Session.mp3</div>
                        <div class="job-badges">
                          <span class="job-engine-pill wasm">WASM</span>
                          <span class="job-quality">${c.audioOnlyMp3Badge}</span>
                        </div>
                      </div>
                      <div class="progress-track" style="height:7px;">
                        <div class="progress-fill done" style="width:100%;"></div>
                      </div>
                      <div class="job-footer">
                        <span class="job-status-text" style="color:#6ee7b7;">${c.s2Job3Status}</span>
                        <div class="job-actions-inline">
                          <button class="btn btn-ghost btn-xs" type="button">📄 Log</button>
                          <button class="btn btn-secondary btn-xs" type="button">${c.showFile}</button>
                        </div>
                      </div>
                    </div>

                    <div class="job-card" style="padding:10px 11px;">
                      <div class="job-header">
                        <div class="job-title">Architecture Documentary Trailer [720p].mp4</div>
                        <div class="job-badges">
                          <span class="job-engine-pill wasm">WASM</span>
                          <span class="job-quality">720p MP4</span>
                        </div>
                      </div>
                      <div class="progress-track" style="height:7px;">
                        <div class="progress-fill done" style="width:100%;"></div>
                      </div>
                      <div class="job-footer">
                        <span class="job-status-text" style="color:#6ee7b7;">${c.s2Job4Status}</span>
                        <div class="job-actions-inline">
                          <button class="btn btn-ghost btn-xs" type="button">📄 Log</button>
                          <button class="btn btn-secondary btn-xs" type="button">${c.showFile}</button>
                        </div>
                      </div>
                    </div>
                  </div>
                </section>
              </main>
            </div>

            <div class="floating-stat" style="left:98px;bottom:6px;">
              <div class="fs-num">39×</div>
              <div class="fs-lbl"><strong>${c.s2Stat1Strong}</strong><br/>${c.s2Stat1Sub}</div>
            </div>

            <div class="floating-stat" style="right:98px;bottom:6px;border-color:rgba(167,139,250,0.45);">
              <div class="fs-num" style="color:#a78bfa;">OPFS</div>
              <div class="fs-lbl"><strong>${c.s2Stat2Strong}</strong><br/>${c.s2Stat2Sub}</div>
            </div>
          </div>
        </div>
      `),
    },

    {
      filename: c.s3File,
      html: wrapHtml(lang, `
        <div class="top-layout">
          <div class="top-header">
            <div>
              <div class="eyebrow-pill" style="margin-bottom:8px;">${c.s3Eyebrow}</div>
              <h2 class="top-title">${c.s3Title}</h2>
              <p class="top-sub">${c.s3Sub}</p>
            </div>
            <div class="metric-chips">
              <div class="metric-chip"><strong>${c.s3Chip1Strong}</strong><span>${c.s3Chip1Sub}</span></div>
              <div class="metric-chip"><strong>${c.s3Chip2Strong}</strong><span>${c.s3Chip2Sub}</span></div>
            </div>
          </div>

          <div class="browser-frame" style="width:1184px;height:604px;display:flex;flex-direction:column;">
            <div class="browser-bar">
              <div class="win-dots"><span></span><span></span><span></span></div>
              <div class="url-pill">🔒 learn.shaderlab.dev/courses/creative-coding/module-03</div>
              <div class="toolbar-ext-icon">
                <img src="${ICON_32_DATA}" alt="" />
                <span class="toolbar-ext-badge">1</span>
              </div>
            </div>

            <div style="flex:1;display:flex;min-height:0;">
              <div style="flex:1;padding:22px 26px;background:#0e131e;display:flex;flex-direction:column;gap:14px;">
                <div class="video-stage" style="height:410px;border-radius:12px;border:1px solid rgba(255,255,255,0.1);">
                  ${shaderArtworkSvg()}
                  <div class="overlay-pill-demo" style="background:#fb542b;border-color:#fb542b;">${c.dlBtn}</div>
                  <div class="overlay-menu-demo">
                    <div class="overlay-menu-title">${c.s3MenuTitle}</div>
                    <div class="overlay-menu-item active">${c.s3OptBest}</div>
                    <div class="overlay-menu-item">1080p Full HD (MP4 + Audio)</div>
                    <div class="overlay-menu-item">720p HD (MP4 + Audio)</div>
                    <div class="overlay-menu-item">480p SD (MP4 + Audio)</div>
                    <div class="overlay-menu-item">${c.s3OptMp3}</div>
                  </div>
                  <div class="player-bar">
                    <div class="player-scrub"><div class="player-scrub-fill" style="width:28%;"></div></div>
                    <div class="player-meta"><span>⏸ 05:14 / 18:40</span><span>DASH • 1080p60 • AAC</span></div>
                  </div>
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <div>
                    <div style="font-size:18px;font-weight:700;color:#f8fafc;">${c.s3CourseTitle}</div>
                    <div style="font-size:12.5px;color:#94a3b8;margin-top:3px;">${c.s3CourseSub}</div>
                  </div>
                  <span style="padding:6px 12px;border-radius:8px;background:rgba(16,185,129,0.14);border:1px solid rgba(52,211,153,0.35);color:#6ee7b7;font-size:12px;font-weight:700;">${c.s3Toast}</span>
                </div>
              </div>

              <div style="width:372px;background:var(--bg);border-left:1px solid rgba(255,255,255,0.12);display:flex;flex-direction:column;">
                ${popupHeader(true)}
                ${popupTabs('page', { pageBadge: '1', dlBadge: '1' })}
                <main class="content">
                  <section class="tab-panel active">
                    <div class="card page-card">
                      <div class="card-header">
                        <div class="page-meta">
                          <div class="page-title">WebGL Shaders &amp; Creative Coding</div>
                          <div class="page-domain">learn.shaderlab.dev</div>
                        </div>
                        <button class="btn btn-primary btn-sm" type="button">${c.analyzeBtn}</button>
                      </div>
                      <div class="videos-list">
                        <div class="video-item">
                          <div class="video-head">
                            <div class="video-info">
                              <div class="video-title">${c.s3CourseTitle}</div>
                              <div class="video-meta-row">
                                <span>⏱ 18:40</span>
                                <span>${c.multiResReady}</span>
                                <span>DASH</span>
                              </div>
                            </div>
                          </div>
                          <div class="controls-row">
                            <div class="format-select">1080p Full HD • 1920×1080 • MP4</div>
                            <button class="btn btn-primary btn-sm" type="button">${c.dlBtn}</button>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div class="section">
                      <div class="section-header">
                        <span class="section-title">${c.streamsTitle}</span>
                        <span class="muted-count">1</span>
                      </div>
                      <div class="streams-list">
                        <div class="stream-card">
                          <div class="stream-top">
                            <span class="type-badge dash">DASH MPD</span>
                            <span class="stream-size">1920×1080 • cdn.shaderlab.dev</span>
                          </div>
                          <div class="stream-url">https://cdn.shaderlab.dev/dash/module03/manifest.mpd</div>
                          <div class="stream-actions">
                            <button class="btn btn-secondary btn-xs" type="button">${c.chooseRes}</button>
                            <button class="btn btn-primary btn-xs" type="button">${c.dlMaxAudio}</button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </section>
                </main>
              </div>
            </div>
          </div>
        </div>
      `),
    },

    {
      filename: c.s4File,
      html: wrapHtml(lang, `
        <div class="split-layout">
          <div class="hero-col">
            <div class="eyebrow-pill coral">${c.s4Eyebrow}</div>
            <h2 class="hero-title">${c.s4Title}</h2>
            <p class="hero-lead">${c.s4Lead}</p>
            <ul class="feature-list">
              <li><span class="check-dot">✓</span><span>${c.s4B1}</span></li>
              <li><span class="check-dot">✓</span><span>${c.s4B2}</span></li>
              <li><span class="check-dot">✓</span><span>${c.s4B3}</span></li>
            </ul>
          </div>

          <div class="stage-col">
            <div class="popup-shell" style="width:454px;height:604px;">
              ${popupHeader(false)}
              ${popupTabs('page', { pageBadge: '1', dlBadge: '1' })}
              <main class="content">
                <section class="tab-panel active">
                  <div class="card page-card">
                    <div class="card-header">
                      <div class="page-meta">
                        <div class="page-title">Indie Makers Podcast #42 — Local-First Apps</div>
                        <div class="page-domain">shows.indiemakers.fm</div>
                      </div>
                      <button class="btn btn-primary btn-sm" type="button">${c.analyzeBtn}</button>
                    </div>
                    <div class="videos-list">
                      <div class="video-item">
                        <div class="video-head">
                          <img class="video-thumb" src="${podcastThumbDataUri()}" alt="" />
                          <div class="video-info">
                            <div class="video-title">Episode #42 — Building Local-First WebAssembly Tools</div>
                            <div class="video-meta-row">
                              <span>⏱ 41:45</span>
                              <span>Stereo AAC</span>
                              <span>HLS</span>
                            </div>
                          </div>
                        </div>
                        <div class="controls-row">
                          <div class="format-select" style="border-color:var(--green);color:#6ee7b7;font-weight:600;">
                            ${c.s1OptMp3}
                          </div>
                          <button class="btn btn-primary btn-sm" type="button">${c.dlBtn}</button>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div class="section">
                    <div class="section-header">
                      <span class="section-title">${c.s4SectionTitle}</span>
                      <span class="muted-count">2</span>
                    </div>
                    <div class="jobs-list" style="gap:10px;">
                      <div class="job-card" style="padding:11px;">
                        <div class="job-header">
                          <div class="job-title">Indie Makers Podcast #42 — Local-First Apps.mp3</div>
                          <div class="job-badges">
                            <span class="job-engine-pill wasm">WASM</span>
                            <span class="job-quality">${c.audioOnlyMp3Badge}</span>
                          </div>
                        </div>
                        <div class="progress-track" style="height:7px;">
                          <div class="progress-fill active-phase wasm" style="width:84%;"></div>
                        </div>
                        <div class="job-footer">
                          <span class="job-status-text" style="color:#ddd6fe;">${c.s4Job1Status}</span>
                          <div class="job-actions-inline">
                            <button class="btn btn-ghost btn-xs" type="button">${c.cancelBtn}</button>
                          </div>
                        </div>
                      </div>

                      <div class="job-card" style="padding:11px;">
                        <div class="job-header">
                          <div class="job-title">Acoustic Live Session — Studio Mix.m4a</div>
                          <div class="job-badges">
                            <span class="job-engine-pill wasm">WASM</span>
                            <span class="job-quality">${c.audioOnlyM4aBadge}</span>
                          </div>
                        </div>
                        <div class="progress-track" style="height:7px;">
                          <div class="progress-fill done" style="width:100%;"></div>
                        </div>
                        <div class="job-footer">
                          <span class="job-status-text" style="color:#6ee7b7;">${c.s4Job2Status}</span>
                          <div class="job-actions-inline">
                            <button class="btn btn-ghost btn-xs" type="button">📄 Log</button>
                            <button class="btn btn-secondary btn-xs" type="button">${c.showFile}</button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </section>
              </main>
            </div>

            <div class="floating-stat" style="right:18px;bottom:30px;border-color:rgba(251,146,60,0.45);">
              <div class="fs-num" style="color:#fb923c;">192k</div>
              <div class="fs-lbl"><strong>${c.s4StatStrong}</strong><br/>${c.s4StatSub}</div>
            </div>
          </div>
        </div>
      `),
    },

    {
      filename: c.s5File,
      html: wrapHtml(lang, `
        <div class="split-layout">
          <div class="hero-col">
            <div class="eyebrow-pill">${c.s5Eyebrow}</div>
            <h2 class="hero-title">${c.s5Title}</h2>
            <p class="hero-lead">${c.s5Lead}</p>
            <ul class="feature-list">
              <li><span class="check-dot">✓</span><span>${c.s5B1}</span></li>
              <li><span class="check-dot">✓</span><span>${c.s5B2}</span></li>
              <li><span class="check-dot">✓</span><span>${c.s5B3}</span></li>
            </ul>
          </div>

          <div class="stage-col">
            <div class="popup-shell" style="width:454px;height:622px;">
              ${popupHeader(false)}
              ${popupTabs('settings')}
              <main class="content">
                <section class="tab-panel active">
                  <div class="card settings-card">
                    <label class="field-label">${c.s5LangLabel}</label>
                    <div class="format-select" style="width:100%;display:flex;justify-content:space-between;align-items:center;">
                      <span>${c.s5LangVal}</span>
                      <span style="color:var(--muted);">▾</span>
                    </div>
                    <div class="toggle-desc" style="margin-top:6px;">${c.s5LangDesc}</div>
                  </div>

                  <div class="card settings-card">
                    <label class="toggle-row">
                      <input type="checkbox" checked />
                      <div>
                        <div class="toggle-title">${c.s5OverlayTitle}</div>
                        <div class="toggle-desc">${c.s5OverlayDesc}</div>
                      </div>
                    </label>
                  </div>

                  <div class="card settings-card">
                    <div class="section-title" style="margin-bottom:6px;">${c.s5DiagTitle}</div>
                    <div class="diag-list" style="margin-bottom:6px;">
                      <div class="diag-row"><span>${c.s5DiagWasmLabel}</span><strong style="color:#a78bfa;">${c.s5DiagWasmVal}</strong></div>
                      <div class="diag-row"><span>${c.s5DiagPrivLabel}</span><strong style="color:#34d399;">${c.s5DiagPrivVal}</strong></div>
                    </div>
                  </div>

                  <div class="card settings-card" style="margin-bottom:0;">
                    <div class="section-header" style="margin-bottom:6px;">
                      <span class="section-title">${c.s5LogsTitle}</span>
                      <div style="display:flex;gap:4px;">
                        <button class="btn btn-secondary btn-xs" type="button">${c.copyBtn}</button>
                        <button class="btn btn-ghost btn-xs" type="button">🗑</button>
                      </div>
                    </div>
                    <pre class="diag-logs-box" style="max-height:132px;overflow:hidden;">${c.s5LogsContent}</pre>
                  </div>
                </section>
              </main>
            </div>
          </div>
        </div>
      `),
    },
  ];
}

async function main() {
  console.log('=== Generazione Screenshot Chrome Web Store (EN + IT, 1280x800, 24-bit PNG senza alpha) ===');
  const bins = resolveBinaries();
  assert.ok(bins.ffmpegPath, 'FFmpeg richiesto per il downsample Lanczos RGB24');
  const browserBin = findBrowserBinary();
  console.log(`Browser : ${browserBin}`);
  console.log(`FFmpeg  : ${bins.ffmpegPath}`);

  // Remove only the 5 previously auto-generated root files (never touch user's own screenshots!)
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const LEGACY_GENERATED = [
    '01-multi-resolution-picker.png',
    '02-parallel-wasm-downloads.png',
    '03-sidepanel-live-workflow.png',
    '04-audio-extraction-mp3-m4a.png',
    '05-privacy-diagnostics.png',
  ];
  for (const name of LEGACY_GENERATED) {
    const p = path.join(OUT_ROOT, name);
    if (fs.existsSync(p)) fs.rmSync(p, { force: true });
  }

  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });

  const cdp = await launchHeadlessCdp(browserBin, path.join(TMP_DIR, 'profile'));
  let totalCount = 0;
  try {
    for (const lang of ['en', 'it']) {
      const langDir = path.join(OUT_ROOT, lang);
      fs.rmSync(langDir, { recursive: true, force: true });
      fs.mkdirSync(langDir, { recursive: true });

      console.log(`\n--- Lingua: ${lang.toUpperCase()} (${langDir}) ---`);
      const slides = buildSlidesForLang(lang);
      for (const slide of slides) {
        const raw2xPng = await cdp.captureHtmlToPng2x(slide.html);
        const raw2xPath = path.join(TMP_DIR, `${lang}_${slide.filename}.2x.png`);
        const rawRgbPath = path.join(TMP_DIR, `${lang}_${slide.filename}.rgb`);
        fs.writeFileSync(raw2xPath, raw2xPng);

        execFileSync(
          bins.ffmpegPath,
          [
            '-y',
            '-loglevel', 'error',
            '-i', raw2xPath,
            '-vf', `scale=${WIDTH}:${HEIGHT}:flags=lanczos`,
            '-frames:v', '1',
            '-f', 'rawvideo',
            '-pix_fmt', 'rgb24',
            rawRgbPath,
          ],
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
        );

        const rgbBuf = fs.readFileSync(rawRgbPath);
        const finalPng = encodeRgb24Png(WIDTH, HEIGHT, rgbBuf);
        const outPath = path.join(langDir, slide.filename);
        fs.writeFileSync(outPath, finalPng);

        const info = inspectPng(outPath);
        assert.equal(info.width, WIDTH, `${lang}/${slide.filename}: width != ${WIDTH}`);
        assert.equal(info.height, HEIGHT, `${lang}/${slide.filename}: height != ${HEIGHT}`);
        assert.equal(info.bitDepth, 8, `${lang}/${slide.filename}: bitDepth != 8`);
        assert.equal(info.colorType, 2, `${lang}/${slide.filename}: colorType deve essere 2 (24-bit RGB, no alpha)`);
        assert.equal(info.chunks.includes('tRNS'), false, `${lang}/${slide.filename}: trovato chunk tRNS!`);

        totalCount++;
        console.log(
          `  OK  ${(lang + '/' + slide.filename).padEnd(39)} ${info.width}x${info.height}  24-bit RGB (colorType=${info.colorType}, no alpha)  ${(info.bytes / 1024).toFixed(1)} KB`
        );
      }
    }
  } finally {
    await cdp.close();
    await new Promise((r) => setTimeout(r, 350));
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
  }

  console.log(`\nGenerati ${totalCount} screenshot (5 EN + 5 IT) conformi al Chrome Web Store in: ${OUT_ROOT}`);
}

main().catch((err) => {
  console.error('[ERRORE GENERAZIONE SCREENSHOT]', err);
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
