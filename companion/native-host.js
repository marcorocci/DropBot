'use strict';

// Chromium / Brave Native Messaging Host (strict 4-byte UInt32LE length + UTF-8 JSON on stdio).
// IMPORTANT: Never use console.log() in this file — stdout is strictly binary framed JSON!

const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadConfig } = require('./config');

function writeNativeMessage(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(header);
  process.stdout.write(payload);
}

function readOneNativeMessage(timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Timeout lettura messaggio Native Messaging.'));
      }
    }, timeoutMs);

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      const msgLen = buf.readUInt32LE(0);
      if (msgLen === 0 || msgLen > 1024 * 1024) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Lunghezza messaggio non valida: ${msgLen}`));
        }
        return;
      }
      if (buf.length >= 4 + msgLen) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          process.stdin.off('data', onData);
          const raw = buf.subarray(4, 4 + msgLen).toString('utf8');
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(err);
          }
        }
      }
    };

    process.stdin.on('data', onData);
    process.stdin.on('end', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error('EOF stdin Native Messaging.'));
      }
    });
    process.stdin.resume();
  });
}

async function pingHealth(port, timeoutMs = 500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureServerRunning() {
  const config = loadConfig();
  const existing = await pingHealth(config.port, 500);
  if (existing && existing.ok) {
    return {
      ok: true,
      alreadyRunning: true,
      port: config.port,
      health: existing,
    };
  }

  const serverScript = path.join(__dirname, 'server.js');
  const child = spawn(process.execPath, [serverScript, '--auto-idle'], {
    detached: true,
    windowsHide: true,
    shell: false,
    stdio: 'ignore',
    cwd: path.join(__dirname, '..'),
  });
  child.unref();

  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 120));
    const health = await pingHealth(config.port, 500);
    if (health && health.ok) {
      return {
        ok: true,
        started: true,
        port: config.port,
        health,
      };
    }
  }

  return {
    ok: false,
    error: 'Avvio del server companion scaduto (timeout 4.5s).',
  };
}

async function main() {
  try {
    const msg = await readOneNativeMessage();
    const action = msg?.action || 'wake';

    if (action === 'wake' || action === 'ping') {
      const result = await ensureServerRunning();
      writeNativeMessage(result);
    } else if (action === 'shutdown') {
      const config = loadConfig();
      try {
        await fetch(`http://127.0.0.1:${config.port}/api/shutdown`, { method: 'POST' });
      } catch {}
      writeNativeMessage({ ok: true });
    } else {
      writeNativeMessage({ ok: false, error: `Azione sconosciuta: ${action}` });
    }
  } catch (err) {
    writeNativeMessage({ ok: false, error: err?.message || 'Errore Native Host.' });
  } finally {
    // Allow stdout flush before exiting
    setTimeout(() => process.exit(0), 30);
  }
}

main();
