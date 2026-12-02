<p align="center">
  <img src="extension/icons/icon128.png" alt="DropBot Icon" width="96" height="96" />
</p>

<h1 align="center">DropBot — Video & Audio Downloader</h1>

<p align="center">
  <strong>Dual-engine Chromium / Brave Manifest V3 extension for saving non-DRM web video and audio streams offline — powered by a fast direct LibAV C-API WebAssembly engine, true parallel downloads, and an optional on-demand Native Messaging companion.</strong>
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/Version-1.0.0-10b981?style=flat-square" />
  <img alt="Manifest V3" src="https://img.shields.io/badge/Manifest-V3-10b981?style=flat-square" />
  <img alt="WASM LibAV" src="https://img.shields.io/badge/WASM-libav.js%20C--API-8b5cf6?style=flat-square" />
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Companion-Node.js%2020%2B-339933?style=flat-square" />
  <img alt="Privacy" src="https://img.shields.io/badge/Privacy-100%25%20Local-0ea5e9?style=flat-square" />
  <img alt="Tests" src="https://img.shields.io/badge/E2E%20Tests-20%2F20%20passing-10b981?style=flat-square" />
  <a href="https://ko-fi.com/marco_rocci"><img alt="Support on Ko-fi" src="https://img.shields.io/badge/Ko--fi-Buy%20me%20a%20coffee-ff5e5b?style=flat-square&logo=ko-fi&logoColor=white" /></a>
</p>

---

## Overview

**DropBot** is an open-source extension built for **Chrome, Brave**, and Chromium-based browsers that lets you detect and save non-DRM web video and audio streams locally — with multi-resolution selection, reliable **Video + Audio** MP4 merging, and **Audio-Only (MP3 / M4A)** extraction.

Its architecture combines **two complementary engines** without ever requiring manual background scripts:

1. **100% In-Browser Standalone Engine (WASM + OPFS + Multi-Worker)** — works immediately with zero external software installed:
   - Detects and downloads **HLS (`.m3u8` / CMAF fMP4 / MPEG-TS)**, **MPEG-DASH (`.mpd`)**, and direct **MP4 / WebM / M4A / MP3** streams.
   - **Direct LibAV C-API Fast Path**: uses `ff_init_demuxer_file`, `ff_init_muxer`, `ff_read_frame_multi`, `ff_write_multi`, and direct `libmp3lame` encoding — up to **~47× faster** MP4 remuxing and **~21× faster** MP3 192 kbps transcoding compared to the Asyncify CLI `ffmpeg_main` path.
   - **True Multi-Core Parallel Downloads**: every WASM download runs inside its own isolated **Dedicated Web Worker** with immediate WASM heap cleanup (`worker.terminate()`) on finish/cancel. Separate HLS video and audio tracks are also fetched in parallel.
   - **Zero RAM Exhaustion**: streams segments directly to disk through the browser's **Origin Private File System (OPFS)** (`FileSystemSyncAccessHandle`) and delivers finished files to the native browser Downloads bar.
   - **Complex Stream Handling**: prefers universally playable Stereo AAC (`mp4a.40.2`) over Dolby `ec-3`, performs two-pass `#EXT-X-MEDIA:TYPE=AUDIO` master parsing, decrypts standard non-DRM **HLS `AES-128`** via WebCrypto, strips disguised **PNG** headers prepended to segments, and applies job-scoped `declarativeNetRequest` `Referer`/`Origin`/`Authorization`/`Cookie` headers.
2. **Optional On-Demand Native Companion (`Native Messaging` + `yt-dlp` + `FFmpeg`, Windows)**:
   - Automatically woken on demand by the browser via `chrome.runtime.sendNativeMessage` only when needed, and shuts down automatically after **10 minutes idle** (`--auto-idle`).
   - Supports 1,800+ web extractors via `yt-dlp` and delivers completed files directly into the browser's Downloads bar using one-time tokens on `127.0.0.1` protected by strict `Origin` anti-CSRF checks.

---

## Key Features

| Feature | Details |
|---|---|
| **Multi-Resolution Picker** | Choose 4K / 1440p / 1080p / 720p / 540p / 480p / 360p directly from parsed HLS/DASH manifests or Companion probes |
| **Guaranteed Video + Audio** | Distinguishes master vs child variant playlists, pairs separate audio tracks automatically, and performs lossless MP4 stream-copy remuxing |
| **Audio-Only Extraction** | Lossless **M4A (AAC stream copy)** or **MP3 (192 kbps)** extraction |
| **Simultaneous Downloads** | Download multiple videos and audio tracks at the same time (isolated WASM Workers + independent Companion processes) |
| **Live Progress & Side Panel** | Real per-phase percentages, elapsed/total duration, speed (`MB/s` or `x`), animated progress bars, and a pinnable **Side Panel (`📌`)** synced to your active tab |
| **Built-in Diagnostic Logs** | One-click **`📄 Log`** toggle on every job plus a copyable **`Diagnostic Logs`** panel in *Settings* |
| **Smart Naming** | Automatically cleans page titles into safe, readable filenames |
| **Strict DRM Respect** | Automatically detects **Widevine / FairPlay / PlayReady** DRM and clearly alerts the user (never bypasses DRM) |

---

## Architecture

```text
Web Page (DOM + fetch/XHR/webRequest)
        │
        ▼
┌──────────────────────────────────────────────────────────┐
│  Extension Service Worker (extension/background.js)      │
│  • Manifest Inspector (HLS / DASH + child suppression)   │
│  • DNR Header Injector (job-scoped session rules)        │
│  • Dual-Engine Router (Auto / WASM-Only / Companion)     │
└───────────────┬──────────────────────────┬───────────────┘
                │                          │
                ▼                          ▼
┌──────────────────────────────┐  ┌─────────────────────────────────┐
│  100% Browser Engine (WASM)  │  │  Optional Companion (Windows)   │
│  Offscreen Document          │  │  Native Messaging Auto-Wake     │
│   ├─ Worker #1 (Job A) ──┐   │  │   ├─ HTTP 127.0.0.1:48721       │
│   ├─ Worker #2 (Job B) ──┼─► │  │   ├─ Origin Anti-CSRF guard     │
│   └─ Worker #N (Job N) ──┘   │  │   ├─ yt-dlp + native FFmpeg     │
│  libav.wasm C-API + OPFS     │  │   └─ Auto-idle shutdown (10m)   │
└───────────────┬──────────────┘  └────────────────┬────────────────┘
                └──────────────┬───────────────────┘
                               ▼
                 Native Browser Downloads Bar
```

---

## Quick Start

### Option A — Browser-Only (100% WASM, zero external software)

Ideal for any site streaming non-DRM **HLS (`.m3u8`)**, **DASH (`.mpd`)**, or direct **MP4/WebM** files:

1. Clone or download this repository.
2. Open Chrome or Brave and navigate to **`chrome://extensions`** (or **`brave://extensions`**).
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the `extension/` folder.
5. *(Optional)* Open the extension popup → **Settings → Download Engine** and choose **100% Browser-Only (WASM)**.

### Option B — Full Dual-Engine (Windows: Native Messaging + `yt-dlp` + `FFmpeg`)

**Prerequisites**: [Node.js 20+](https://nodejs.org/) and [FFmpeg](https://ffmpeg.org/) available in your `PATH` (or in `C:\ffmpeg\bin`).

1. Run the one-time setup from the repository root:
   ```powershell
   npm run setup
   ```
   This downloads `yt-dlp.exe` into `companion/bin/`, verifies the deterministic extension ID, and registers the **Native Messaging Host** in the Windows user registry (`HKCU`) for Brave and Chrome.
2. Load the `extension/` folder via `brave://extensions` or `chrome://extensions` (*Developer mode → Load unpacked*).
3. **No manual script startup needed**: the browser wakes the local companion on demand and stops it automatically after 10 minutes idle.

#### Uninstalling the Native Messaging Host
To remove the Windows Registry entry:
```powershell
.\disinstalla-native-host.bat
```
*(or run `node companion/setup.js --uninstall-native`)*

---

## Project Structure

```text
.
├── .github/
│   └── FUNDING.yml              # Native GitHub Sponsor button (Ko-fi)
├── extension/                   # Chromium Manifest V3 extension
│   ├── _locales/                # Manifest V3 localization (en default, it)
│   ├── manifest.json            # Permissions, default_locale, CSP wasm-unsafe-eval, Side Panel
│   ├── i18n.js                  # Auto browser language (en fallback / it) + live Settings switcher
│   ├── background.js            # Service Worker, sniffer, DNR, dual-engine router
│   ├── content.js               # Shadow DOM hover overlay & DRM detection
│   ├── injected-main.js         # MAIN-world fetch/XHR stream sniffer
│   ├── popup.html / .css / .js  # Popup + Side Panel UI + Diagnostic Logs
│   ├── lib/
│   │   ├── buildConfig.mjs      # Local vs Chrome Web Store runtime flags
│   │   ├── hlsParser.mjs        # HLS master/media parser (AAC vs EC-3, AES-128, MAP)
│   │   ├── dashParser.mjs       # DOM-free MPEG-DASH (.mpd) parser
│   │   ├── segmentProcessor.mjs # WebCrypto AES-128 decryption + fake PNG stripping
│   │   ├── smartNaming.mjs      # Intelligent filename sanitization
│   │   ├── supportLogic.mjs     # Local milestone & anti-spam cooldown logic for Ko-fi
│   │   └── wasmMuxer.mjs        # LibAV C-API engine (MP4/M4A/MP3) + FFmpeg CLI fallback
│   ├── offscreen/               # Offscreen Document + Dedicated Web Worker pool (OPFS)
│   ├── wasm/                    # Bundled libav.js WebAssembly binaries (LGPLv2.1)
│   └── icons/                   # 16 / 32 / 48 / 128 px PNG icons
├── companion/                   # Optional local Node.js companion (Native Messaging + HTTP)
│   ├── server.js                # Loopback 127.0.0.1 server with Origin CSRF guard
│   ├── jobManager.js            # Parallel yt-dlp / FFmpeg process manager
│   ├── native-host.js           # Native Messaging stdio bridge for auto-wake
│   ├── nativeSetup.js           # Windows Registry installer / uninstaller
│   ├── binaries.js              # Cached binary resolution (yt-dlp / FFmpeg / Node)
│   └── setup.js                 # One-shot setup CLI (`npm run setup`)
├── scripts/
│   ├── generate-icons.js        # Analytical SDF vector PNG icon generator
│   ├── generate-screenshots.js  # Chrome Web Store 1280x800 24-bit PNG screenshot generator
│   ├── build-store.js           # Chrome Web Store compliant ZIP builder
│   └── test-e2e.js              # Automated 20-test end-to-end suite
├── screenshots/                 # Localized Chrome Web Store screenshots (en/ & it/, 1280x800, 24-bit PNG)
├── docs/
│   └── CHROME_WEB_STORE.md      # Store listing copy, permission justifications & policy checklist
├── PRIVACY.md                   # Public 100% local privacy policy
└── package.json
```

---

## Development & Testing

```powershell
npm run icons        # Regenerate 16/32/48/128 px PNG icons via scripts/generate-icons.js
npm run screenshots  # Regenerate the localized EN + IT Chrome Web Store 1280x800 24-bit PNGs in screenshots/
npm run setup        # Download yt-dlp.exe and register the Windows Native Messaging Host
npm run build:store  # Build a clean Chrome Web Store ZIP in dist/ (standalone WASM, no YouTube)
npm test             # Run the full 20-test End-to-End verification suite
```

The `npm test` suite automatically verifies:
- Manifest V3 structure, bundled WASM binaries, icons, and syntax across all JS/MJS files;
- Native Messaging stdio framing, auto-wake, and `Origin` anti-CSRF enforcement;
- HLS `AES-128` decryption, disguised PNG header stripping, CMAF fMP4, MPEG-DASH `.mpd`, bottom-placed `#EXT-X-MEDIA` audio tracks, Stereo AAC priority over Dolby `ec-3`, Audio-Only MP3/M4A, native browser download handoff, immediate cancellation, async LibAV C-API fast-path performance, **5 simultaneous parallel downloads** (3 WASM + 2 Companion), and voluntary support milestone cooldowns.

---

## Privacy, Security & DRM Compliance

- **100% Local — Zero Telemetry**: DropBot never sends browsing history, media URLs, or user data to developer servers or third-party analytics. All processing happens locally inside your browser (or on loopback `127.0.0.1` if you opt into the local companion). See [PRIVACY.md](PRIVACY.md).
- **No DRM Circumvention**: Streams protected with Widevine, FairPlay, or PlayReady are detected and never decrypted or downloaded.
- **Responsible Use**: Use DropBot only for content you own, public-domain media, or streams whose terms of service permit offline saving.

---

## ☕ Support the Project

DropBot is **100% free, local, ad-free, tracker-free, and subscription-free**.
If it saves you time, you can support ongoing independent development by buying me a coffee on Ko-fi:

<p>
  <a href="https://ko-fi.com/marco_rocci">
    <img alt="Support DropBot on Ko-fi" src="https://img.shields.io/badge/Ko--fi-Buy%20me%20a%20coffee-ff5e5b?style=for-the-badge&logo=ko-fi&logoColor=white" />
  </a>
</p>

---

## Licenses & Attributions

- This project's source code is distributed under the license chosen by the maintainer (e.g. **MIT** — add a `LICENSE` file before publishing publicly).
- The bundled WebAssembly binaries in `extension/wasm/libav-6.5.7.1-h264-aac-mp3.wasm.*` are distributed under **LGPL v2.1** ([libav.js](https://github.com/Yahweasel/libav.js) / [FFmpeg](https://ffmpeg.org/)).
- The optional local companion relies on [yt-dlp](https://github.com/yt-dlp/yt-dlp) (Unlicense) and [FFmpeg](https://ffmpeg.org/) (LGPL/GPL), installed locally on the user's machine and not bundled in this repository.
