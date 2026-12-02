# Chrome Web Store Publishing Guide — DropBot

This document contains **ready-to-paste copy** for the *Chrome Web Store Developer Dashboard*, permission justifications for Google's Privacy review, required graphic asset specs, and the automated Store build checklist.

---

## ⚠️ Pre-Submission Compliance Checklist

Before uploading the `.zip` package to the Chrome Web Store, ensure all 5 policy requirements are satisfied (automated via `npm run build:store`):

1. **No `"key"` field in `manifest.json`**
   - The Chrome Web Store automatically rejects any package containing a `"key"` field in `manifest.json` (Google generates and manages the store signing key on first upload).
2. **Strict YouTube Exclusion Policy (Mandatory on CWS)**
   - Google rejects or suspends any Chrome Web Store extension that downloads from or mentions **YouTube** (`youtube.com` / `youtu.be`).
   - **Never** mention "YouTube" in the store title, summary, description, screenshots, or promotional assets.
   - `npm run build:store` automatically excludes `youtube.com`, `youtu.be`, `youtube-nocookie.com`, and `googlevideo.com` via `exclude_matches` and `STORE_BUILD = true`.
3. **Strict DRM Respect**
   - Clearly state in the listing that DropBot **never bypasses DRM** (Widevine, FairPlay, PlayReady) and notifies the user whenever DRM-protected media is detected.
4. **Minimal Permissions (100% Standalone WASM Store Build)**
   - `npm run build:store` strips optional desktop-only permissions (`nativeMessaging`, `cookies`, `scripting`, `http://127.0.0.1/*`, `http://localhost/*`) so the Chrome Web Store release runs 100% standalone inside the browser with minimal review surface.
5. **Public Privacy Policy URL**
   - Host [PRIVACY.md](../PRIVACY.md) on your public GitHub repository and enter its public URL (e.g., `https://github.com/<your-username>/<your-repo>/blob/main/PRIVACY.md`) in the *Privacy Policy URL* field of the Dashboard.

---

## 1. Store Listing Copy — English (`en`, Primary)

### Extension Name *(max 45 characters — 34 used)*
```text
DropBot — Video & Audio Downloader
```

### Short Summary *(max 132 characters — 125 used)*
```text
Save HLS, DASH & MP4 web streams offline in multiple resolutions with Video+Audio merge or MP3/M4A audio. 100% local in WASM.
```

### Recommended Metadata
- **Category**: `Tools` *(or `Productivity`)*
- **Primary Language**: `English`

### Full Description — Ready to Paste
```text
Detect and save non-DRM web video and audio streams directly to your computer with multi-resolution selection, fast Video + Audio MP4 merging, and Audio-Only extraction (MP3 / M4A) — processed 100% locally inside your browser with zero external servers, zero ads, and zero tracking.

⚡ KEY FEATURES
• Ultra-Fast Built-in WebAssembly Engine (LibAV C-API): remuxes Video + Audio streams into MP4 and converts audio right inside your browser with no external software required.
• Multi-Resolution Picker: parses HLS (.m3u8) and MPEG-DASH (.mpd) manifests so you can choose the exact quality you want (4K, 1440p, 1080p, 720p, 480p, 360p) before downloading.
• Reliable Video + Audio Sync: automatically pairs separate video and audio tracks (CMAF/fMP4 & MPEG-TS) and prioritizes universally playable Stereo AAC audio.
• Audio-Only Extraction: save clean M4A (lossless stream copy) or MP3 (192 kbps) directly from supported streams.
• True Parallel Downloads: download multiple videos and audio tracks at the same time — each job runs inside its own isolated Web Worker with instant cancellation and automatic memory cleanup.
• Zero-RAM Disk Streaming: buffers large HD/4K files safely through the browser's Origin Private File System (OPFS) and delivers finished files directly to the native Downloads bar.
• Pinnable Side Panel: pin DropBot to your browser Side Panel (📌) for live stream detection and real-time progress across tabs.
• Built-in Diagnostic Logs: inspect codecs, engine timings, and phase-by-phase progress directly from the Downloads tab or Settings.

🔒 100% PRIVATE, FREE & LOCAL
• All manifest parsing, standard non-DRM HLS AES-128 decryption, MP4 muxing, and MP3/M4A conversion run locally on your machine.
• No accounts, no subscriptions, no ads, no analytics, and zero data sent to developer servers.
• Strict DRM respect: automatically detects Widevine, FairPlay, and PlayReady DRM streams and clearly informs the user that DRM-protected content cannot be downloaded.

📌 IMPORTANT NOTICE
• In compliance with Chrome Web Store policies, DropBot does not support downloading from YouTube or DRM-protected streaming services.
• Please use this tool responsibly and only download media you own, are licensed to save, or have permission to archive offline.
```

---

## 1B. Scheda Store — Italiano (`it`, Seconda Lingua)

Nella Dashboard del Chrome Web Store, grazie a `_locales/it/messages.json` comparirà automaticamente anche la scheda **Italiano** dove potrai incollare questi testi e caricare gli screenshot italiani da `screenshots/it/`:

### Nome Estensione *(max 45 caratteri — 34 usati)*
```text
DropBot — Video & Audio Downloader
```

### Riepilogo breve *(max 132 caratteri — 122 usati)*
```text
Salva offline flussi video HLS, DASH e MP4 in più risoluzioni con unione Video+Audio o solo MP3/M4A. 100% locale in WASM.
```

### Descrizione Completa (IT) — Pronta da incollare
```text
Rileva e salva direttamente sul tuo computer flussi video e audio web non protetti da DRM, con scelta della risoluzione, unione rapida Video + Audio in MP4 ed estrazione Solo Audio (MP3 / M4A) — elaborato al 100% in locale dentro il browser, senza server esterni, senza pubblicità e senza tracciamento.

⚡ FUNZIONALITÀ PRINCIPALI
• Motore WebAssembly integrato ultra-rapido (LibAV C-API): unisce i flussi Video + Audio in MP4 e converte l'audio direttamente nel browser senza richiedere alcun programma esterno.
• Scelta multi-risoluzione automatica: analizza i manifest HLS (.m3u8) e MPEG-DASH (.mpd) permettendoti di scegliere esattamente la qualità desiderata (4K, 1440p, 1080p, 720p, 480p, 360p) prima di avviare il download.
• Audio sempre sincronizzato: abbina automaticamente le tracce video e audio separate (CMAF/fMP4 e MPEG-TS) dando priorità allo Stereo AAC universale.
• Estrazione Solo Audio: salva rapidamente la traccia audio in formato M4A (copia lossless) oppure MP3 (192 kbps).
• Download multipli in parallelo: scarica più video e tracce audio contemporaneamente — ogni operazione gira in un Web Worker isolato con annullamento immediato e pulizia automatica della memoria.
• Zero saturazione della RAM: utilizza l'Origin Private File System (OPFS) per gestire in streaming su disco anche file HD/4K di grandi dimensioni e consegnarli direttamente nella barra Download del browser.
• Pannello Laterale fisso (Side Panel): fissa DropBot di lato con un clic (📌) per monitorare i flussi rilevati e l'avanzamento in tempo reale mentre navighi.
• Log Diagnostici integrati: consulta codec, tempi del motore e avanzamento fase per fase direttamente dalla scheda Download o dalle Impostazioni.

🔒 100% PRIVATO, GRATUITO E LOCALE
• Parsing dei manifest, decifratura standard HLS AES-128 non-DRM, unione MP4 e conversione MP3/M4A avvengono interamente sul tuo dispositivo.
• Nessun account, nessun abbonamento, nessuna pubblicità, nessuna telemetria e zero dati inviati a server dello sviluppatore.
• Lingua automatica: segue la lingua del browser (Italiano / Inglese con fallback in inglese) con selettore manuale in Impostazioni.
• Rispetto integrale del DRM: rileva automaticamente i flussi protetti da Widevine, FairPlay e PlayReady avvisando chiaramente che i contenuti protetti da DRM non possono essere scaricati.

📌 NOTE IMPORTANTI
• Nel rispetto delle norme del Chrome Web Store, DropBot non supporta il download da YouTube né da piattaforme con contenuti protetti da DRM.
• Utilizza questo strumento in modo responsabile, esclusivamente per contenuti di cui detieni i diritti, di pubblico dominio o per i quali sei autorizzato al salvataggio offline.
```

---

## 2. Privacy Tab — Single Purpose & Permission Justifications

Paste the following texts directly into the **Privacy** tab of the Chrome Web Store Developer Dashboard:

### Single Purpose Description
```text
Detect non-DRM HLS, DASH, and direct HTML5 media streams on the active webpage and allow the user to save them offline in their chosen resolution (MP4) or audio-only format (MP3/M4A) locally inside the browser.
```

### Permission Justifications (`manifest.json` — Store Build)

| Permission | Reviewer Justification (Ready to Paste) |
|---|---|
| `tabs` | Required to identify the active tab's URL and title (for clean automatic filenames) and to associate detected media streams with the tab where they originated. |
| `webRequest` | Required in read-only mode (`onBeforeSendHeaders` / `onHeadersReceived`) to detect HLS (`.m3u8`), DASH (`.mpd`), and direct media stream URLs plus their `Referer`/`Origin` headers on the active tab so the user can pick a resolution to save. |
| `declarativeNetRequest` | Required to add temporary, job-scoped session `modifyHeaders` rules (removed immediately when a download finishes or is canceled) so the extension's Web Worker can fetch HLS/DASH segments with the page's required `Referer`/`Origin` headers. |
| `storage` | Required to store local user preferences (`chrome.storage.local`, e.g., overlay button toggle and local completed-download counter) and volatile per-tab detected stream lists (`chrome.storage.session`). |
| `downloads` | Required to save the final muxed MP4/MP3/M4A file directly into the user's standard browser Downloads folder with a clean filename (`onDeterminingFilename`) and allow revealing the downloaded file. |
| `offscreen` | Required in Manifest V3 to host dedicated Web Workers and create Blob URLs from Origin Private File System (OPFS) output files for in-browser WebAssembly muxing and audio conversion. |
| `unlimitedStorage` | Required so the Origin Private File System (OPFS) can temporarily buffer large HD/4K video streams on disk without hitting small storage quotas or exhausting RAM; temporary files are deleted automatically right after download completion. |
| `sidePanel` | Required to let users pin DropBot in the browser Side Panel for persistent stream monitoring and live download progress while browsing. |
| `host_permissions: <all_urls>` | Required because non-DRM HTML5, HLS, and DASH streams can be hosted on any user-visited website and delivered across third-party CDN domains, requiring read-only stream detection and segment fetching on explicit user action. |

### Remote Code Justification (Manifest V3)
- Select: **"No, I am not using remote code"**
- Reviewer note (for `'wasm-unsafe-eval'` in CSP):
  ```text
  All JavaScript and WebAssembly binaries (extension/wasm/libav-6.5.7.1-h264-aac-mp3.wasm.*) are statically bundled inside the extension package. No remote scripts or remote WebAssembly modules are ever fetched or executed. 'wasm-unsafe-eval' is required strictly to instantiate the locally bundled LGPLv2.1 libav.wasm binary for local media remuxing and audio conversion.
  ```

### Data Usage Certification (Dashboard Checkboxes)
- Confirm that **zero user data is collected, transmitted to external servers, sold, or used for advertising/creditworthiness**, and check all three *Limited Use* compliance certifications.

---

## 3. Required Store Graphic Assets

| Asset | Dimensions | Status |
|---|---|---|
| **Store Icon** | `128 × 128 px` PNG | ✅ Ready: `extension/icons/icon128.png` |
| **Screenshots — English (`en`, max 5)** | `1280 × 800 px` 24-bit PNG (no alpha) | ✅ Ready in `screenshots/en/` (`01`–`05`, regenerated via `npm run screenshots`): upload all 5 to the **English** Store listing tab |
| **Screenshots — Italiano (`it`, max 5)** | `1280 × 800 px` 24-bit PNG (no alpha) | ✅ Ready in `screenshots/it/` (`01`–`05`, regenerated via `npm run screenshots`): upload all 5 to the **Italiano** Store listing tab |
| **Small Promo Tile** *(recommended)* | `440 × 280 px` PNG/JPG | Optional, improves visibility in Store search results |
| **Marquee Promo Tile** *(optional)* | `1400 × 560 px` PNG/JPG | Only required if applying for the *Featured* badge |

---

## 4. Automated Store Package Build

Run from the repository root:

```powershell
npm run build:store
```

[scripts/build-store.js](../scripts/build-store.js) automatically generates (without modifying your local `extension/` folder):
- **`dist/store-unpacked/`** — exact Store build loadable in Chrome/Brave for pre-upload testing;
- **`dist/dropbot-chrome-web-store-v1.0.0.zip`** — RFC-compliant POSIX (`/`) ZIP archive ready for direct upload to the Chrome Web Store, automatically verified for:
  - `"key"` removed from `manifest.json`;
  - minimal 100% WASM permissions (`nativeMessaging`, `cookies`, `scripting`, `127.0.0.1`, `localhost` removed);
  - YouTube domains excluded from `content_scripts`, sniffer, and downloads (`STORE_BUILD = true`);
  - companion-only UI sections automatically hidden;
  - valid syntax verified across all bundled JS/MJS files before zipping.
