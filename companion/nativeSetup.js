'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const HOST_NAME = 'com.bravevideodownloader.companion';
const ROOT_DIR = path.join(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT_DIR, 'extension', 'manifest.json');
const NATIVE_BAT_PATH = path.join(__dirname, 'native-host.bat');
const NATIVE_JSON_PATH = path.join(__dirname, `${HOST_NAME}.json`);

const REGISTRY_KEYS = [
  `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`,
  `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
];

function computeExtensionIdFromKeyBase64(base64Key) {
  const der = Buffer.from(base64Key, 'base64');
  const hash = crypto.createHash('sha256').update(der).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + ((hash[i] >> 4) & 0xf));
    id += String.fromCharCode(97 + (hash[i] & 0xf));
  }
  return id;
}

function ensureExtensionKey() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  let keyBase64 = typeof manifest.key === 'string' && manifest.key.trim() ? manifest.key.trim() : '';

  if (!keyBase64) {
    const { publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    keyBase64 = publicKey.toString('base64');
    manifest.key = keyBase64;
    fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }

  const extensionId = computeExtensionIdFromKeyBase64(keyBase64);
  return { extensionId, keyBase64 };
}

let cachedNativeRegValue = null;
let cachedNativeRegAt = 0;
const NATIVE_REG_CACHE_TTL_MS = 15000;

function invalidateNativeRegCache() {
  cachedNativeRegValue = null;
  cachedNativeRegAt = 0;
}

function installNativeMessagingHost(extensionId) {
  if (!extensionId || !/^[a-p]{32}$/.test(extensionId)) {
    throw new Error(`Extension ID non valido: ${extensionId}`);
  }

  // Write native-host.bat referencing exact Node.js binary path so Brave GUI always finds Node
  const batContent = `@echo off\r\n"${process.execPath}" "%~dp0native-host.js" %*\r\n`;
  fs.writeFileSync(NATIVE_BAT_PATH, batContent, 'utf8');

  const nativeManifest = {
    name: HOST_NAME,
    description: 'DropBot Companion Host',
    path: NATIVE_BAT_PATH,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  fs.writeFileSync(NATIVE_JSON_PATH, JSON.stringify(nativeManifest, null, 2) + '\n', 'utf8');

  const registeredKeys = [];
  if (process.platform === 'win32') {
    for (const regKey of REGISTRY_KEYS) {
      execFileSync(
        'reg.exe',
        ['add', regKey, '/ve', '/t', 'REG_SZ', '/d', NATIVE_JSON_PATH, '/f'],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      registeredKeys.push(regKey);
    }
  }

  invalidateNativeRegCache();
  return {
    hostName: HOST_NAME,
    extensionId,
    manifestPath: NATIVE_JSON_PATH,
    batPath: NATIVE_BAT_PATH,
    registeredKeys,
  };
}

function uninstallNativeMessagingHost() {
  if (process.platform === 'win32') {
    for (const regKey of REGISTRY_KEYS) {
      try {
        execFileSync('reg.exe', ['delete', regKey, '/f'], {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'ignore'],
        });
      } catch {
        // Key may already be absent
      }
    }
  }
  invalidateNativeRegCache();
  return { ok: true, hostName: HOST_NAME };
}

function isNativeHostRegistered({ bypassCache = false } = {}) {
  if (process.platform !== 'win32') return false;
  const now = Date.now();
  if (!bypassCache && cachedNativeRegValue !== null && now - cachedNativeRegAt < NATIVE_REG_CACHE_TTL_MS) {
    return cachedNativeRegValue;
  }
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', REGISTRY_KEYS[0], '/ve'],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    cachedNativeRegValue = out.includes(NATIVE_JSON_PATH) && fs.existsSync(NATIVE_JSON_PATH) && fs.existsSync(NATIVE_BAT_PATH);
    cachedNativeRegAt = now;
    return cachedNativeRegValue;
  } catch {
    cachedNativeRegValue = false;
    cachedNativeRegAt = now;
    return false;
  }
}

module.exports = {
  HOST_NAME,
  MANIFEST_PATH,
  NATIVE_BAT_PATH,
  NATIVE_JSON_PATH,
  REGISTRY_KEYS,
  computeExtensionIdFromKeyBase64,
  ensureExtensionKey,
  installNativeMessagingHost,
  uninstallNativeMessagingHost,
  isNativeHostRegistered,
};
