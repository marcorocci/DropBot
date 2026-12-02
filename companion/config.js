'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const COMPANION_DIR = __dirname;
const CONFIG_PATH = path.join(COMPANION_DIR, 'config.json');
const BIN_DIR = path.join(COMPANION_DIR, 'bin');
const TEMP_DIR = path.join(COMPANION_DIR, 'temp');
const DEFAULT_PORT = 48721;
const DEFAULT_DOWNLOAD_DIR = path.join(os.homedir(), 'Downloads', 'VideoOffline');

function loadConfig() {
  let fileConfig = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        fileConfig = parsed;
      }
    }
  } catch (err) {
    console.warn('[config] Impossibile leggere config.json, uso valori predefiniti:', err.message);
  }

  const envPort = Number(process.env.COMPANION_PORT || process.env.PORT);
  const port = Number.isInteger(envPort) && envPort > 0 && envPort < 65536
    ? envPort
    : (Number.isInteger(fileConfig.port) ? fileConfig.port : DEFAULT_PORT);

  const downloadDir = process.env.COMPANION_DOWNLOAD_DIR
    ? path.resolve(process.env.COMPANION_DOWNLOAD_DIR)
    : (typeof fileConfig.downloadDir === 'string' && fileConfig.downloadDir.trim()
      ? path.resolve(fileConfig.downloadDir.trim())
      : DEFAULT_DOWNLOAD_DIR);

  return {
    port,
    downloadDir,
    binDir: BIN_DIR,
    tempDir: TEMP_DIR,
  };
}

function saveConfig(partial) {
  const current = loadConfig();
  const next = {
    port: current.port,
    downloadDir: current.downloadDir,
  };

  if (typeof partial.downloadDir === 'string' && partial.downloadDir.trim()) {
    const resolved = path.resolve(partial.downloadDir.trim());
    fs.mkdirSync(resolved, { recursive: true });
    next.downloadDir = resolved;
  }

  if (Number.isInteger(partial.port) && partial.port > 0 && partial.port < 65536) {
    next.port = partial.port;
  }

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return loadConfig();
}

function ensureDirs(config) {
  fs.mkdirSync(config.binDir, { recursive: true });
  fs.mkdirSync(config.tempDir, { recursive: true });
  fs.mkdirSync(config.downloadDir, { recursive: true });
}

function cleanTempDir() {
  try {
    if (!fs.existsSync(TEMP_DIR)) {
      return;
    }
    const entries = fs.readdirSync(TEMP_DIR);
    for (const entry of entries) {
      const fullPath = path.join(TEMP_DIR, entry);
      try {
        fs.rmSync(fullPath, { force: true, recursive: true });
      } catch {
        // Ignore files still locked by another process
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}

module.exports = {
  COMPANION_DIR,
  CONFIG_PATH,
  BIN_DIR,
  TEMP_DIR,
  DEFAULT_PORT,
  DEFAULT_DOWNLOAD_DIR,
  loadConfig,
  saveConfig,
  ensureDirs,
  cleanTempDir,
};
