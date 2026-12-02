'use strict';

const { loadConfig, ensureDirs } = require('./config');
const { resolveBinaries, installOrUpdateYtDlp } = require('./binaries');
const {
  ensureExtensionKey,
  installNativeMessagingHost,
  uninstallNativeMessagingHost,
} = require('./nativeSetup');

async function runSetup() {
  if (process.argv.includes('--uninstall-native')) {
    uninstallNativeMessagingHost();
    console.log('Native Messaging Host rimosso correttamente dal Registro di Windows.');
    return;
  }

  const forceUpdate = process.argv.includes('--update') || process.argv.includes('-u');
  const config = loadConfig();
  ensureDirs(config);

  console.log('=== DropBot - Setup Completo ===');
  const bins = resolveBinaries({ includeVersion: true });

  console.log(`Node.js : ${bins.nodeVersion} (${bins.nodePath})`);
  console.log(`FFmpeg  : ${bins.ffmpegPath || 'NON TROVATO'}`);
  console.log(`FFprobe : ${bins.ffprobePath || 'NON TROVATO'}`);

  if (!bins.ffmpegPath) {
    console.warn('[AVVISO] FFmpeg non trovato nel PATH: l\'unione audio+video nativa potrebbe non funzionare.');
  }

  if (!bins.ytDlpPath || forceUpdate) {
    console.log(forceUpdate ? 'Aggiornamento di yt-dlp.exe in corso...' : 'yt-dlp non trovato. Download ufficiale da GitHub in corso...');
    let lastLogged = -10;
    const result = await installOrUpdateYtDlp(({ downloaded, total, percent }) => {
      if (percent !== null && percent >= lastLogged + 10) {
        lastLogged = percent;
        const mb = (downloaded / (1024 * 1024)).toFixed(1);
        const totalMb = (total / (1024 * 1024)).toFixed(1);
        console.log(`  Download yt-dlp.exe: ${percent}% (${mb} / ${totalMb} MB)`);
      }
    });
    console.log(`yt-dlp  : installato v${result.version} (${result.path})`);
  } else {
    console.log(`yt-dlp  : v${bins.ytDlpVersion || 'ok'} (${bins.ytDlpPath})`);
  }

  const { extensionId } = ensureExtensionKey();
  console.log(`ID Estensione (fisso): ${extensionId}`);

  const nativeInfo = installNativeMessagingHost(extensionId);
  console.log(`Native Host registrato: ${nativeInfo.hostName}`);
  for (const k of nativeInfo.registeredKeys) {
    console.log(`  Registro: ${k}`);
  }

  console.log(`Cartella download predefinita: ${config.downloadDir}`);
  console.log('Setup completato! Non serve piu avviare alcuno script manuale.');
}

if (require.main === module) {
  runSetup().catch((err) => {
    console.error('[ERRORE SETUP]', err.message);
    process.exit(1);
  });
}

module.exports = { runSetup };
