# Privacy Policy — DropBot (Video & Audio Downloader)

**Last updated:** December 2026

## 1. Core Principle: 100% Local Processing
**DropBot** is engineered to operate entirely on your device. **We do not collect, transmit, store, or sell any personal data, browsing history, or media URLs to remote developer servers or third parties.**

## 2. Data Processed Strictly Locally
To perform its single purpose (detecting and saving non-DRM web video and audio streams upon explicit user action), the extension processes the following data solely within your browser's local storage and memory:

- **Active tab URL, page title, and detected stream metadata (`.m3u8`, `.mpd`, `.mp4`, `.webm`)**: stored strictly in `chrome.storage.session` (volatile per-tab memory cleared automatically when the tab or browser closes).
- **User preferences and local download counter**: settings (e.g., overlay button toggle, selected engine mode) and a purely local completed-download counter / snooze timestamp for the optional support prompt are stored solely in `chrome.storage.local` on your device.
- **Request headers and session authentication**: used strictly when you manually trigger a download to authenticate segment requests directly against the source website (via temporary, job-scoped `declarativeNetRequest` session rules removed immediately upon job completion or cancellation, or—only if explicitly enabled in local unpacked builds—via the user's local `127.0.0.1` loopback companion, whose temporary cookie files are deleted immediately after each job finishes).
- **Temporary OPFS files** (*Origin Private File System*): used by the in-browser WebAssembly engine to buffer and remux media streams on disk without exhausting RAM, and automatically removed as soon as the final file is handed off to the browser's Downloads bar.
- **Technical diagnostic logs**: kept strictly in local memory (with URL query strings/tokens stripped) and inspectable or clearable anytime in *Settings → Diagnostic Logs*.

## 3. No Tracking, Ads, or Third-Party Scripts
- DropBot contains **no analytics, no telemetry, no tracking cookies, and no advertising SDKs**.
- DropBot makes **no background connections** to developer servers. Network requests are made solely to the media website chosen by the user (and, if configured in local desktop builds, to `http://127.0.0.1:48721` loopback).
- The voluntary **"Support on Ko-fi"** button simply opens `https://ko-fi.com/marco_rocci` in a new browser tab only upon an explicit user click. DropBot never embeds external Ko-fi scripts, widgets, or trackers.

## 4. Chrome Web Store User Data Policy Compliance
The use of information received from Chrome/Chromium extension APIs strictly adheres to the *Chrome Web Store User Data Policy*, including all *Limited Use* requirements.

## 5. Contact
For privacy questions or security reports, please open an *Issue* on the official GitHub repository.
