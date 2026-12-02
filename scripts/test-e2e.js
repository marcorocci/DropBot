'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { execFileSync, spawn } = require('node:child_process');
const { resolveBinaries } = require('../companion/binaries');
const { createCompanionServer } = require('../companion/server');
const {
  HOST_NAME,
  NATIVE_BAT_PATH,
  NATIVE_JSON_PATH,
  REGISTRY_KEYS,
  computeExtensionIdFromKeyBase64,
} = require('../companion/nativeSetup');

const ROOT = path.join(__dirname, '..');
const TMP_ROOT = path.join(ROOT, '.test-tmp');
const FIXTURE_DIR = path.join(TMP_ROOT, 'fixtures');
const OUT_DIR = path.join(TMP_ROOT, 'downloads');
const WASM_WORK_DIR = path.join(TMP_ROOT, 'wasm-work');

function runCmd(bin, args) {
  return execFileSync(bin, args, {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60000,
  });
}

function runNodeScriptAsync(scriptPath, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`Timeout script ${scriptPath} (${timeoutMs}ms). stderr=${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Script uscito con codice ${code}: ${stderr || stdout}`));
      } else {
        resolve(stdout);
      }
    });
  });
}

function probeMediaFile(ffprobePath, filePath) {
  const raw = runCmd(ffprobePath, [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  return JSON.parse(raw);
}

// Node FS StorageAdapter implementing the exact same contract as OpfsStorageAdapter in worker.js
class NodeFsStorageAdapter {
  constructor(baseDir) {
    this.baseDir = baseDir;
    fs.mkdirSync(baseDir, { recursive: true });
    this.fds = new Map();
  }
  _path(name) {
    return path.join(this.baseDir, name);
  }
  async openWrite(name) {
    await this.close(name);
    const fd = fs.openSync(this._path(name), 'w+');
    this.fds.set(name, fd);
  }
  writeSync(name, pos, uint8) {
    const fd = this.fds.get(name);
    if (fd === undefined) throw new Error(`FD non aperto: ${name}`);
    fs.writeSync(fd, uint8, 0, uint8.byteLength, pos);
  }
  readSync(name, pos, len) {
    const fd = this.fds.get(name);
    if (fd === undefined) return new Uint8Array(0);
    const buf = Buffer.alloc(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, pos);
    return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
  }
  async truncate(name, size = 0) {
    const fd = this.fds.get(name);
    if (fd !== undefined) fs.ftruncateSync(fd, size);
  }
  async flush(name) {
    const fd = this.fds.get(name);
    if (fd !== undefined) fs.fsyncSync(fd);
  }
  async close(name) {
    const fd = this.fds.get(name);
    if (fd !== undefined) {
      fs.closeSync(fd);
      this.fds.delete(name);
    }
  }
  async remove(name) {
    await this.close(name);
    try { fs.rmSync(this._path(name), { force: true }); } catch {}
  }
}

// Build a minimal valid PNG header + IEND to simulate real-world PNG-camouflaged HLS segments
function createFakePngPrefix() {
  return fs.readFileSync(path.join(ROOT, 'extension', 'icons', 'icon16.png'));
}

function sendNativeFraming(batPath, payloadObj) {
  return new Promise((resolve, reject) => {
    const child = spawn(batPath, [], {
      shell: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutBuf = Buffer.alloc(0);
    let stderrText = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`Timeout risposta Native Host. stderr=${stderrText}`));
    }, 10000);

    child.stdout.on('data', (chunk) => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    });
    child.stderr.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', () => {
      clearTimeout(timer);
      if (stdoutBuf.length < 4) {
        reject(new Error(`Risposta Native Host troppo corta (${stdoutBuf.length} byte). stderr=${stderrText}`));
        return;
      }
      const len = stdoutBuf.readUInt32LE(0);
      if (stdoutBuf.length < 4 + len) {
        reject(new Error(`Frame Native Host troncato: attesi ${len} byte, ricevuti ${stdoutBuf.length - 4}`));
        return;
      }
      try {
        const json = JSON.parse(stdoutBuf.subarray(4, 4 + len).toString('utf8'));
        resolve(json);
      } catch (err) {
        reject(err);
      }
    });

    const msgBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(msgBuf.length, 0);
    child.stdin.write(header);
    child.stdin.write(msgBuf);
    child.stdin.end();
  });
}

function checkStaticAssetsAndSyntax() {
  console.log('[1/13] Verifica Manifest V3, chiave deterministica, CSP WASM, icone e sintassi JS/MJS...');

  const manifestPath = path.join(ROOT, 'extension', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3, 'manifest_version deve essere 3');
  assert.ok(typeof manifest.key === 'string' && manifest.key.length > 100, 'manifest.key RSA mancante (esegui node companion/setup.js)');
  assert.ok(manifest.permissions.includes('nativeMessaging'), 'Permesso nativeMessaging mancante');
  assert.ok(manifest.permissions.includes('offscreen'), 'Permesso offscreen mancante');
  assert.ok(manifest.permissions.includes('declarativeNetRequest'), 'Permesso declarativeNetRequest mancante');
  assert.ok(manifest.permissions.includes('sidePanel'), 'Permesso sidePanel mancante');
  assert.ok(manifest.permissions.includes('unlimitedStorage'), 'Permesso unlimitedStorage mancante');
  assert.ok(
    manifest.content_security_policy?.extension_pages?.includes('wasm-unsafe-eval'),
    'CSP wasm-unsafe-eval mancante in manifest.json'
  );
  assert.equal(manifest.background?.service_worker, 'background.js');
  assert.equal(manifest.background?.type, 'module');

  // Verify WASM binary files exist
  assert.ok(fs.existsSync(path.join(ROOT, 'extension', 'wasm', 'libav-6.5.7.1-h264-aac-mp3.wasm.mjs')));
  const wasmStat = fs.statSync(path.join(ROOT, 'extension', 'wasm', 'libav-6.5.7.1-h264-aac-mp3.wasm.wasm'));
  assert.ok(wasmStat.size > 4_000_000, 'File libav WASM troppo piccolo');

  // Verify 4 PNG icons
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const size of [16, 32, 48, 128]) {
    const iconPath = path.join(ROOT, 'extension', 'icons', `icon${size}.png`);
    assert.ok(fs.existsSync(iconPath), `Manca icon${size}.png`);
    const buf = fs.readFileSync(iconPath);
    assert.ok(buf.subarray(0, 8).equals(pngSig), `icon${size}.png non ha firma PNG valida`);
  }

  const filesToCheck = [
    'companion/config.js',
    'companion/binaries.js',
    'companion/formatNormalizer.js',
    'companion/jobManager.js',
    'companion/server.js',
    'companion/setup.js',
    'companion/nativeSetup.js',
    'companion/native-host.js',
    'extension/injected-main.js',
    'extension/i18n.js',
    'extension/content.js',
    'extension/popup.js',
    'extension/lib/i18n.mjs',
    'extension/lib/smartNaming.mjs',
    'extension/lib/supportLogic.mjs',
    'extension/lib/hlsParser.mjs',
    'extension/lib/dashParser.mjs',
    'extension/lib/segmentProcessor.mjs',
    'extension/lib/wasmMuxer.mjs',
    'scripts/generate-icons.js',
    'scripts/generate-screenshots.js',
    'scripts/build-store.js',
  ];

  for (const rel of filesToCheck) {
    const abs = path.join(ROOT, rel);
    runCmd(process.execPath, ['--check', abs]);
  }

  const esmJsFiles = [
    'extension/background.js',
    'extension/offscreen/offscreen.js',
    'extension/offscreen/worker.js',
  ];
  for (const rel of esmJsFiles) {
    const abs = path.join(ROOT, rel);
    execFileSync(process.execPath, ['--check', '--input-type=module'], {
      input: fs.readFileSync(abs, 'utf8'),
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 15000,
    });
  }

  const extId = computeExtensionIdFromKeyBase64(manifest.key);
  console.log(`      OK - Manifest V3 (ID fisso: ${extId}), libav.wasm, 4 icone e ${filesToCheck.length + esmJsFiles.length} file validati.`);
  return extId;
}

async function checkNativeMessagingAutoWake(expectedExtId) {
  console.log('[2/13] Test registrazione Native Messaging + protocollo binario auto-wake...');

  assert.ok(fs.existsSync(NATIVE_BAT_PATH), `Manca ${NATIVE_BAT_PATH}`);
  assert.ok(fs.existsSync(NATIVE_JSON_PATH), `Manca ${NATIVE_JSON_PATH}`);

  const nativeJson = JSON.parse(fs.readFileSync(NATIVE_JSON_PATH, 'utf8'));
  assert.equal(nativeJson.name, HOST_NAME);
  assert.equal(nativeJson.type, 'stdio');
  assert.equal(nativeJson.path, NATIVE_BAT_PATH);
  assert.ok(
    nativeJson.allowed_origins.includes(`chrome-extension://${expectedExtId}/`),
    `allowed_origins non corrisponde all'ID fisso ${expectedExtId}`
  );

  // Verify Windows Registry registration
  const regOut = runCmd('reg.exe', ['query', REGISTRY_KEYS[0], '/ve']);
  assert.ok(regOut.includes(NATIVE_JSON_PATH), `Chiave registro Brave non punta a ${NATIVE_JSON_PATH}`);

  // Speak real Chromium Native Messaging stdio protocol to native-host.bat
  const reply = await sendNativeFraming(NATIVE_BAT_PATH, { action: 'wake' });
  assert.equal(reply.ok, true, `Native host wake fallito: ${JSON.stringify(reply)}`);
  assert.ok(reply.port > 0, 'Porta mancante nella risposta Native Host');
  assert.equal(reply.health?.ok, true, 'Health mancante dopo wake');

  // Verify HTTP server is now live
  const healthRes = await fetch(`http://127.0.0.1:${reply.port}/api/health`, {
    headers: { Origin: `chrome-extension://${expectedExtId}` },
  });
  assert.equal(healthRes.status, 200);

  // Cleanly stop server if it was started by this test
  if (reply.started) {
    await fetch(`http://127.0.0.1:${reply.port}/api/shutdown`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 250));
  }

  console.log(`      OK - Registro Brave verificato e Native Host ha risvegliato il server (porta ${reply.port}) automaticamente.`);
}

function generateFixtures(ffmpegPath) {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(WASM_WORK_DIR, { recursive: true });

  // Generate separate AAC audio-only HLS playlist
  runCmd(ffmpegPath, [
    '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=523:duration=3',
    '-vn',
    '-c:a', 'aac', '-b:a', '128k',
    '-hls_time', '1.5',
    '-hls_playlist_type', 'vod',
    '-hls_segment_filename', path.join(FIXTURE_DIR, 'audio_%03d.ts'),
    path.join(FIXTURE_DIR, 'audio.m3u8'),
  ]);

  // Generate 3 video-only HLS playlists (1080p, 720p, 360p)
  const variants = [
    { name: 'v1080', width: 1920, height: 1080 },
    { name: 'v720', width: 1280, height: 720 },
    { name: 'v360', width: 640, height: 360 },
  ];

  for (const v of variants) {
    runCmd(ffmpegPath, [
      '-y',
      '-f', 'lavfi', '-i', `testsrc=duration=3:size=${v.width}x${v.height}:rate=24`,
      '-an',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '36',
      '-hls_time', '1.5',
      '-hls_playlist_type', 'vod',
      '-hls_segment_filename', path.join(FIXTURE_DIR, `${v.name}_%03d.ts`),
      path.join(FIXTURE_DIR, `${v.name}.m3u8`),
    ]);
  }

  // Plain Master HLS Playlist
  const masterM3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Italiano",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
    'v1080.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"',
    'v720.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"',
    'v360.m3u8',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(FIXTURE_DIR, 'master.m3u8'), masterM3u8, 'utf8');

  // Create AES-128 Encrypted + Fake PNG Camouflage HLS 720p Playlist for WASM Engine Test!
  const aesKey = crypto.randomBytes(16);
  const aesIv = crypto.randomBytes(16);
  fs.writeFileSync(path.join(FIXTURE_DIR, 'enc.key'), aesKey);

  const fakePng = createFakePngPrefix();
  const v720Text = fs.readFileSync(path.join(FIXTURE_DIR, 'v720.m3u8'), 'utf8');
  const encLines = [];
  let keyInserted = false;
  for (const rawLine of v720Text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!keyInserted && line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      encLines.push(line);
      encLines.push(`#EXT-X-KEY:METHOD=AES-128,URI="enc.key",IV=0x${aesIv.toString('hex')}`);
      keyInserted = true;
      continue;
    }
    if (!line.startsWith('#') && line.endsWith('.ts')) {
      const origBytes = fs.readFileSync(path.join(FIXTURE_DIR, line));
      // Wrap segment in fake PNG header BEFORE AES-128 encryption (tests both AES decryption AND PNG strip!)
      const camouflaged = Buffer.concat([fakePng, origBytes]);
      const cipher = crypto.createCipheriv('aes-128-cbc', aesKey, aesIv);
      const encrypted = Buffer.concat([cipher.update(camouflaged), cipher.final()]);
      const encSegName = line.replace('.ts', '_enc.png');
      fs.writeFileSync(path.join(FIXTURE_DIR, encSegName), encrypted);
      encLines.push(encSegName);
      continue;
    }
    encLines.push(line);
  }
  fs.writeFileSync(path.join(FIXTURE_DIR, 'v720_enc.m3u8'), encLines.join('\n') + '\n', 'utf8');

  const masterEncM3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Italiano",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"',
    'v720_enc.m3u8',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(FIXTURE_DIR, 'master_enc.m3u8'), masterEncM3u8, 'utf8');

  // Generate MasterClass-style CMAF fMP4 fixture inside /masterclass-cmaf/
  const cmafDir = path.join(FIXTURE_DIR, 'masterclass-cmaf');
  fs.mkdirSync(cmafDir, { recursive: true });
  execFileSync(ffmpegPath, [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=1920x1080:rate=24',
    '-an',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '24',
    '-hls_time', '1',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'v1080_init.mp4',
    '-hls_playlist_type', 'vod',
    '-hls_segment_filename', 'v1080_%03d.m4s',
    'bw101_1080.m3u8',
  ], { cwd: cmafDir, windowsHide: true, stdio: 'ignore' });

  execFileSync(ffmpegPath, [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=854x480:rate=24',
    '-an',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '24',
    '-hls_time', '1',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'v480_init.mp4',
    '-hls_playlist_type', 'vod',
    '-hls_segment_filename', 'v480_%03d.m4s',
    'bw101_480.m3u8',
  ], { cwd: cmafDir, windowsHide: true, stdio: 'ignore' });

  execFileSync(ffmpegPath, [
    '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-vn',
    '-c:a', 'aac', '-b:a', '128k',
    '-hls_time', '1',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'aud_init.mp4',
    '-hls_playlist_type', 'vod',
    '-hls_segment_filename', 'aud_%03d.m4s',
    'bw101_audio.m3u8',
  ], { cwd: cmafDir, windowsHide: true, stdio: 'ignore' });

  const cmafMaster = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="bw101_audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aac"',
    'bw101_1080.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aac"',
    'bw101_480.m3u8',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(cmafDir, 'master.m3u8'), cmafMaster, 'utf8');

  // MasterClass/Brightcove-style Master: #EXT-X-STREAM-INF FIRST + higher-bitrate EC-3 Dolby vs lower-bitrate AAC + #EXT-X-MEDIA AT BOTTOM
  const cmafBottomAudio = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=854x480,CODECS="avc1.4d401f,ec-3",AUDIO="aud-ec3"',
    'bw101_480.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=854x480,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud-aac"',
    'bw101_480.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=4800000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud-aac"',
    'bw101_1080.m3u8',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-ec3",NAME="English Dolby",CHANNELS="6",DEFAULT=YES,AUTOSELECT=YES,URI="bw101_audio_ec3_fake.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-aac",NAME="English Stereo",CHANNELS="2",DEFAULT=YES,AUTOSELECT=YES,URI="bw101_audio.m3u8"',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(cmafDir, 'master_bottom_audio.m3u8'), cmafBottomAudio, 'utf8');

  // Generate multi-resolution MPEG-DASH (.mpd) fixture (720p + 360p, exact 16:9 DAR + AAC)
  const dashDir = path.join(FIXTURE_DIR, 'dash-multi');
  fs.mkdirSync(dashDir, { recursive: true });
  execFileSync(ffmpegPath, [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=1280x720:rate=24',
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=640x360:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-map', '0:v:0', '-map', '1:v:0', '-map', '2:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '24',
    '-b:v:0', '2000k', '-b:v:1', '600k',
    '-c:a', 'aac', '-b:a', '128k',
    '-seg_duration', '1',
    '-use_timeline', '1', '-use_template', '1',
    '-adaptation_sets', 'id=0,streams=v id=1,streams=a',
    '-f', 'dash',
    'manifest.mpd',
  ], { cwd: dashDir, windowsHide: true, stdio: 'ignore' });
}

function startStaticFixtureServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
      const fullPath = path.resolve(FIXTURE_DIR, urlPath);
      if (!fullPath.startsWith(path.resolve(FIXTURE_DIR)) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      const ct =
        ext === '.m3u8'
          ? 'application/vnd.apple.mpegurl'
          : ext === '.mpd'
            ? 'application/dash+xml'
            : ext === '.ts'
              ? 'video/mp2t'
              : ext === '.m4s' || ext === '.mp4'
                ? 'video/mp4'
                : ext === '.png'
                  ? 'image/png'
                  : 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': ct });
      fs.createReadStream(fullPath).pipe(res);
    });
    srv.listen(0, '127.0.0.1', () => {
      resolve({ server: srv, port: srv.address().port });
    });
  });
}

function startCompanionTestServer() {
  return new Promise((resolve) => {
    const { server, jobManager } = createCompanionServer({
      port: 0,
      downloadDir: OUT_DIR,
      exitOnShutdown: false,
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, jobManager, port: server.address().port });
    });
  });
}

async function pollJobUntilDone(baseUrl, jobId, extOrigin, timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fetch(`${baseUrl}/api/jobs`, { headers: { Origin: extOrigin } });
    const data = await res.json();
    const job = (data.jobs || []).find((j) => j.id === jobId);
    assert.ok(job, `Job ${jobId} non trovato nella coda`);
    if (job.status === 'completed') return job;
    if (job.status === 'failed' || job.status === 'canceled') {
      throw new Error(`Job terminato in stato ${job.status}: ${job.error}`);
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error('Timeout attesa completamento job.');
}

async function checkWasmInBrowserEngine(fixturePort, ffprobePath) {
  console.log('[3/13] Test motore interno WASM (HLS AES-128 + PNG-camouflage + audio separato -> MP4 & MP3)...');

  const hlsParserMod = await import(pathToFileURL(path.join(ROOT, 'extension', 'lib', 'hlsParser.mjs')).href);
  const wasmMuxerMod = await import(pathToFileURL(path.join(ROOT, 'extension', 'lib', 'wasmMuxer.mjs')).href);

  const masterEncUrl = `http://127.0.0.1:${fixturePort}/master_enc.m3u8`;
  const masterText = await (await fetch(masterEncUrl)).text();
  const parsed = hlsParserMod.parseHlsPlaylist(masterText, masterEncUrl);

  assert.equal(parsed.isMaster, true);
  assert.equal(parsed.drmProtected, false);
  const opt720 = parsed.options.find((o) => o.id === 'tier-720');
  assert.ok(opt720 && opt720.videoPlaylistUrl && opt720.audioPlaylistUrl, 'Opzione 720p con audio separato non parsata');

  const storage = new NodeFsStorageAdapter(WASM_WORK_DIR);

  // 3a) Video 720p (AES-128 + PNG header) + separate audio -> MP4 via libav.wasm
  const mp4Res = await wasmMuxerMod.downloadAndMuxHls({
    jobId: 'wasm_test_mp4',
    videoPlaylistUrl: opt720.videoPlaylistUrl,
    audioPlaylistUrl: opt720.audioPlaylistUrl,
    mode: 'video',
    storage,
  });
  const mp4Path = path.join(WASM_WORK_DIR, mp4Res.outputName);
  assert.ok(fs.existsSync(mp4Path) && mp4Res.fileSize > 10000, 'Output MP4 WASM mancante o vuoto');

  const mp4Meta = probeMediaFile(ffprobePath, mp4Path);
  const vs = mp4Meta.streams.find((s) => s.codec_type === 'video');
  const as = mp4Meta.streams.find((s) => s.codec_type === 'audio');
  assert.ok(vs, 'Stream video mancante nell\'MP4 WASM');
  assert.ok(as, 'Stream audio mancante nell\'MP4 WASM');
  assert.equal(vs.width, 1280);
  assert.equal(vs.height, 720);
  assert.equal(as.codec_name, 'aac');

  // 3b) Audio-Only MP3 extraction via libav.wasm
  const optMp3 = parsed.options.find((o) => o.id === 'audio-mp3');
  const mp3Res = await wasmMuxerMod.downloadAndMuxHls({
    jobId: 'wasm_test_mp3',
    videoPlaylistUrl: optMp3.videoPlaylistUrl,
    audioPlaylistUrl: optMp3.audioPlaylistUrl,
    mode: 'audio',
    audioFormat: 'mp3',
    storage,
  });
  const mp3Path = path.join(WASM_WORK_DIR, mp3Res.outputName);
  assert.ok(fs.existsSync(mp3Path) && mp3Res.fileSize > 5000, 'Output MP3 WASM mancante o vuoto');

  const mp3Meta = probeMediaFile(ffprobePath, mp3Path);
  const mp3Audio = mp3Meta.streams.find((s) => s.codec_type === 'audio');
  assert.ok(mp3Audio && mp3Audio.codec_name === 'mp3', 'Stream audio MP3 WASM non valido');

  console.log(
    `      OK - WASM ha decifrato AES-128, rimosso PNG-camouflage e unito MP4 (${vs.width}x${vs.height} ${vs.codec_name} + ${as.codec_name}, ${mp4Res.fileSize}B) + MP3 (${mp3Res.fileSize}B).`
  );
}

async function main() {
  const extId = checkStaticAssetsAndSyntax();

  const bins = resolveBinaries({ includeVersion: true });
  assert.ok(bins.ffmpegPath, 'FFmpeg richiesto');
  assert.ok(bins.ffprobePath, 'FFprobe richiesto');
  assert.ok(bins.ytDlpPath, 'yt-dlp.exe richiesto');

  await checkNativeMessagingAutoWake(extId);

  generateFixtures(bins.ffmpegPath);
  const fixtureSrv = await startStaticFixtureServer();
  const companionSrv = await startCompanionTestServer();

  const companionUrl = `http://127.0.0.1:${companionSrv.port}`;
  const masterUrl = `http://127.0.0.1:${fixtureSrv.port}/master.m3u8`;
  const extOrigin = `chrome-extension://${extId}`;

  try {
    await checkWasmInBrowserEngine(fixtureSrv.port, bins.ffprobePath);

    // [4/13] Security Origin check
    console.log('[4/13] Test sicurezza anti-CSRF (header Origin)...');
    const evilHealth = await fetch(`${companionUrl}/api/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(evilHealth.status, 403);
    const okHealth = await fetch(`${companionUrl}/api/health`, {
      headers: { Origin: extOrigin },
    });
    assert.equal(okHealth.status, 200);
    assert.equal(okHealth.headers.get('access-control-allow-origin'), extOrigin);
    console.log('      OK - Origin web esterni bloccati (403), chrome-extension:// autorizzato (200).');

    // [5/13] Companion /api/probe multi-resolution HLS
    console.log('[5/13] Test Companion /api/probe su HLS multi-risoluzione (1080p/720p/360p)...');
    const probeRes = await fetch(`${companionUrl}/api/probe`, {
      method: 'POST',
      headers: { Origin: extOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: masterUrl,
        pageUrl: `http://127.0.0.1:${fixtureSrv.port}/watch`,
        pageTitle: 'Video Multi Risoluzione',
      }),
    });
    const probeJson = await probeRes.json();
    assert.equal(probeJson.ok, true);
    const video = probeJson.videos[0];
    const ids = video.options.map((o) => o.id);
    assert.ok(ids.includes('tier-1080') && ids.includes('tier-720') && ids.includes('tier-360'));
    assert.ok(ids.includes('audio-mp3') && ids.includes('audio-m4a'));
    console.log('      OK - Opzioni rilevate:', ids.join(', '));

    // [6/13] Companion 720p + separate audio merge
    console.log('[6/13] Test Companion /api/download 720p + merge audio separato...');
    const opt720 = video.options.find((o) => o.id === 'tier-720');
    const dl720 = await (await fetch(`${companionUrl}/api/download`, {
      method: 'POST',
      headers: { Origin: extOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: masterUrl,
        pageUrl: `http://127.0.0.1:${fixtureSrv.port}/watch`,
        pageTitle: 'Test Companion 720p',
        title: 'Test Companion 720p',
        formatOption: opt720,
      }),
    })).json();
    const fin720 = await pollJobUntilDone(companionUrl, dl720.job.id, extOrigin);
    const meta720 = probeMediaFile(bins.ffprobePath, fin720.outputPath);
    const v720 = meta720.streams.find((s) => s.codec_type === 'video');
    const a720 = meta720.streams.find((s) => s.codec_type === 'audio');
    assert.equal(v720.width, 1280);
    assert.equal(v720.height, 720);
    assert.equal(a720.codec_name, 'aac');
    console.log(`      OK - MP4 720p nativo verificato (${v720.width}x${v720.height} ${v720.codec_name} + ${a720.codec_name}).`);

    // [7/13] Companion Solo Audio MP3
    console.log('[7/13] Test Companion /api/download Solo Audio MP3...');
    const optMp3 = video.options.find((o) => o.id === 'audio-mp3');
    const dlMp3 = await (await fetch(`${companionUrl}/api/download`, {
      method: 'POST',
      headers: { Origin: extOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: masterUrl,
        pageUrl: `http://127.0.0.1:${fixtureSrv.port}/watch`,
        pageTitle: 'Test Companion MP3',
        title: 'Test Companion MP3',
        formatOption: optMp3,
      }),
    })).json();
    const finMp3 = await pollJobUntilDone(companionUrl, dlMp3.job.id, extOrigin);
    const metaMp3 = probeMediaFile(bins.ffprobePath, finMp3.outputPath);
    assert.equal(metaMp3.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'mp3');
    assert.equal(metaMp3.streams.find((s) => s.codec_type === 'video'), undefined);
    console.log(`      OK - MP3 nativo verificato (${finMp3.fileSize} byte).`);

    // [8/13] Smart Naming unit checks
    console.log('[8/13] Test Smart Naming (cleanMediaTitle)...');
    const { cleanMediaTitle } = await import(pathToFileURL(path.join(ROOT, 'extension', 'lib', 'smartNaming.mjs')).href);
    assert.equal(cleanMediaTitle('(5) Lezione Fisica: Quantistica? - YouTube'), 'Lezione Fisica Quantistica');
    assert.equal(cleanMediaTitle('Demo Video | Vimeo'), 'Demo Video');
    assert.equal(cleanMediaTitle('   '), 'Video');
    console.log('       OK - Smart Naming validato.');

    // [9/13] MasterClass-style CMAF fMP4 (/masterclass-cmaf/...) childUrls suppression + 480p Video+Audio in WASM & Companion
    console.log('[9/13] Test CMAF fMP4 (/masterclass-cmaf/) soppressione varianti + 480p con audio (WASM & Companion)...');
    const hlsParserMod = await import(pathToFileURL(path.join(ROOT, 'extension', 'lib', 'hlsParser.mjs')).href);
    const wasmMuxerMod = await import(pathToFileURL(path.join(ROOT, 'extension', 'lib', 'wasmMuxer.mjs')).href);
    const cmafMasterUrl = `http://127.0.0.1:${fixtureSrv.port}/masterclass-cmaf/master.m3u8`;
    const cmafText = await (await fetch(cmafMasterUrl)).text();
    const parsedCmaf = hlsParserMod.parseHlsPlaylist(cmafText, cmafMasterUrl);
    assert.equal(parsedCmaf.isMaster, true);
    assert.ok(parsedCmaf.childUrls.some((u) => u.endsWith('/bw101_1080.m3u8')), 'childUrls deve contenere bw101_1080.m3u8');
    assert.ok(parsedCmaf.childUrls.some((u) => u.endsWith('/bw101_480.m3u8')), 'childUrls deve contenere bw101_480.m3u8');
    assert.ok(parsedCmaf.childUrls.some((u) => u.endsWith('/bw101_audio.m3u8')), 'childUrls deve contenere bw101_audio.m3u8');

    const cmaf480Opt = parsedCmaf.options.find((o) => o.id === 'tier-480');
    assert.ok(cmaf480Opt, 'Opzione 480p CMAF non trovata');
    const cmafStorage = new NodeFsStorageAdapter(WASM_WORK_DIR);
    const cmafWasmOut = await wasmMuxerMod.downloadAndMuxHls({
      jobId: 'wasm_cmaf_480',
      videoPlaylistUrl: cmaf480Opt.videoPlaylistUrl,
      audioPlaylistUrl: cmaf480Opt.audioPlaylistUrl,
      mode: 'video',
      storage: cmafStorage,
    });
    const cmafWasmMeta = probeMediaFile(bins.ffprobePath, path.join(WASM_WORK_DIR, cmafWasmOut.outputName));
    const cwV = cmafWasmMeta.streams.find((s) => s.codec_type === 'video');
    const cwA = cmafWasmMeta.streams.find((s) => s.codec_type === 'audio');
    assert.equal(cwV?.width, 854);
    assert.equal(cwV?.height, 480);
    assert.equal(cwA?.codec_name, 'aac');
    console.log(`       OK - CMAF WASM 480p verificato (${cwV.width}x${cwV.height} ${cwV.codec_name} + ${cwA.codec_name}) e 3 childUrls soppresse.`);

    // [10/13] Browser Download Handoff (deliverViaBrowser: true + /api/jobs/:id/file?token=...)
    console.log('[10/13] Test consegna nativa Brave (deliverViaBrowser + /api/jobs/:id/file?token=...)...');
    const dlHandoff = await (await fetch(`${companionUrl}/api/download`, {
      method: 'POST',
      headers: { Origin: extOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: cmafMasterUrl,
        pageUrl: `http://127.0.0.1:${fixtureSrv.port}/classes/demo`,
        pageTitle: 'MasterClass Demo 480p',
        title: 'MasterClass Demo 480p',
        deliverViaBrowser: true,
        formatOption: {
          id: 'quick-480',
          mode: 'video',
          selector: 'bestvideo[height<=480]+bestaudio[ext=m4a]/bestvideo[height<=480]+bestaudio/best[height<=480]/best',
          shortLabel: '480p MP4',
        },
      }),
    })).json();
    assert.equal(dlHandoff.ok, true);
    const finHandoff = await pollJobUntilDone(companionUrl, dlHandoff.job.id, extOrigin);
    assert.ok(finHandoff.fileToken, 'fileToken mancante nel job completato');
    assert.ok(finHandoff.stageDir && fs.existsSync(finHandoff.outputPath), 'File staged mancante');

    // Bad token must be rejected with 403
    const badFileRes = await fetch(`${companionUrl}/api/jobs/${encodeURIComponent(finHandoff.id)}/file?token=wrong`);
    assert.equal(badFileRes.status, 403, 'Token errato deve ricevere 403');

    // Valid token streams the complete 480p video+audio MP4
    const goodFileRes = await fetch(
      `${companionUrl}/api/jobs/${encodeURIComponent(finHandoff.id)}/file?token=${encodeURIComponent(finHandoff.fileToken)}`
    );
    assert.equal(goodFileRes.status, 200);
    assert.equal(goodFileRes.headers.get('content-type'), 'video/mp4');
    const downloadedBuf = Buffer.from(await goodFileRes.arrayBuffer());
    const verifiedPath = path.join(OUT_DIR, 'handoff_verified.mp4');
    fs.writeFileSync(verifiedPath, downloadedBuf);
    const handoffMeta = probeMediaFile(bins.ffprobePath, verifiedPath);
    const hv = handoffMeta.streams.find((s) => s.codec_type === 'video');
    const ha = handoffMeta.streams.find((s) => s.codec_type === 'audio');
    assert.equal(hv?.width, 854);
    assert.equal(hv?.height, 480);
    assert.equal(ha?.codec_name, 'aac');

    // Wait briefly for automatic stageDir cleanup after response finish
    await new Promise((r) => setTimeout(r, 1800));
    assert.equal(fs.existsSync(finHandoff.stageDir), false, 'Cartella temporanea stageDir non ripulita dopo invio a Brave');
    console.log(`       OK - Handoff Brave 480p verificato (${hv.width}x${hv.height} + ${ha.codec_name}, ${downloadedBuf.length}B) e temp ripulito.`);

    // [11/13] Simulated Browser Web Worker scope: prove libav.wasm NEVER hijacks globalThis.onmessage when importScripts exists!
    console.log('[11/13] Test anti-hijack Web Worker (importScripts + onmessage sentinel + mux CMAF 480p)...');
    const workerSimWorkDir = path.join(TMP_ROOT, 'worker-sim');
    fs.mkdirSync(workerSimWorkDir, { recursive: true });
    const workerSimScript = path.join(TMP_ROOT, 'worker-sim-test.mjs');
    const muxerFileUrl = pathToFileURL(path.join(ROOT, 'extension', 'lib', 'wasmMuxer.mjs')).href;
    fs.writeFileSync(
      workerSimScript,
      `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Simulate Brave DedicatedWorkerGlobalScope BEFORE importing wasmMuxer / libav!
globalThis.importScripts = () => { throw new TypeError('Module worker'); };
globalThis.self = globalThis;
const sentinel = function workerSentinel() {};
globalThis.onmessage = sentinel;

const { downloadAndMuxHls } = await import(${JSON.stringify(muxerFileUrl)});

// Drain microtasks where libav's old bug overwrote onmessage
await Promise.resolve();
await new Promise((r) => setTimeout(r, 20));
assert.equal(globalThis.onmessage, sentinel, 'onmessage sovrascritto subito dopo import di wasmMuxer.mjs!');

class SimStorage {
  constructor(dir) { this.dir = dir; this.fds = new Map(); }
  _p(n) { return path.join(this.dir, n); }
  async openWrite(n) { await this.close(n); this.fds.set(n, fs.openSync(this._p(n), 'w+')); }
  writeSync(n, pos, u8) { fs.writeSync(this.fds.get(n), u8, 0, u8.byteLength, pos); }
  readSync(n, pos, len) {
    const buf = Buffer.alloc(len);
    const read = fs.readSync(this.fds.get(n), buf, 0, len, pos);
    return new Uint8Array(buf.buffer, buf.byteOffset, read);
  }
  async truncate(n, sz = 0) { if (this.fds.has(n)) fs.ftruncateSync(this.fds.get(n), sz); }
  async flush(n) { if (this.fds.has(n)) fs.fsyncSync(this.fds.get(n)); }
  async close(n) { if (this.fds.has(n)) { fs.closeSync(this.fds.get(n)); this.fds.delete(n); } }
  async remove(n) { await this.close(n); try { fs.rmSync(this._p(n), { force: true }); } catch {} }
}

const progressEvents = [];
const res = await downloadAndMuxHls({
  jobId: 'worker_sim_480',
  videoPlaylistUrl: ${JSON.stringify(cmaf480Opt.videoPlaylistUrl)},
  audioPlaylistUrl: ${JSON.stringify(cmaf480Opt.audioPlaylistUrl)},
  mode: 'video',
  storage: new SimStorage(${JSON.stringify(workerSimWorkDir)}),
  onProgress: (p) => progressEvents.push(p),
});

await new Promise((r) => setTimeout(r, 30));
assert.equal(globalThis.onmessage, sentinel, 'onmessage sovrascritto dopo caricamento ed esecuzione di libav.wasm!');
assert.ok(progressEvents.some((p) => p.percent >= 2 && p.percent <= 4), 'Progress iniziale 2%-4% mancante');
assert.ok(progressEvents.some((p) => p.status === 'merging'), 'Stato merging mancante');
console.log(JSON.stringify(res));
`,
      'utf8'
    );
    const simOutRaw = (await runNodeScriptAsync(workerSimScript)).trim();
    const simOut = JSON.parse(simOutRaw.split(/\r?\n/).pop());
    const simMp4Path = path.join(workerSimWorkDir, simOut.outputName);
    assert.ok(fs.existsSync(simMp4Path) && simOut.fileSize > 10000, 'Output MP4 worker simulation mancante');
    const simMeta = probeMediaFile(bins.ffprobePath, simMp4Path);
    const sv = simMeta.streams.find((s) => s.codec_type === 'video');
    const sa = simMeta.streams.find((s) => s.codec_type === 'audio');
    assert.equal(sv?.width, 854);
    assert.equal(sv?.height, 480);
    assert.equal(sa?.codec_name, 'aac');
    console.log(`       OK - Worker simulato intatto (onmessage sentinel preservato, MP4 ${sv.width}x${sv.height} + ${sa.codec_name}, ${simOut.fileSize}B).`);

    // [12/13] MPEG-DASH (.mpd) multi-resolution WASM download (-c:v copy -c:a copy + live progress)
    console.log('[12/13] Test DASH (.mpd) multi-risoluzione in WASM (stream-copy 360p + audio)...');
    const dashParserMod = await import(pathToFileURL(path.join(ROOT, 'extension', 'lib', 'dashParser.mjs')).href);
    const dashUrl = `http://127.0.0.1:${fixtureSrv.port}/dash-multi/manifest.mpd`;
    const dashXml = await (await fetch(dashUrl)).text();
    const parsedDash = dashParserMod.parseDashManifest(dashXml, dashUrl);
    assert.equal(parsedDash.drmProtected, false);
    assert.ok(parsedDash.duration >= 1.5, 'Durata MPD non parsata');
    assert.ok(Array.isArray(parsedDash.segmentUrls) && parsedDash.segmentUrls.length > 0, 'segmentUrls MPD mancanti');
    const dash360Opt = parsedDash.options.find((o) => o.id === 'tier-360');
    assert.ok(dash360Opt, 'Opzione DASH 360p non trovata');

    const dashProgress = [];
    const dashStorage = new NodeFsStorageAdapter(WASM_WORK_DIR);
    const dashOut = await wasmMuxerMod.downloadAndMuxDash({
      jobId: 'wasm_dash_360',
      dashUrl,
      dashVideoIdx: dash360Opt.dashVideoIdx,
      mode: 'video',
      duration: parsedDash.duration,
      storage: dashStorage,
      onProgress: (p) => dashProgress.push(p),
    });
    const dashMp4Path = path.join(WASM_WORK_DIR, dashOut.outputName);
    assert.ok(fs.existsSync(dashMp4Path) && dashOut.fileSize > 10000, 'Output MP4 DASH WASM mancante');
    const dashMeta = probeMediaFile(bins.ffprobePath, dashMp4Path);
    const dv = dashMeta.streams.find((s) => s.codec_type === 'video');
    const da = dashMeta.streams.find((s) => s.codec_type === 'audio');
    assert.equal(dv?.width, 640);
    assert.equal(dv?.height, 360);
    assert.equal(da?.codec_name, 'aac');
    assert.ok(dashProgress.length > 0, 'Nessun evento progress ricevuto per DASH WASM');
    console.log(`       OK - DASH WASM 360p verificato (${dv.width}x${dv.height} ${dv.codec_name} + ${da.codec_name}, ${dashOut.fileSize}B).`);

    // [13/13] Instant WASM cancelation via AbortController (clean AbortError + temp file cleanup)
    console.log('[13/13] Test annullamento immediato WASM (AbortController + pulizia file temporanei)...');
    const abortCtrl = new AbortController();
    const abortStorage = new NodeFsStorageAdapter(WASM_WORK_DIR);
    let caughtAbort = null;
    try {
      await wasmMuxerMod.downloadAndMuxHls({
        jobId: 'wasm_abort_test',
        videoPlaylistUrl: cmaf480Opt.videoPlaylistUrl,
        audioPlaylistUrl: cmaf480Opt.audioPlaylistUrl,
        mode: 'video',
        storage: abortStorage,
        signal: abortCtrl.signal,
        onProgress: (p) => {
          if (p.percent >= 2) abortCtrl.abort();
        },
      });
    } catch (err) {
      caughtAbort = err;
    }
    assert.ok(caughtAbort && caughtAbort.name === 'AbortError', `Atteso AbortError, ottenuto: ${caughtAbort}`);
    assert.equal(fs.existsSync(path.join(WASM_WORK_DIR, 'wasm_abort_test_v.in')), false, 'Temp video non rimosso dopo abort');
    assert.equal(fs.existsSync(path.join(WASM_WORK_DIR, 'wasm_abort_test_out.mp4')), false, 'Temp output non rimosso dopo abort');
    console.log('       OK - Annullamento immediato WASM verificato e file temporanei ripuliti.');

    // [14/14] Regression: #EXT-X-MEDIA:TYPE=AUDIO at BOTTOM of Master + higher-bitrate EC-3 vs Stereo AAC at same tier!
    console.log('[14/14] Test regressione audio in fondo al Master (.m3u8) + priorità AAC su Dolby EC-3...');
    const bottomUrl = `http://127.0.0.1:${fixtureSrv.port}/masterclass-cmaf/master_bottom_audio.m3u8`;
    const bottomText = await (await fetch(bottomUrl)).text();
    const parsedBottom = hlsParserMod.parseHlsPlaylist(bottomText, bottomUrl);
    assert.equal(parsedBottom.isMaster, true);
    const bottom480 = parsedBottom.options.find((o) => o.id === 'tier-480');
    assert.ok(bottom480, 'Opzione 480p non trovata in master_bottom_audio.m3u8');
    assert.ok(
      bottom480.audioPlaylistUrl && bottom480.audioPlaylistUrl.endsWith('/bw101_audio.m3u8'),
      `Atteso bw101_audio.m3u8 (AAC), ottenuto: ${bottom480.audioPlaylistUrl}`
    );

    const bottomStorage = new NodeFsStorageAdapter(WASM_WORK_DIR);
    const bottomOut = await wasmMuxerMod.downloadAndMuxHls({
      jobId: 'wasm_bottom_audio_480',
      masterUrl: bottomUrl,
      videoPlaylistUrl: bottom480.videoPlaylistUrl,
      audioPlaylistUrl: bottom480.audioPlaylistUrl,
      mode: 'video',
      storage: bottomStorage,
    });
    const bottomMp4Path = path.join(WASM_WORK_DIR, bottomOut.outputName);
    const bottomMeta = probeMediaFile(bins.ffprobePath, bottomMp4Path);
    const bv = bottomMeta.streams.find((s) => s.codec_type === 'video');
    const ba = bottomMeta.streams.find((s) => s.codec_type === 'audio');
    assert.equal(bv?.width, 854);
    assert.equal(bv?.height, 480);
    assert.equal(ba?.codec_name, 'aac', 'Audio AAC mancante nell\'MP4 generato da Master con EXT-X-MEDIA in fondo!');
    console.log(`       OK - Master con EXT-X-MEDIA in fondo risolto su AAC e unito (${bv.width}x${bv.height} ${bv.codec_name} + ${ba.codec_name}, ${bottomOut.fileSize}B).`);

    // [15/15] Regression: Audio-only MP3 & M4A on bottom-audio + EC-3 Master AND tab fallbackAudioPlaylistUrl auto-pairing!
    console.log('[15/15] Test regressione Solo Audio MP3/M4A (zero errore -28) + auto-abbinamento audio scheda...');
    const bottomMp3Opt = parsedBottom.options.find((o) => o.id === 'audio-mp3');
    const bottomM4aOpt = parsedBottom.options.find((o) => o.id === 'audio-m4a');
    assert.ok(bottomMp3Opt?.audioPlaylistUrl?.endsWith('/bw101_audio.m3u8'), 'audio-mp3 deve puntare a bw101_audio.m3u8');
    assert.ok(bottomM4aOpt?.audioPlaylistUrl?.endsWith('/bw101_audio.m3u8'), 'audio-m4a deve puntare a bw101_audio.m3u8');

    const mp3BottomOut = await wasmMuxerMod.downloadAndMuxHls({
      jobId: 'wasm_bottom_mp3',
      masterUrl: bottomUrl,
      videoPlaylistUrl: bottomMp3Opt.videoPlaylistUrl,
      audioPlaylistUrl: bottomMp3Opt.audioPlaylistUrl,
      mode: 'audio',
      audioFormat: 'mp3',
      storage: new NodeFsStorageAdapter(WASM_WORK_DIR),
    });
    const mp3BottomMeta = probeMediaFile(bins.ffprobePath, path.join(WASM_WORK_DIR, mp3BottomOut.outputName));
    assert.equal(mp3BottomMeta.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'mp3');

    const m4aBottomOut = await wasmMuxerMod.downloadAndMuxHls({
      jobId: 'wasm_bottom_m4a',
      masterUrl: bottomUrl,
      videoPlaylistUrl: bottomM4aOpt.videoPlaylistUrl,
      audioPlaylistUrl: bottomM4aOpt.audioPlaylistUrl,
      mode: 'audio',
      audioFormat: 'm4a',
      storage: new NodeFsStorageAdapter(WASM_WORK_DIR),
    });
    const m4aBottomMeta = probeMediaFile(bins.ffprobePath, path.join(WASM_WORK_DIR, m4aBottomOut.outputName));
    assert.equal(m4aBottomMeta.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'aac');

    // Auto-pair sibling tab audio when starting from a video-only playlist (both video & audio-only modes)
    const pairedVideoOut = await wasmMuxerMod.downloadAndMuxHls({
      jobId: 'wasm_paired_video',
      videoPlaylistUrl: bottom480.videoPlaylistUrl,
      audioPlaylistUrl: '',
      fallbackAudioPlaylistUrl: bottom480.audioPlaylistUrl,
      mode: 'video',
      storage: new NodeFsStorageAdapter(WASM_WORK_DIR),
    });
    const pairedMeta = probeMediaFile(bins.ffprobePath, path.join(WASM_WORK_DIR, pairedVideoOut.outputName));
    assert.equal(pairedMeta.streams.find((s) => s.codec_type === 'video')?.height, 480);
    assert.equal(pairedMeta.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'aac');

    const pairedAudioOut = await wasmMuxerMod.downloadAndMuxHls({
      jobId: 'wasm_paired_audio',
      videoPlaylistUrl: bottom480.videoPlaylistUrl,
      audioPlaylistUrl: '',
      fallbackAudioPlaylistUrl: bottom480.audioPlaylistUrl,
      mode: 'audio',
      audioFormat: 'mp3',
      storage: new NodeFsStorageAdapter(WASM_WORK_DIR),
    });
    const pairedAudioMeta = probeMediaFile(bins.ffprobePath, path.join(WASM_WORK_DIR, pairedAudioOut.outputName));
    assert.equal(pairedAudioMeta.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'mp3');

    // Video-only without any fallback audio must fail with clear Italian message (never cryptic code -28)
    let noAudioErr = '';
    try {
      await wasmMuxerMod.downloadAndMuxHls({
        jobId: 'wasm_vonly_no_fb',
        videoPlaylistUrl: bottom480.videoPlaylistUrl,
        audioPlaylistUrl: '',
        mode: 'audio',
        audioFormat: 'mp3',
        storage: new NodeFsStorageAdapter(WASM_WORK_DIR),
      });
    } catch (e) {
      noAudioErr = e?.message || '';
    }
    assert.ok(noAudioErr.includes('senza traccia audio'), `Atteso errore leggibile senza traccia audio, ottenuto: ${noAudioErr}`);
    console.log(`       OK - Solo Audio MP3 (${mp3BottomOut.fileSize}B), M4A (${m4aBottomOut.fileSize}B) e auto-abbinamento audio verificati senza errore -28.`);

    // [16/17] Fast Direct LibAV C-API (21x-47x speedup) + live async progress + diagnostic logs + phases (MP3/M4A/MP4)
    console.log('[16/17] Test motore rapido LibAV C-API + progresso asincrono live + log diagnostici (MP3/M4A/MP4)...');
    const longAudioDir = path.join(FIXTURE_DIR, 'long-audio');
    fs.mkdirSync(longAudioDir, { recursive: true });
    execFileSync(
      bins.ffmpegPath,
      [
        '-y',
        '-f', 'lavfi', '-i', 'sine=frequency=520:duration=12',
        '-c:a', 'aac', '-b:a', '128k',
        '-hls_time', '2',
        '-hls_list_size', '0',
        '-hls_segment_filename', path.join(longAudioDir, 'aseg_%03d.ts'),
        path.join(longAudioDir, 'audio_12s.m3u8'),
      ],
      { windowsHide: true, stdio: 'ignore' }
    );
    const longAudioUrl = `http://127.0.0.1:${fixtureSrv.port}/long-audio/audio_12s.m3u8`;
    const mp3LiveEvents = [];
    const mp3Logs = [];
    let loopTicksDuringMux = 0;
    let inMuxPhase = false;
    const loopProbeTimer = setInterval(() => {
      if (inMuxPhase) loopTicksDuringMux++;
    }, 15);

    const mp3T0 = Date.now();
    const liveMp3Out = await wasmMuxerMod.downloadAndMuxHls({
      jobId: 'wasm_live_async_mp3',
      videoPlaylistUrl: longAudioUrl,
      audioPlaylistUrl: longAudioUrl,
      mode: 'audio',
      audioFormat: 'mp3',
      storage: new NodeFsStorageAdapter(WASM_WORK_DIR),
      onProgress: (p) => {
        if (p.status === 'merging') {
          inMuxPhase = true;
          mp3LiveEvents.push(p);
        }
      },
      onLog: (line) => mp3Logs.push(line),
    });
    const mp3ElapsedMs = Date.now() - mp3T0;
    clearInterval(loopProbeTimer);

    const liveMp3Meta = probeMediaFile(bins.ffprobePath, path.join(WASM_WORK_DIR, liveMp3Out.outputName));
    assert.equal(liveMp3Meta.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'mp3');
    assert.ok(mp3LiveEvents.length >= 2, `Attesi >= 2 eventi live durante conversione MP3, ricevuti: ${mp3LiveEvents.length}`);
    assert.ok(mp3LiveEvents.every((e) => e.phase === 'converting_mp3'), 'Tutte le fasi MP3 devono avere phase=converting_mp3');
    assert.ok(mp3LiveEvents.some((e) => (e.phasePercent || 0) > 0), 'Almeno un evento MP3 deve avere phasePercent > 0');
    assert.ok(mp3LiveEvents.some((e) => (e.totalSec || 0) >= 11.5), 'totalSec HLS 12s deve essere propagato');
    assert.ok(mp3Logs.some((l) => l.includes('LibAV C-API')), `Atteso log fast-path LibAV C-API, ottenuti: ${mp3Logs.join(' || ')}`);
    assert.ok(mp3ElapsedMs < 5000, `Conversione MP3 12s troppo lenta (${mp3ElapsedMs}ms, atteso < 5000ms con LibAV C-API!)`);
    assert.ok(loopTicksDuringMux >= 2, `Event loop bloccato durante LibAV C-API! Ticks misurati: ${loopTicksDuringMux}`);

    // Verify M4A phase label & fast C-API path
    const m4aPhases = [];
    const m4aLogs = [];
    await wasmMuxerMod.downloadAndMuxHls({
      jobId: 'wasm_phase_m4a',
      videoPlaylistUrl: bottomM4aOpt.videoPlaylistUrl,
      audioPlaylistUrl: bottomM4aOpt.audioPlaylistUrl,
      mode: 'audio',
      audioFormat: 'm4a',
      storage: new NodeFsStorageAdapter(WASM_WORK_DIR),
      onProgress: (p) => { if (p.status === 'merging') m4aPhases.push(p.phase); },
      onLog: (l) => m4aLogs.push(l),
    });
    assert.ok(m4aPhases.length > 0 && m4aPhases.every((ph) => ph === 'finalizing_m4a'), `Atteso phase=finalizing_m4a, ottenuto: ${m4aPhases}`);
    assert.ok(m4aLogs.some((l) => l.includes('LibAV C-API')), 'M4A deve usare fast-path LibAV C-API');

    // Verify MP4 Video+Audio phase label & fast C-API path & parallel download log
    const mp4Phases = [];
    const mp4Logs = [];
    await wasmMuxerMod.downloadAndMuxHls({
      jobId: 'wasm_phase_mp4',
      videoPlaylistUrl: bottom480.videoPlaylistUrl,
      audioPlaylistUrl: bottom480.audioPlaylistUrl,
      mode: 'video',
      storage: new NodeFsStorageAdapter(WASM_WORK_DIR),
      onProgress: (p) => { if (p.status === 'merging') mp4Phases.push(p.phase); },
      onLog: (l) => mp4Logs.push(l),
    });
    assert.ok(mp4Phases.length > 0 && mp4Phases.every((ph) => ph === 'muxing_mp4'), `Atteso phase=muxing_mp4, ottenuto: ${mp4Phases}`);
    assert.ok(mp4Logs.some((l) => l.includes('Download parallelo HLS')), 'Video+Audio separati devono scaricare in parallelo');
    assert.ok(mp4Logs.some((l) => l.includes('Muxing MP4 rapido completato')), `Atteso muxing MP4 rapido C-API, log: ${mp4Logs.join(' || ')}`);

    // Static check: offscreen.js spawns dedicated worker per job & popup has audio labels + copyable diag logs
    const offscreenSrc = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen', 'offscreen.js'), 'utf8');
    assert.ok(offscreenSrc.includes('function spawnWorkerForJob') && offscreenSrc.includes('entry.worker.terminate()'), 'offscreen.js deve usare worker dedicati per job');
    const popupSrc = fs.readFileSync(path.join(ROOT, 'extension', 'popup.js'), 'utf8');
    const i18nSrc = fs.readFileSync(path.join(ROOT, 'extension', 'i18n.js'), 'utf8');
    assert.ok(
      i18nSrc.includes('Conversione Audio MP3') &&
        i18nSrc.includes('Finalizzazione Audio M4A') &&
        i18nSrc.includes('Converting MP3 Audio') &&
        i18nSrc.includes('Finalizing M4A Audio'),
      'i18n.js deve contenere etichette audio distinte in IT ed EN'
    );
    assert.ok(popupSrc.includes('phaseConvertingMp3') && popupSrc.includes('phaseFinalizingM4a'), 'popup.js deve usare chiavi i18n audio distinte');
    const popupHtml = fs.readFileSync(path.join(ROOT, 'extension', 'popup.html'), 'utf8');
    assert.ok(popupHtml.includes('id="diagLogsBox"') && popupHtml.includes('id="copyLogsBtn"'), 'popup.html deve includere riquadro log diagnostici copiabili');
    console.log(`       OK - Fast-path LibAV C-API verificato (MP3 12s in ${mp3ElapsedMs}ms, ${mp3LiveEvents.length} eventi live, ${loopTicksDuringMux} tick event-loop, MP4+M4A C-API & log diagnostici OK).`);

    // [17/17] True concurrent multi-video download stress test (3 parallel WASM jobs + 2 parallel Companion jobs!)
    console.log('[17/17] Test download multipli in contemporanea (3 WASM + 2 Companion simultanei)...');
    const [parWasm1, parWasm2, parWasm3, parComp1Init, parComp2Init] = await Promise.all([
      wasmMuxerMod.downloadAndMuxHls({
        jobId: 'par_wasm_cmaf_480',
        videoPlaylistUrl: bottom480.videoPlaylistUrl,
        audioPlaylistUrl: bottom480.audioPlaylistUrl,
        mode: 'video',
        storage: new NodeFsStorageAdapter(WASM_WORK_DIR),
      }),
      wasmMuxerMod.downloadAndMuxHls({
        jobId: 'par_wasm_aes_720',
        videoPlaylistUrl: `http://127.0.0.1:${fixtureSrv.port}/v720_enc.m3u8`,
        audioPlaylistUrl: `http://127.0.0.1:${fixtureSrv.port}/audio.m3u8`,
        mode: 'video',
        storage: new NodeFsStorageAdapter(WASM_WORK_DIR),
      }),
      wasmMuxerMod.downloadAndMuxHls({
        jobId: 'par_wasm_audio_mp3',
        videoPlaylistUrl: bottomMp3Opt.videoPlaylistUrl,
        audioPlaylistUrl: bottomMp3Opt.audioPlaylistUrl,
        mode: 'audio',
        audioFormat: 'mp3',
        storage: new NodeFsStorageAdapter(WASM_WORK_DIR),
      }),
      fetch(`${companionUrl}/api/download`, {
        method: 'POST',
        headers: { Origin: extOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: masterUrl,
          pageTitle: 'Parallelo Video 1',
          title: 'Parallelo Video 1',
          formatOption: { id: 'p-360', mode: 'video', selector: 'bestvideo[height<=360]+bestaudio/best[height<=360]/best', shortLabel: '360p MP4' },
        }),
      }).then((r) => r.json()),
      fetch(`${companionUrl}/api/download`, {
        method: 'POST',
        headers: { Origin: extOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: masterUrl,
          pageTitle: 'Parallelo Audio 2',
          title: 'Parallelo Audio 2',
          formatOption: { id: 'p-mp3', mode: 'audio', audioFormat: 'mp3', selector: 'bestaudio/best', shortLabel: 'Solo Audio MP3' },
        }),
      }).then((r) => r.json()),
    ]);

    assert.equal(parComp1Init.ok, true);
    assert.equal(parComp2Init.ok, true);
    assert.equal(parComp2Init.job.mode, 'audio');
    assert.equal(parComp2Init.job.audioFormat, 'mp3');

    const [parComp1Done, parComp2Done] = await Promise.all([
      pollJobUntilDone(companionUrl, parComp1Init.job.id, extOrigin),
      pollJobUntilDone(companionUrl, parComp2Init.job.id, extOrigin),
    ]);

    const pm1 = probeMediaFile(bins.ffprobePath, path.join(WASM_WORK_DIR, parWasm1.outputName));
    const pm2 = probeMediaFile(bins.ffprobePath, path.join(WASM_WORK_DIR, parWasm2.outputName));
    const pm3 = probeMediaFile(bins.ffprobePath, path.join(WASM_WORK_DIR, parWasm3.outputName));
    const pm4 = probeMediaFile(bins.ffprobePath, parComp1Done.outputPath);
    const pm5 = probeMediaFile(bins.ffprobePath, parComp2Done.outputPath);

    assert.equal(pm1.streams.find((s) => s.codec_type === 'video')?.height, 480);
    assert.equal(pm1.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'aac');
    assert.equal(pm2.streams.find((s) => s.codec_type === 'video')?.height, 720);
    assert.equal(pm2.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'aac');
    assert.equal(pm3.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'mp3');
    assert.equal(pm4.streams.find((s) => s.codec_type === 'video')?.height, 360);
    assert.equal(pm4.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'aac');
    assert.equal(pm5.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'mp3');
    console.log('       OK - 5 download simultanei (3 WASM + 2 Companion) completati in parallelo senza collisioni!');

    // [18/18] Voluntary Ko-fi support milestone state machine, cooldowns & GitHub FUNDING.yml checks
    console.log('[18/18] Test logica banner supporto Ko-fi (milestone, cooldown anti-spam, UI & FUNDING.yml)...');
    const supportMod = await import(pathToFileURL(path.join(ROOT, 'extension', 'lib', 'supportLogic.mjs')).href);
    assert.equal(supportMod.KOFI_URL, 'https://ko-fi.com/marco_rocci');

    const t0 = Date.UTC(2026, 11, 2, 12, 0, 0);
    const DAY = 24 * 60 * 60 * 1000;
    let st = supportMod.normalizeSupportStats({});
    assert.equal(supportMod.shouldShowSupportBanner(st, t0), false, '0 download non deve mostrare banner');

    st = supportMod.applyCompletedDownload(st, 10 * 1024 * 1024);
    assert.equal(supportMod.shouldShowSupportBanner(st, t0), false, '1 download non deve mostrare banner');
    st = supportMod.applyCompletedDownload(st, 15 * 1024 * 1024);
    assert.equal(supportMod.shouldShowSupportBanner(st, t0), false, '2 download non deve mostrare banner');
    st = supportMod.applyCompletedDownload(st, 25 * 1024 * 1024);
    assert.equal(st.completedCount, 3);
    assert.equal(st.totalBytes, 50 * 1024 * 1024);
    assert.equal(supportMod.shouldShowSupportBanner(st, t0), true, 'Al 3° download deve attivarsi la milestone');

    // Dismissing hides across 3..9 and enforces 3-day anti-batch cooldown even at 10 downloads
    st = supportMod.applySupportDismissed(st, t0);
    assert.equal(supportMod.shouldShowSupportBanner(st, t0), false);
    for (let i = 0; i < 6; i++) st = supportMod.applyCompletedDownload(st, 1024 * 1024);
    assert.equal(st.completedCount, 9);
    assert.equal(supportMod.shouldShowSupportBanner(st, t0 + 10 * DAY), false, 'A 9 download resta nascosto fino a milestone 10');

    st = supportMod.applyCompletedDownload(st, 1024 * 1024); // now 10
    assert.equal(supportMod.shouldShowSupportBanner(st, t0 + 1 * DAY), false, 'Cooldown 3 giorni deve evitare spam in batch');
    assert.equal(supportMod.shouldShowSupportBanner(st, t0 + 3 * DAY), true, 'A 10 download dopo 3 giorni deve riapparire');

    // Clicking Ko-fi suppresses banner until BOTH >= 45 days AND +50 downloads
    st = supportMod.applySupportClicked(st, t0 + 4 * DAY);
    assert.equal(supportMod.shouldShowSupportBanner(st, t0 + 4 * DAY), false);
    for (let i = 0; i < 49; i++) st = supportMod.applyCompletedDownload(st, 0);
    assert.equal(st.completedCount, 59);
    assert.equal(supportMod.shouldShowSupportBanner(st, t0 + 60 * DAY), false, 'Servono almeno +50 download dopo il clic Ko-fi');
    st = supportMod.applyCompletedDownload(st, 0); // now 60 (+50 from 10)
    assert.equal(supportMod.shouldShowSupportBanner(st, t0 + 20 * DAY), false, 'Servono almeno 45 giorni dopo il clic Ko-fi');
    assert.equal(supportMod.shouldShowSupportBanner(st, t0 + 50 * DAY), true, 'Dopo 45 giorni e +50 download torna idoneo');

    const fundingPath = path.join(ROOT, '.github', 'FUNDING.yml');
    assert.ok(fs.existsSync(fundingPath), 'Manca .github/FUNDING.yml');
    assert.ok(fs.readFileSync(fundingPath, 'utf8').includes('ko_fi: marco_rocci'), 'FUNDING.yml deve contenere ko_fi: marco_rocci');
    const bgSrc = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
    assert.ok(bgSrc.includes('GET_SUPPORT_STATE') && bgSrc.includes('CLICK_SUPPORT_LINK') && bgSrc.includes('DISMISS_SUPPORT_BANNER'));
    assert.ok(popupHtml.includes('id="supportBanner"') && popupHtml.includes('id="headerSupportBtn"') && popupHtml.includes('id="settingsSupportCard"'));
    assert.ok(popupSrc.includes('https://ko-fi.com/marco_rocci') && popupSrc.includes('handleSupportClick'));
    const extManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
    assert.equal(extManifest.default_locale, 'en');
    assert.equal(extManifest.name, '__MSG_extName__');
    assert.equal(extManifest.version, '1.0.0');
    assert.ok(popupHtml.includes('<h1>DropBot</h1>'));
    console.log('       OK - Milestone Ko-fi (3/10/25/50/+50), cooldown anti-spam (3g/45g), brand DropBot, UI e .github/FUNDING.yml verificati.');

    // [19/19] Internationalization: browser language auto-detection, English fallback, Settings override & key parity
    console.log('[19/19] Test localizzazione EN/IT (rilevamento browser, fallback inglese, parità chiavi e _locales)...');
    const i18nMod = await import(pathToFileURL(path.join(ROOT, 'extension', 'lib', 'i18n.mjs')).href);
    assert.equal(i18nMod.resolveUiLanguage('auto', 'it-IT'), 'it');
    assert.equal(i18nMod.resolveUiLanguage('auto', 'it'), 'it');
    assert.equal(i18nMod.resolveUiLanguage('auto', 'it_CH'), 'it');
    assert.equal(i18nMod.resolveUiLanguage('auto', 'en-US'), 'en');
    assert.equal(i18nMod.resolveUiLanguage('auto', 'fr-FR'), 'en', 'Lingue non supportate devono fare fallback a inglese');
    assert.equal(i18nMod.resolveUiLanguage('auto', 'de-DE'), 'en', 'Lingue non supportate devono fare fallback a inglese');
    assert.equal(i18nMod.resolveUiLanguage('auto', ''), 'en', 'Lingua vuota deve fare fallback a inglese');
    assert.equal(i18nMod.resolveUiLanguage('en', 'it-IT'), 'en', 'Override Impostazioni EN deve prevalere');
    assert.equal(i18nMod.resolveUiLanguage('it', 'en-US'), 'it', 'Override Impostazioni IT deve prevalere');

    const enKeys = Object.keys(i18nMod.MESSAGES.en).sort();
    const itKeys = Object.keys(i18nMod.MESSAGES.it).sort();
    assert.deepEqual(itKeys, enKeys, 'I dizionari EN e IT devono avere esattamente le stesse chiavi');
    assert.equal(i18nMod.localizeOptionLabel({ label: 'Migliore qualità (1080p) • MP4' }, 'en'), 'Best quality (1080p) • MP4');
    assert.equal(i18nMod.localizeOptionLabel({ label: 'Solo Audio — MP3 (192 kbps)' }, 'en'), 'Audio Only — MP3 (192 kbps)');
    assert.equal(i18nMod.localizeOptionLabel({ label: 'Audio Only — MP3 (192 kbps)' }, 'it'), 'Solo Audio — MP3 (192 kbps)');
    assert.ok(popupHtml.includes('id="uiLangSelect"'), 'popup.html deve contenere il selettore lingua in Impostazioni');

    const enLoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', '_locales', 'en', 'messages.json'), 'utf8'));
    const itLoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', '_locales', 'it', 'messages.json'), 'utf8'));
    assert.equal(enLoc.extName.message, 'DropBot — Video & Audio Downloader');
    assert.equal(itLoc.extName.message, 'DropBot — Video & Audio Downloader');
    assert.ok(enLoc.extDescription.message.length <= 132 && itLoc.extDescription.message.length <= 132);
    console.log(`       OK - i18n EN/IT verificato (${enKeys.length} chiavi in parità, auto-detect + fallback EN + _locales OK).`);

    // [20/20] Chrome Web Store screenshots compliance (en/ + it/, 5 files each, exact 1280x800, 24-bit RGB PNG, no alpha, no tRNS)
    console.log('[20/20] Test conformità screenshot Chrome Web Store (en/ e it/, 5+5 file, 1280x800, 24-bit PNG senza alpha)...');
    const pngSig20 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    let verifiedShotsTotal = 0;
    for (const loc of ['en', 'it']) {
      const locDir = path.join(ROOT, 'screenshots', loc);
      assert.ok(fs.existsSync(locDir), `Cartella screenshots/${loc}/ mancante`);
      const shotFiles = fs.readdirSync(locDir).filter((f) => /\.png$/i.test(f)).sort();
      assert.ok(shotFiles.length >= 1 && shotFiles.length <= 5, `Attesi 1..5 screenshot PNG in screenshots/${loc}/, trovati: ${shotFiles.length}`);
      assert.equal(shotFiles.length, 5, `Attesi 5 screenshot PNG in screenshots/${loc}/, trovati: ${shotFiles.length}`);
      for (const file of shotFiles) {
        const buf = fs.readFileSync(path.join(locDir, file));
        assert.ok(buf.subarray(0, 8).equals(pngSig20), `${loc}/${file}: firma PNG non valida`);
        let pos = 8;
        let w = 0;
        let h = 0;
        let depth = 0;
        let ctype = -1;
        let hasTrns = false;
        while (pos + 12 <= buf.length) {
          const len = buf.readUInt32BE(pos);
          const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
          if (type === 'IHDR') {
            w = buf.readUInt32BE(pos + 8);
            h = buf.readUInt32BE(pos + 12);
            depth = buf[pos + 16];
            ctype = buf[pos + 17];
          } else if (type === 'tRNS') {
            hasTrns = true;
          }
          pos += 12 + len;
          if (type === 'IEND') break;
        }
        assert.equal(w, 1280, `${loc}/${file}: larghezza ${w} != 1280`);
        assert.equal(h, 800, `${loc}/${file}: altezza ${h} != 800`);
        assert.equal(depth, 8, `${loc}/${file}: bitDepth ${depth} != 8`);
        assert.equal(ctype, 2, `${loc}/${file}: colorType ${ctype} != 2 (richiesto 24-bit RGB senza alpha!)`);
        assert.equal(hasTrns, false, `${loc}/${file}: non deve contenere chunk tRNS`);
        verifiedShotsTotal++;
      }
    }
    console.log(`       OK - ${verifiedShotsTotal} screenshot Chrome Web Store verificati (5 EN + 5 IT, 1280x800, 24-bit RGB colorType=2, zero alpha).`);

    console.log('\n=== TUTTI I 20 TEST END-TO-END SUPERATI CON SUCCESSO ===');
  } finally {
    companionSrv.jobManager.cancelAll();
    companionSrv.server.close();
    fixtureSrv.server.close();
    try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('\n[TEST FALLITO]', err);
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
