(() => {
  'use strict';

  const MESSAGES = {
    en: {
      // Header & status pill
      subtitleDual: 'Native Auto + WASM • Multi-resolution',
      subtitleStore: '100% Browser WASM • Multi-resolution',
      statusPillTitle: 'Download engine status',
      statusChecking: 'Checking...',
      statusWasmBrowser: 'Browser WASM',
      statusWasmOnly: 'WASM Only',
      statusOffline: 'Offline',
      statusAutoWasm: 'Auto + WASM',
      statusReady: 'Ready',
      statusMissingYtDlp: 'Missing yt-dlp',
      headerSupportTitle: '100% free project • Buy me a coffee on Ko-fi ☕',
      headerSupportAria: 'Support on Ko-fi',
      pinSidePanelTitle: 'Pin to browser Side Panel',

      // Banners
      offlineWasmActiveTitle: 'Built-in WASM engine active (Native Host not detected)',
      offlineWasmActiveDescHtml: 'HLS (.m3u8), DASH (.mpd), and MP4 already work inside your browser. For full Native Companion support, run <code>npm run setup</code> once.',
      offlineCompDownTitle: 'Companion / Native Host not active',
      offlineCompDownDescHtml: 'Run <code>npm run setup</code> to register the automatic Native Host, or start <code>avvia-companion.bat</code>.',
      retryBtn: 'Retry',
      ytdlpMissingTitle: 'yt-dlp not installed yet',
      ytdlpMissingDescHtml: 'Automatically download official <code>yt-dlp.exe</code> to support 1,800+ sites and all resolutions.',
      installNowBtn: 'Install now',
      drmTitle: 'DRM-protected content detected',
      drmDesc: 'This player uses DRM encryption (e.g. Widevine). DRM-protected videos cannot be downloaded.',
      restrictedTitle: 'Website not supported in this version',
      restrictedDesc: 'In compliance with Chrome Web Store policies, downloading from this platform is disabled.',

      // Tabs
      tabPage: 'Page',
      tabDownloads: 'Downloads',
      tabSettings: 'Settings',

      // Support Banner & Settings Card
      supportBannerMilestoneBytes: '☕ Already saved {count} downloads ({size}) for free!',
      supportBannerMilestoneCount: '☕ Already completed {count} free downloads!',
      supportBannerDesc: '100% free, local, zero ads, and zero subscriptions. If this independent project saves you time, you can buy me a coffee!',
      supportDismissTitle: 'Hide reminder',
      supportCtaBtn: '☕ Buy me a coffee on Ko-fi',
      supportLaterBtn: 'Later',
      supportSettingsTitle: '☕ Independent Project • 100% Free',
      supportSavedBytesBadge: '{count} saved • {size}',
      supportSavedCountBadge: '{count} saved ✓',
      supportSettingsDesc: 'Built with zero ads, zero tracking, and zero subscriptions. If DropBot saves you time, you can support me on Ko-fi.',
      supportToastThanks: 'Thank you so much for your support! ☕',

      // Page tab
      loadingTab: 'Loading tab...',
      currentTab: 'Current tab',
      analyzeBtn: '🔍 Analyze',
      analyzingBtn: 'Analyzing...',
      probeWasmStatus: 'Analyzing page in WASM mode...',
      probeWakeStatus: 'Waking Native Host and probing resolutions...',
      companionUnreachable: 'Local companion unreachable.',
      drmProtectedFallback: 'DRM-protected content.',
      noDirectPageVideo: 'No video extracted directly from the page URL. Start playing the video and check the HLS/DASH/MP4 streams below.',
      embedsTitle: 'Embedded players (iframe)',
      streamsTitle: 'Detected video streams (HLS / DASH / MP4)',
      streamsEmptyHtml: 'No direct stream detected yet.<br /><span>Start playing the video on the page or click <strong>Analyze</strong> above.</span>',
      chooseResBtn: '🔍 Choose resolution',
      dlBtn: '⬇ Download',
      startingBtn: 'Starting...',
      dlMaxBtn: '⬇ Download Max',
      dlMaxAudioBtn: '⬇ Download Max + Audio',
      wasmBtnTitle: 'Download and merge 100% inside the browser (WebAssembly, zero external processes)',
      browserDirectBtn: '⬇ Browser Direct',
      multiResReady: 'Multi-resolution ready',
      streamReady: 'Stream ready',
      detectedVideo: 'Detected video',
      embedAnalyzeError: 'Unable to analyze the embedded player.',
      streamAnalyzeError: 'Unable to read resolutions from this stream.',

      // Downloads tab & phases
      openFolderBtn: '📂 Open folder',
      clearCompletedBtn: '🗑 Clear completed',
      jobsEmpty: 'No active or recent downloads.',
      phaseDownloading: 'Downloading',
      phaseFinalizingM4a: 'Finalizing M4A Audio ({engine})',
      phaseConvertingMp3: 'Converting MP3 Audio ({engine})',
      phaseMergingMp4: 'Merging Video + Audio ({engine})',
      statusCompleted: 'Completed ✓',
      statusCanceled: 'Canceled',
      statusFailed: 'Error',
      logBtnTitle: 'Show or hide technical logs for this download',
      cancelBtn: '✕ Cancel',
      showFileBtn: '📂 Show file',
      fileNotFound: 'File not found.',

      // Settings tab
      langLabel: 'Language',
      langAutoEn: 'Automatic (Browser — English)',
      langAutoIt: 'Automatic (Browser — Italian)',
      langDesc: 'Follows your browser language automatically and falls back to English.',
      langSetToast: 'Language set: {name}',
      engineLabel: 'Download engine',
      engineOptAuto: 'Automatic (Native Host yt-dlp + Built-in WASM)',
      engineOptWasm: '100% Browser-Only (WASM • Zero external processes)',
      engineOptCompanion: 'Native Companion Only (yt-dlp + FFmpeg)',
      engineDescHtml: 'In <strong>Automatic</strong> mode, the browser wakes the Native Host only when needed and uses the built-in WASM engine as immediate fallback.',
      saveDirLabel: 'Download folder (yt-dlp Companion)',
      saveBtn: 'Save',
      saveDirSaved: 'Folder saved: {dir}',
      saveDirError: 'Unable to save download folder.',
      overlayTitle: 'Quick button over videos',
      overlayDesc: 'Show the "⬇ Download" button when hovering over HTML5 video players on web pages.',
      overlayEnabledToast: 'Quick button enabled',
      overlayDisabledToast: 'Quick button disabled',
      diagTitle: 'Engine Diagnostics',
      diagExtId: 'Extension ID',
      diagWasmEngine: 'Built-in WASM Engine',
      diagWasmReady: 'Ready (LibAV C-API + OPFS)',
      diagNativeHost: 'Native Messaging Host',
      diagNativeDisabledWasm: 'Disabled (WASM mode)',
      diagNativeRegistered: 'Registered (Auto-wake)',
      diagNativeManual: 'Manual (port {port})',
      diagNativeOffline: 'Not registered / Offline',
      diagNotInstalled: 'Not installed',
      diagNotFound: 'Not found',
      diagBuiltinWasm: 'Built-in WASM',
      diagNativeFfmpeg: 'Native FFmpeg',
      updateYtDlpBtn: '🔄 Install / Update yt-dlp',
      openDownloadsFolderBtn: '📂 Open Downloads folder',
      downloadingBtn: 'Downloading...',
      ytdlpDownloadingMsg: 'Downloading yt-dlp.exe from GitHub (please wait ~10-20s)...',
      ytdlpReadyToast: 'yt-dlp ready (v{ver})!',
      ytdlpInstalledMsg: 'Successfully installed: yt-dlp v{ver}',
      ytdlpInstallErr: 'Error installing yt-dlp.',
      logsTitle: 'Diagnostic Logs (recent downloads)',
      copyBtn: '📋 Copy',
      logsEmpty: 'No logs recorded yet.',
      logsCopiedToast: 'Logs copied to clipboard!',
      logsCopyManualToast: 'Select and copy the text from the logs box.',
      logsCleared: 'Logs cleared.',
      logsClearedToast: 'Diagnostic logs cleared.',
      engineSetToast: 'Engine set: {name}',
      sidePanelUnavailable: 'Side Panel is not available in this browser version.',
      sidePanelOpenError: 'Unable to open Side Panel.',

      // Toasts & Background/Content Overlay
      toastWasmStarted: 'WASM download started in browser!',
      toastDownloadStarted: 'Download started!',
      toastDownloadStartedBrowser: 'Download started (saving to browser Downloads)!',
      toastStartError: 'Unable to start download.',
      toastWasmError: 'WASM download error.',
      toastBrowserError: 'Browser download error.',
      toastWasmDoneVideo: 'WASM download completed ✓ (saved to Downloads)',
      toastWasmDoneAudio: 'WASM audio completed ✓ (saved to Downloads)',
      toastCompDoneVideo: 'Download completed ✓ (saved to Downloads)',
      toastCompDoneAudio: 'Audio completed ✓ (saved to Downloads)',
      toastSaveError: 'Error saving file in browser: {error}',
      toastDownloadInterrupted: 'File save interrupted by browser.',
      restrictedError: 'In compliance with Chrome Web Store policies, downloading from this website is not supported.',
      wasmProbeFallbackMsg: 'In browser-only (WASM) mode, use the detected HLS/DASH/MP4 streams below, or switch to Automatic engine.',
      openPopupHint: 'Open the DropBot popup to inspect streams on this page.',
      overlayBtnLabel: 'Download',
      overlayBtnTitle: 'Download video offline',
      overlayMenuTitle: 'Quick download (with audio)',
      overlayBest: '★ Best quality (MP4 + Audio)',
      overlay1080: '1080p Full HD (MP4 + Audio)',
      overlay720: '720p HD (MP4 + Audio)',
      overlay480: '480p SD (MP4 + Audio)',
      overlayMp3: '🎵 Audio Only (MP3)',
      overlayStarting: 'Starting download...',
      overlayStarted: 'Download started ✓ (open popup)',
      overlayOffline: 'Open the popup to analyze streams on this page.',
    },

    it: {
      // Header & status pill
      subtitleDual: 'Native Auto + WASM • Multi-risoluzione',
      subtitleStore: '100% Browser WASM • Multi-risoluzione',
      statusPillTitle: 'Stato del motore di download',
      statusChecking: 'Verifica...',
      statusWasmBrowser: 'Browser WASM',
      statusWasmOnly: 'Solo WASM',
      statusOffline: 'Offline',
      statusAutoWasm: 'Auto + WASM',
      statusReady: 'Pronto',
      statusMissingYtDlp: 'Manca yt-dlp',
      headerSupportTitle: 'Progetto 100% gratuito • Offrimi un caffè su Ko-fi ☕',
      headerSupportAria: 'Supporta su Ko-fi',
      pinSidePanelTitle: 'Apri fisso nel pannello laterale',

      // Banners
      offlineWasmActiveTitle: 'Motore interno WASM attivo (Native Host non rilevato)',
      offlineWasmActiveDescHtml: 'HLS (.m3u8), DASH (.mpd) e MP4 funzionano già nel browser. Per il Companion nativo esegui una volta <code>npm run setup</code>.',
      offlineCompDownTitle: 'Companion / Native Host non attivo',
      offlineCompDownDescHtml: 'Esegui <code>npm run setup</code> per registrare il Native Host automatico oppure avvia <code>avvia-companion.bat</code>.',
      retryBtn: 'Riprova',
      ytdlpMissingTitle: 'yt-dlp non ancora installato',
      ytdlpMissingDescHtml: 'Scarica automaticamente <code>yt-dlp.exe</code> ufficiale per supportare 1.800+ siti e tutte le risoluzioni.',
      installNowBtn: 'Installa ora',
      drmTitle: 'Contenuto protetto da DRM rilevato',
      drmDesc: 'Questo player utilizza crittografia DRM (es. Widevine). I video protetti da DRM non possono essere scaricati.',
      restrictedTitle: 'Sito non supportato in questa versione',
      restrictedDesc: 'Per rispetto delle policy del Chrome Web Store, il download da questa piattaforma è disabilitato.',

      // Tabs
      tabPage: 'Pagina',
      tabDownloads: 'Download',
      tabSettings: 'Impostazioni',

      // Support Banner & Settings Card
      supportBannerMilestoneBytes: '☕ Già {count} download salvati ({size}) gratis!',
      supportBannerMilestoneCount: '☕ Già {count} download completati gratis!',
      supportBannerDesc: '100% gratuito, locale, zero pubblicità e zero abbonamenti. Se questo progetto indipendente ti fa risparmiare tempo, puoi offrirmi un caffè!',
      supportDismissTitle: 'Nascondi promemoria',
      supportCtaBtn: '☕ Offrimi un caffè su Ko-fi',
      supportLaterBtn: 'Più tardi',
      supportSettingsTitle: '☕ Progetto indipendente • 100% Gratuito',
      supportSavedBytesBadge: '{count} salvati • {size}',
      supportSavedCountBadge: '{count} salvati ✓',
      supportSettingsDesc: 'Sviluppato senza pubblicità, senza tracciamento e senza abbonamenti. Se DropBot ti è utile, puoi supportarmi su Ko-fi.',
      supportToastThanks: 'Grazie di cuore per il supporto! ☕',

      // Page tab
      loadingTab: 'Caricamento scheda...',
      currentTab: 'Scheda corrente',
      analyzeBtn: '🔍 Analizza',
      analyzingBtn: 'Analisi...',
      probeWasmStatus: 'Analisi pagina in modalità WASM...',
      probeWakeStatus: 'Risveglio Native Host e ricerca risoluzioni...',
      companionUnreachable: 'Companion locale non raggiungibile.',
      drmProtectedFallback: 'Contenuto protetto da DRM.',
      noDirectPageVideo: "Nessun video estratto direttamente dall'URL pagina. Avvia il video e controlla i flussi HLS/DASH/MP4 qui sotto.",
      embedsTitle: 'Player incorporati (iframe)',
      streamsTitle: 'Flussi video rilevati (HLS / DASH / MP4)',
      streamsEmptyHtml: 'Nessuno stream diretto intercettato ancora.<br /><span>Avvia la riproduzione del video nella pagina oppure clicca <strong>Analizza</strong> qui sopra.</span>',
      chooseResBtn: '🔍 Scegli risoluzione',
      dlBtn: '⬇ Scarica',
      startingBtn: 'Avvio...',
      dlMaxBtn: '⬇ Scarica Max',
      dlMaxAudioBtn: '⬇ Scarica Max + Audio',
      wasmBtnTitle: 'Scarica e unisci 100% dentro il browser (WebAssembly, senza processi esterni)',
      browserDirectBtn: '⬇ Diretto Browser',
      multiResReady: 'Multi-risoluzione pronta',
      streamReady: 'Stream pronto',
      detectedVideo: 'Video rilevato',
      embedAnalyzeError: 'Impossibile analizzare il player embed.',
      streamAnalyzeError: 'Impossibile leggere risoluzioni da questo flusso.',

      // Downloads tab & phases
      openFolderBtn: '📂 Apri cartella',
      clearCompletedBtn: '🗑 Pulisci completati',
      jobsEmpty: 'Nessun download in corso o recente.',
      phaseDownloading: 'Scaricamento',
      phaseFinalizingM4a: 'Finalizzazione Audio M4A ({engine})',
      phaseConvertingMp3: 'Conversione Audio MP3 ({engine})',
      phaseMergingMp4: 'Unione Video + Audio ({engine})',
      statusCompleted: 'Completato ✓',
      statusCanceled: 'Annullato',
      statusFailed: 'Errore',
      logBtnTitle: 'Mostra o nascondi i log tecnici di questo download',
      cancelBtn: '✕ Annulla',
      showFileBtn: '📂 Mostra file',
      fileNotFound: 'File non trovato.',

      // Settings tab
      langLabel: 'Lingua interfaccia',
      langAutoEn: 'Automatica (Browser — English)',
      langAutoIt: 'Automatica (Browser — Italiano)',
      langDesc: 'Usa automaticamente la lingua del browser con fallback in inglese.',
      langSetToast: 'Lingua impostata: {name}',
      engineLabel: 'Motore di scaricamento',
      engineOptAuto: 'Automatico (Native Host yt-dlp + WASM interno)',
      engineOptWasm: '100% Interno al Browser (Solo WASM • Zero processi esterni)',
      engineOptCompanion: 'Solo Companion Native (yt-dlp + FFmpeg)',
      engineDescHtml: 'In modalità <strong>Automatico</strong>, il browser avvia il Native Host da solo quando serve e usa il motore WASM integrato come fallback immediato.',
      saveDirLabel: 'Cartella salvataggio (Companion yt-dlp)',
      saveBtn: 'Salva',
      saveDirSaved: 'Cartella salvata: {dir}',
      saveDirError: 'Impossibile salvare la cartella.',
      overlayTitle: 'Pulsante rapido sopra i video',
      overlayDesc: 'Mostra il pulsante "⬇ Scarica" passando il mouse sopra i player HTML5 nelle pagine web.',
      overlayEnabledToast: 'Pulsante rapido attivato',
      overlayDisabledToast: 'Pulsante rapido disattivato',
      diagTitle: 'Diagnostica Motore',
      diagExtId: 'ID Estensione',
      diagWasmEngine: 'Motore WASM interno',
      diagWasmReady: 'Pronto (LibAV C-API + OPFS)',
      diagNativeHost: 'Native Messaging Host',
      diagNativeDisabledWasm: 'Disattivato (Modalità WASM)',
      diagNativeRegistered: 'Registrato (Avvio automatico)',
      diagNativeManual: 'Manuale (porta {port})',
      diagNativeOffline: 'Non registrato / Offline',
      diagNotInstalled: 'Non installato',
      diagNotFound: 'Non trovato',
      diagBuiltinWasm: 'WASM integrato',
      diagNativeFfmpeg: 'FFmpeg nativo',
      updateYtDlpBtn: '🔄 Aggiorna / Installa yt-dlp',
      openDownloadsFolderBtn: '📂 Apri cartella Download',
      downloadingBtn: 'Download in corso...',
      ytdlpDownloadingMsg: 'Download di yt-dlp.exe da GitHub (attendere ~10-20s)...',
      ytdlpReadyToast: 'yt-dlp pronto (v{ver})!',
      ytdlpInstalledMsg: 'Installato correttamente: yt-dlp v{ver}',
      ytdlpInstallErr: 'Errore installazione yt-dlp.',
      logsTitle: 'Log Diagnostici (ultimi download)',
      copyBtn: '📋 Copia',
      logsEmpty: 'Nessun log registrato ancora.',
      logsCopiedToast: 'Log copiati negli appunti!',
      logsCopyManualToast: 'Seleziona e copia il testo dal riquadro log.',
      logsCleared: 'Log puliti.',
      logsClearedToast: 'Log diagnostici puliti.',
      engineSetToast: 'Motore impostato: {name}',
      sidePanelUnavailable: 'Pannello laterale non disponibile in questa versione del browser.',
      sidePanelOpenError: 'Impossibile aprire il pannello laterale.',

      // Toasts & Background/Content Overlay
      toastWasmStarted: 'Download WASM avviato nel browser!',
      toastDownloadStarted: 'Download avviato!',
      toastDownloadStartedBrowser: 'Download avviato (salverà nei Download)!',
      toastStartError: 'Impossibile avviare il download.',
      toastWasmError: 'Errore download WASM.',
      toastBrowserError: 'Errore download browser.',
      toastWasmDoneVideo: 'Download WASM completato ✓ (salvato nei Download)',
      toastWasmDoneAudio: 'Audio WASM completato ✓ (salvato nei Download)',
      toastCompDoneVideo: 'Download completato ✓ (salvato nei Download)',
      toastCompDoneAudio: 'Audio completato ✓ (salvato nei Download)',
      toastSaveError: 'Errore salvataggio nel browser: {error}',
      toastDownloadInterrupted: 'Salvataggio file interrotto dal browser.',
      restrictedError: 'Per rispetto delle policy del Chrome Web Store, il download da questo sito non è supportato.',
      wasmProbeFallbackMsg: 'In modalità solo browser (WASM) usa gli stream HLS/DASH/MP4 rilevati qui sotto, oppure attiva il motore Automatico.',
      openPopupHint: 'Apri il popup di DropBot per analizzare i flussi della pagina.',
      overlayBtnLabel: 'Scarica',
      overlayBtnTitle: 'Scarica video offline',
      overlayMenuTitle: 'Scaricamento rapido (con audio)',
      overlayBest: '★ Migliore qualità (MP4 + Audio)',
      overlay1080: '1080p Full HD (MP4 + Audio)',
      overlay720: '720p HD (MP4 + Audio)',
      overlay480: '480p SD (MP4 + Audio)',
      overlayMp3: '🎵 Solo Audio (MP3)',
      overlayStarting: 'Avvio download...',
      overlayStarted: 'Download avviato ✓ (vedi popup)',
      overlayOffline: 'Apri il popup per analizzare i flussi della pagina.',
    },
  };

  function detectBrowserLang() {
    try {
      if (typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getUILanguage === 'function') {
        const ui = chrome.i18n.getUILanguage();
        if (ui) return ui;
      }
    } catch {}
    try {
      if (typeof navigator !== 'undefined' && navigator.language) {
        return navigator.language;
      }
    } catch {}
    return 'en';
  }

  function resolveUiLanguage(pref = 'auto', browserLang = detectBrowserLang()) {
    if (pref === 'en') return 'en';
    if (pref === 'it') return 'it';
    const norm = String(browserLang || '').trim().toLowerCase();
    if (norm === 'it' || norm.startsWith('it-') || norm.startsWith('it_')) {
      return 'it';
    }
    return 'en';
  }

  function t(lang, key, vars = {}) {
    const dict = MESSAGES[lang] || MESSAGES.en;
    let text = Object.prototype.hasOwnProperty.call(dict, key)
      ? dict[key]
      : Object.prototype.hasOwnProperty.call(MESSAGES.en, key)
        ? MESSAGES.en[key]
        : key;
    if (vars && typeof vars === 'object') {
      text = text.replace(/\{(\w+)\}/g, (_m, k) => (vars[k] !== undefined ? String(vars[k]) : `{${k}}`));
    }
    return text;
  }

  function localizeOptionLabel(opt, lang) {
    const raw = (opt && (opt.label || opt.shortLabel)) || 'MP4';
    if (lang === 'it') {
      return String(raw)
        .replace(/^Best quality(?=\s|\(|•|$)/i, 'Migliore qualità')
        .replace(/^Audio Only(?=\s|—|-|•|$)/i, 'Solo Audio')
        .replace(/^HLS stream quality(?=\s|•|$)/i, 'Qualità stream HLS')
        .replace(/^Original file(?=\s|\(|$)/i, 'File originale')
        .replace(/\bOriginal AAC(?=\s|\)|$)/gi, 'AAC originale')
        .replace(/\bLight\b/g, 'Leggero');
    }
    return String(raw)
      .replace(/^Migliore qualità(?=\s|\(|•|$)/i, 'Best quality')
      .replace(/^Solo Audio(?=\s|—|-|•|$)/i, 'Audio Only')
      .replace(/^Qualità stream HLS(?=\s|•|$)/i, 'HLS stream quality')
      .replace(/^File originale(?=\s|\(|$)/i, 'Original file')
      .replace(/\bAAC originale(?=\s|\)|$)/gi, 'Original AAC')
      .replace(/\bLeggero\b/g, 'Light')
      .replace(/\bDiretto\b/g, 'Direct');
  }

  globalThis.DropBotI18n = {
    MESSAGES,
    detectBrowserLang,
    resolveUiLanguage,
    t,
    localizeOptionLabel,
  };
})();
