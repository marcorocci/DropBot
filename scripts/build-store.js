'use strict';

// Builds a clean, Chrome Web Store policy-compliant package in `dist/`:
//  - `dist/store-unpacked/`  (loadable in Chrome/Brave for testing)
//  - `dist/dropbot-chrome-web-store-v<version>.zip` (ready to upload to CWS Dashboard)
//
// Leaves the local dual-engine `extension/` folder completely untouched!

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const EXT_SRC = path.join(ROOT, 'extension');
const DIST_DIR = path.join(ROOT, 'dist');
const STORE_UNPACKED = path.join(DIST_DIR, 'store-unpacked');

const STORE_NAME = 'DropBot — Video & Audio Downloader';
const STORE_DESCRIPTION =
  'Save HLS, DASH & MP4 web streams offline in multiple resolutions with Video+Audio merge or MP3/M4A audio. 100% local in WASM.';

const REMOVED_STORE_PERMISSIONS = new Set(['nativeMessaging', 'cookies', 'scripting']);
const YOUTUBE_EXCLUDE_MATCHES = [
  '*://*.youtube.com/*',
  '*://youtube.com/*',
  '*://*.youtu.be/*',
  '*://youtu.be/*',
  '*://*.youtube-nocookie.com/*',
];

// Precompute standard IEEE 802.3 CRC32 table for ZIP archive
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

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function collectFilesRecursive(dir, relBase = '') {
  const out = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.name.startsWith('.DS_Store') || ent.name === 'Thumbs.db') continue;
    const full = path.join(dir, ent.name);
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name; // Always POSIX '/' for ZIP!
    if (ent.isDirectory()) {
      out.push(...collectFilesRecursive(full, rel));
    } else if (ent.isFile()) {
      out.push({ full, rel });
    }
  }
  return out;
}

// Pure Node.js RFC-compliant PKZIP writer with UTF-8 flag + forward-slash POSIX paths
function writeZipFromDirectory(sourceDir, outZipPath) {
  const files = collectFilesRecursive(sourceDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const f of files) {
    const raw = fs.readFileSync(f.full);
    const stat = fs.statSync(f.full);
    const { dosTime, dosDate } = dosDateTime(stat.mtime);
    const crc = crc32(raw);

    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const nameBuf = Buffer.from(f.rel, 'utf8');
    const flags = 0x0800; // UTF-8 filenames

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4); // version needed: 2.0
    localHdr.writeUInt16LE(flags, 6);
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(dosTime, 10);
    localHdr.writeUInt16LE(dosDate, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(payload.length, 18);
    localHdr.writeUInt32LE(raw.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28); // extra len

    localParts.push(localHdr, nameBuf, payload);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE((3 << 8) | 20, 4); // made by Unix (POSIX paths), v2.0
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(flags, 8);
    centralHdr.writeUInt16LE(method, 10);
    centralHdr.writeUInt16LE(dosTime, 12);
    centralHdr.writeUInt16LE(dosDate, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(payload.length, 20);
    centralHdr.writeUInt32LE(raw.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30); // extra
    centralHdr.writeUInt16LE(0, 32); // comment
    centralHdr.writeUInt16LE(0, 34); // disk start
    centralHdr.writeUInt16LE(0, 36); // internal attrs
    centralHdr.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file permissions
    centralHdr.writeUInt32LE(offset, 42);

    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const zipBuf = Buffer.concat([...localParts, centralBuf, eocd]);
  fs.writeFileSync(outZipPath, zipBuf);
  return { fileCount: files.length, zipBytes: zipBuf.length };
}

function readZipCentralEntries(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  assert.ok(eocdPos >= 0, 'ZIP non valido: firma EOCD mancante');
  const count = buf.readUInt16LE(eocdPos + 10);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  const names = [];
  let pos = cdOffset;
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50, `Header central directory corrotto all'indice ${i}`);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    names.push(name);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function checkJsSyntax(dir) {
  const files = collectFilesRecursive(dir).filter((f) => /\.(js|mjs)$/i.test(f.rel));
  const esmJs = new Set(['background.js', 'offscreen/offscreen.js', 'offscreen/worker.js']);

  for (const f of files) {
    if (f.rel.endsWith('.mjs') || esmJs.has(f.rel)) {
      const code = fs.readFileSync(f.full, 'utf8');
      execFileSync(process.execPath, ['--check', '--input-type=module'], {
        input: code,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      execFileSync(process.execPath, ['--check', f.full], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
  }
  return files.length;
}

async function main() {
  console.log('=== Build Chrome Web Store (DropBot Standalone WASM) ===');

  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.rmSync(STORE_UNPACKED, { recursive: true, force: true });
  fs.cpSync(EXT_SRC, STORE_UNPACKED, { recursive: true });

  // 1. Write Store-mode buildConfig.mjs (standalone WASM + restricted hosts excluded)
  const storeBuildConfig = [
    '// Auto-generated by scripts/build-store.js for Chrome Web Store release.',
    'export const STORE_BUILD = true;',
    'export const RESTRICTED_HOST_REGEX = /(^|\\.)(youtube\\.com|youtu\\.be|youtube-nocookie\\.com|googlevideo\\.com)$/i;',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(STORE_UNPACKED, 'lib', 'buildConfig.mjs'), storeBuildConfig, 'utf8');

  // 2. Sanitize manifest.json for Chrome Web Store compliance
  const manifestPath = path.join(STORE_UNPACKED, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  delete manifest.key;
  manifest.default_locale = 'en';
  manifest.name = '__MSG_extName__';
  manifest.description = '__MSG_extDescription__';
  if (manifest.action) {
    manifest.action.default_title = '__MSG_extName__';
  }
  manifest.permissions = (manifest.permissions || []).filter((p) => !REMOVED_STORE_PERMISSIONS.has(p));
  manifest.host_permissions = ['<all_urls>'];
  if (Array.isArray(manifest.content_scripts)) {
    manifest.content_scripts = manifest.content_scripts.map((cs) => ({
      ...cs,
      exclude_matches: YOUTUBE_EXCLUDE_MATCHES,
    }));
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  // 3. Automated Store Compliance Verification (manifest + _locales)
  const verifiedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(verifiedManifest.key, undefined, 'manifest.json Store non deve contenere "key"!');
  assert.equal(verifiedManifest.default_locale, 'en', 'default_locale deve essere "en"');
  assert.equal(verifiedManifest.name, '__MSG_extName__');
  assert.equal(verifiedManifest.description, '__MSG_extDescription__');
  for (const loc of ['en', 'it']) {
    const locPath = path.join(STORE_UNPACKED, '_locales', loc, 'messages.json');
    assert.ok(fs.existsSync(locPath), `Manca _locales/${loc}/messages.json`);
    const msgs = JSON.parse(fs.readFileSync(locPath, 'utf8'));
    const locName = msgs.extName?.message || '';
    const locDesc = msgs.extDescription?.message || '';
    assert.ok(locName.length > 0 && locName.length <= 45, `Nome Store (${loc}) troppo lungo (${locName.length} > 45)`);
    assert.ok(locDesc.length > 0 && locDesc.length <= 132, `Descrizione Store (${loc}) troppo lunga (${locDesc.length} > 132)`);
    assert.equal(/youtube/i.test(`${locName} ${locDesc}`), false, `Nome/descrizione Store (${loc}) non devono citare YouTube!`);
  }
  for (const forbidden of ['nativeMessaging', 'cookies', 'scripting']) {
    assert.equal(verifiedManifest.permissions.includes(forbidden), false, `Permesso non necessario nella build Store: ${forbidden}`);
  }
  assert.deepEqual(verifiedManifest.host_permissions, ['<all_urls>']);
  assert.ok(
    verifiedManifest.content_scripts.every(
      (cs) => Array.isArray(cs.exclude_matches) && cs.exclude_matches.includes('*://*.youtube.com/*')
    ),
    'content_scripts devono escludere i domini YouTube nella build Store'
  );

  // Verify buildConfig runtime exports
  const cfgMod = await import(pathToFileURL(path.join(STORE_UNPACKED, 'lib', 'buildConfig.mjs')).href);
  assert.equal(cfgMod.STORE_BUILD, true);
  assert.equal(cfgMod.RESTRICTED_HOST_REGEX.test('www.youtube.com'), true);
  assert.equal(cfgMod.RESTRICTED_HOST_REGEX.test('youtu.be'), true);
  assert.equal(cfgMod.RESTRICTED_HOST_REGEX.test('vimeo.com'), false);

  // Verify syntax of every JS/MJS file in Store package
  const checkedJs = checkJsSyntax(STORE_UNPACKED);

  // 4. Create RFC-compliant POSIX ZIP ready for Chrome Web Store upload
  const version = verifiedManifest.version || '1.0.0';
  const zipFilename = `dropbot-chrome-web-store-v${version}.zip`;
  const outZipPath = path.join(DIST_DIR, zipFilename);
  for (const existing of fs.readdirSync(DIST_DIR)) {
    if (existing.endsWith('.zip')) {
      fs.rmSync(path.join(DIST_DIR, existing), { force: true });
    }
  }

  const { fileCount, zipBytes } = writeZipFromDirectory(STORE_UNPACKED, outZipPath);
  const zipEntries = readZipCentralEntries(outZipPath);

  assert.equal(zipEntries.length, fileCount, 'Conteggio file ZIP non coerente');
  assert.ok(zipEntries.includes('manifest.json'), 'manifest.json deve trovarsi alla radice dello ZIP');
  assert.ok(zipEntries.includes('_locales/en/messages.json'), '_locales/en/messages.json mancante nello ZIP');
  assert.ok(zipEntries.includes('_locales/it/messages.json'), '_locales/it/messages.json mancante nello ZIP');
  assert.ok(zipEntries.includes('wasm/libav-6.5.7.1-h264-aac-mp3.wasm.wasm'), 'Binario WASM mancante nello ZIP');
  assert.ok(zipEntries.includes('icons/icon128.png'), 'Icona 128px mancante nello ZIP');
  assert.ok(zipEntries.every((e) => !e.includes('\\')), 'Trovati backslash Windows nei path ZIP!');

  console.log(`Cartella testabile : ${STORE_UNPACKED}`);
  console.log(`Pacchetto ZIP CWS  : ${outZipPath}`);
  console.log(`Versione           : v${version}`);
  console.log(`File inclusi       : ${fileCount} (${checkedJs} JS/MJS verificati)`);
  console.log(`Dimensione ZIP     : ${(zipBytes / (1024 * 1024)).toFixed(2)} MB`);
  console.log(`Permessi Store     : ${verifiedManifest.permissions.join(', ')}`);
  console.log('Controlli Store    : OK (no key, no YouTube, no nativeMessaging/cookies/scripting, POSIX ZIP)');
}

main().catch((err) => {
  console.error('[BUILD STORE FALLITA]', err);
  process.exit(1);
});
