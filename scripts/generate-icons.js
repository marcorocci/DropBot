'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ICONS_DIR = path.join(__dirname, '..', 'extension', 'icons');
const SIZES = [16, 32, 48, 128];

// Precompute CRC32 table for PNG chunks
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

  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function sdPolyline(px, py, pts, radius) {
  let d = 1e9;
  for (let i = 0; i < pts.length - 1; i++) {
    const seg = sdSegment(px, py, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
    if (seg < d) d = seg;
  }
  return d - radius;
}

function buildSmileTrayPoints(halfW, topY, botY, cornerR, smileSag) {
  const pts = [];
  pts.push([-halfW, topY]);
  pts.push([-halfW, botY - cornerR]);
  const arcSteps = 10;
  for (let i = 1; i <= arcSteps; i++) {
    const a = Math.PI - (i / arcSteps) * (Math.PI / 2);
    const x = -halfW + cornerR + Math.cos(a) * cornerR;
    const baseY = botY - cornerR + Math.sin(a) * cornerR;
    const normX = x / halfW;
    pts.push([x, baseY + smileSag * (1 - normX * normX)]);
  }
  const midSteps = 14;
  for (let i = 1; i < midSteps; i++) {
    const x = lerp(-halfW + cornerR, halfW - cornerR, i / midSteps);
    const normX = x / halfW;
    pts.push([x, botY + smileSag * (1 - normX * normX)]);
  }
  for (let i = 0; i <= arcSteps; i++) {
    const a = Math.PI / 2 - (i / arcSteps) * (Math.PI / 2);
    const x = halfW - cornerR + Math.cos(a) * cornerR;
    const baseY = botY - cornerR + Math.sin(a) * cornerR;
    const normX = x / halfW;
    pts.push([x, baseY + smileSag * (1 - normX * normX)]);
  }
  pts.push([halfW, topY]);
  return pts;
}

function buildArcPoints(cx, cy, rx, ry, aStart, aEnd, steps = 16) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const a = lerp(aStart, aEnd, i / steps);
    pts.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
  }
  return pts;
}

function blendOver(dst, sr, sg, sb, sa) {
  if (sa <= 0) return dst;
  const inv = 1 - sa;
  return [
    sr * sa + dst[0] * inv,
    sg * sa + dst[1] * inv,
    sb * sa + dst[2] * inv,
    sa + dst[3] * inv,
  ];
}

// Mint-Emerald Cyber Robot with glowing LED Download Face (Variant F)
const TRAY_PTS = buildSmileTrayPoints(0.32, 0.25, 0.39, 0.11, 0.06);
const L_EYE_PTS = buildArcPoints(-0.31, -0.02, 0.095, 0.095, Math.PI * 1.15, Math.PI * 1.85);
const R_EYE_PTS = buildArcPoints(0.31, -0.02, 0.095, 0.095, Math.PI * 1.15, Math.PI * 1.85);

function sampleRobotPixel(u, v, aa, strokeBoost) {
  let col = [0, 0, 0, 0];

  // Fresh emerald-to-teal squircle background (transparent outer corners)
  const sqD = sdRoundedBox(u, v, 0.93, 0.93, 0.30);
  const sqA = 1 - smoothstep(-aa, aa, sqD);
  if (sqA > 0) {
    const gt = clamp((u * 0.4 + v * 0.6 + 1) * 0.5, 0, 1);
    let br = lerp(16, 13, gt);
    let bg = lerp(196, 128, gt);
    let bb = lerp(148, 165, gt);
    const glow = Math.exp(-((u + 0.45) ** 2 + (v + 0.5) ** 2) * 1.6) * 0.22;
    br = clamp(br + 140 * glow, 0, 255);
    bg = clamp(bg + 255 * glow, 0, 255);
    bb = clamp(bb + 220 * glow, 0, 255);
    const rim = smoothstep(-0.055, -0.022, sqD) * (1 - smoothstep(-0.022, 0.0, sqD)) * 0.24;
    col = blendOver(col, clamp(br + 255 * rim, 0, 255), clamp(bg + 255 * rim, 0, 255), clamp(bb + 255 * rim, 0, 255), sqA);
  }

  // Antenna stem connected seamlessly to robot crown + glowing mint orb
  const antStemD = sdSegment(u, v, 0, -0.32, 0, -0.68) - (0.038 + strokeBoost * 0.5);
  const antStemA = 1 - smoothstep(-aa, aa, antStemD);
  if (antStemA > 0) col = blendOver(col, 226, 245, 240, antStemA);

  const antBallD = Math.hypot(u, v + 0.72) - (0.095 + strokeBoost * 0.4);
  const antGlow = Math.exp(-Math.max(0, antBallD) * 14) * 0.40;
  if (antGlow > 0.01 && col[3] > 0) col = blendOver(col, 110, 255, 220, antGlow * col[3]);
  const antBallA = 1 - smoothstep(-aa, aa, antBallD);
  if (antBallA > 0) {
    const hi = Math.exp(-((u + 0.03) ** 2 + (v + 0.75) ** 2) * 280) * 0.65;
    col = blendOver(
      col,
      clamp(94 + 161 * hi, 0, 255),
      clamp(244 + 11 * hi, 0, 255),
      clamp(210 + 45 * hi, 0, 255),
      antBallA
    );
  }

  // Cute side robot ears
  const earL = sdRoundedBox(u + 0.72, v - 0.14, 0.085, 0.17, 0.075);
  const earR = sdRoundedBox(u - 0.72, v - 0.14, 0.085, 0.17, 0.075);
  const earA = 1 - smoothstep(-aa, aa, Math.min(earL, earR));
  if (earA > 0) col = blendOver(col, 198, 246, 232, earA);

  // Soft drop shadow under robot head
  const headShD = sdRoundedBox(u, v - 0.19, 0.68, 0.52, 0.28);
  const headShA = (1 - smoothstep(-0.04, 0.12, headShD)) * 0.28;
  if (headShA > 0 && col[3] > 0) col = blendOver(col, 5, 45, 45, headShA * col[3]);

  // Pearl-white / soft-mint robot head shell
  const headD = sdRoundedBox(u, v - 0.14, 0.66, 0.51, 0.27);
  const headA = 1 - smoothstep(-aa, aa, headD);
  if (headA > 0) {
    const ht = clamp((v + 0.37) / 1.02, 0, 1);
    col = blendOver(col, lerp(255, 214, ht), lerp(255, 240, ht), lerp(255, 238, ht), headA);
  }

  // Glossy dark-slate visor screen inside the robot head
  const visD = sdRoundedBox(u, v - 0.15, 0.53, 0.39, 0.20);
  const visA = 1 - smoothstep(-aa, aa, visD);
  if (visA > 0) {
    const vt = clamp((v + 0.24) / 0.78, 0, 1);
    const vr = lerp(18, 12, vt);
    const vg = lerp(34, 22, vt);
    const vb = lerp(52, 38, vt);
    const ref = smoothstep(-0.35, -0.25, u + v * 0.9) * (1 - smoothstep(-0.12, -0.04, u + v * 0.9)) * 0.09;
    let visCol = [vr + 200 * ref, vg + 255 * ref, vb + 255 * ref, 1];

    // Glowing LED neon-mint download face inside visor
    const arrowR = 0.046 + strokeBoost;
    const trayR = 0.045 + strokeBoost;
    const eyeR = 0.042 + strokeBoost * 0.9;
    const shaftD = sdSegment(u, v, 0, -0.11, 0, 0.18) - arrowR;
    const headL = sdSegment(u, v, -0.13, 0.06, 0, 0.20) - arrowR;
    const headR = sdSegment(u, v, 0.13, 0.06, 0, 0.20) - arrowR;
    const arrowD = Math.min(shaftD, headL, headR);
    const trayD = sdPolyline(u, v, TRAY_PTS, trayR);
    const eyeD = Math.min(sdPolyline(u, v, L_EYE_PTS, eyeR), sdPolyline(u, v, R_EYE_PTS, eyeR));

    const ledMin = Math.min(arrowD, trayD, eyeD);
    const bloom = Math.exp(-Math.max(0, ledMin) * 18) * 0.42;
    if (bloom > 0.01) visCol = blendOver(visCol, 52, 245, 196, bloom);

    const eyeA = 1 - smoothstep(-aa, aa, eyeD);
    if (eyeA > 0) visCol = blendOver(visCol, 94, 252, 222, eyeA);

    const dlA = 1 - smoothstep(-aa, aa, Math.min(arrowD, trayD));
    if (dlA > 0) visCol = blendOver(visCol, 232, 255, 248, dlA);

    col = blendOver(col, visCol[0], visCol[1], visCol[2], visA);
  }

  return col;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = size <= 48 ? 4 : 2;
  const aa = 1.6 / (size * samples);
  // Subtle optical stroke thickening at tiny 16px toolbar size for razor legibility
  const strokeBoost = size <= 16 ? 0.016 : size <= 32 ? 0.008 : 0;

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = ((px + (sx + 0.5) / samples) / size) * 2 - 1;
          const v = ((py + (sy + 0.5) / samples) / size) * 2 - 1;
          const c = sampleRobotPixel(u, v, aa, strokeBoost);
          rAcc += c[0];
          gAcc += c[1];
          bAcc += c[2];
          aAcc += c[3];
        }
      }

      const inv = 1 / (samples * samples);
      const a = aAcc * inv;
      const idx = (py * size + px) * 4;
      if (a > 0.001) {
        const unpremul = 1 / aAcc;
        rgba[idx] = Math.round(clamp(rAcc * unpremul, 0, 255));
        rgba[idx + 1] = Math.round(clamp(gAcc * unpremul, 0, 255));
        rgba[idx + 2] = Math.round(clamp(bAcc * unpremul, 0, 255));
        rgba[idx + 3] = Math.round(clamp(a * 255, 0, 255));
      }
    }
  }

  return encodePNG(size, size, rgba);
}

function main() {
  fs.mkdirSync(ICONS_DIR, { recursive: true });
  for (const size of SIZES) {
    const png = renderIcon(size);
    const outPath = path.join(ICONS_DIR, `icon${size}.png`);
    fs.writeFileSync(outPath, png);
    console.log(`Generated ${outPath} (${png.length} bytes)`);
  }
}

main();
