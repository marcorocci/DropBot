// DOM-free MPEG-DASH (.mpd) manifest parser (works in Service Workers, Web Workers, and Node.js)

const DRM_SCHEME_REGEX = /edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|9a04f079-9840-4286-ab92-e65be0885f95|widevine|playready|cenc/i;

function parseXmlAttrs(tagStr) {
  const attrs = {};
  const re = /([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(tagStr)) !== null) {
    attrs[m[1]] = m[2];
  }
  return attrs;
}

function parseIsoDuration(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?/i);
  if (!m) return 0;
  return (Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60) + Number(m[3] || 0);
}

function qualityTag(nominal) {
  if (nominal >= 2160) return '4K UHD';
  if (nominal >= 1440) return '2K QHD';
  if (nominal >= 1080) return 'Full HD';
  if (nominal >= 720) return 'HD';
  if (nominal >= 480) return 'SD';
  return 'Leggero';
}

export function parseDashManifest(xmlText, baseUrl) {
  const xml = String(xmlText || '');
  const drmProtected = /<ContentProtection\b[^>]*>/i.test(xml) && DRM_SCHEME_REGEX.test(xml);

  const mpdMatch = xml.match(/<MPD\b([^>]*)>/i);
  const mpdAttrs = mpdMatch ? parseXmlAttrs(mpdMatch[1]) : {};
  const duration = parseIsoDuration(mpdAttrs.mediaPresentationDuration);

  const videoReps = [];
  const audioReps = [];
  const adaptationRegex = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  let am;
  let videoIndex = 0;

  while ((am = adaptationRegex.exec(xml)) !== null) {
    const setAttrs = parseXmlAttrs(am[1]);
    const body = am[2];
    const mime = (setAttrs.mimeType || '').toLowerCase();
    const contentType = (setAttrs.contentType || '').toLowerCase();
    const isAudioSet = contentType === 'audio' || mime.startsWith('audio/');
    const isVideoSet = !isAudioSet && (contentType === 'video' || mime.startsWith('video/') || /\bwidth="\d+"/i.test(body));

    if (!isVideoSet && !isAudioSet) continue;

    const repRegex = /<Representation\b([^>]*)(?:\/>|>([\s\S]*?)<\/Representation>)/gi;
    let rm;
    while ((rm = repRegex.exec(body)) !== null) {
      const repAttrs = parseXmlAttrs(rm[1]);
      const repMime = (repAttrs.mimeType || mime).toLowerCase();
      const codecs = repAttrs.codecs || setAttrs.codecs || '';
      const bandwidth = Number.parseInt(repAttrs.bandwidth || '0', 10) || 0;

      if (isAudioSet || repMime.startsWith('audio/')) {
        if (repAttrs.id) {
          audioReps.push({
            id: repAttrs.id,
            codecs,
            bandwidth,
            lang: setAttrs.lang || repAttrs.lang || '',
          });
        }
        continue;
      }

      const width = Number.parseInt(repAttrs.width || setAttrs.width || '0', 10) || 0;
      const height = Number.parseInt(repAttrs.height || setAttrs.height || '0', 10) || 0;
      const nominalHeight = width && height ? (height > width ? width : height) : (height || width);

      videoReps.push({
        id: repAttrs.id || String(videoIndex),
        dashVideoIdx: videoIndex,
        width,
        height,
        nominalHeight,
        bandwidth,
        codecs,
      });
      videoIndex++;
    }
  }

  // Prefer universal AAC (mp4a.40) -> Opus/MP3 over Dolby EC-3/AC-3 for best playback compatibility
  const scoreAudioRep = (a) => {
    const c = String(a.codecs || '');
    let s = 0;
    if (/mp4a\.40|aac/i.test(c)) s += 100_000_000;
    else if (/opus|mp3|vorbis/i.test(c)) s += 50_000_000;
    else if (!/ec-3|ac-3/i.test(c)) s += 20_000_000;
    return s + (a.bandwidth || 0);
  };
  audioReps.sort((a, b) => scoreAudioRep(b) - scoreAudioRep(a));
  const bestAudioId = audioReps[0]?.id || '';

  // Group by nominal resolution tier
  const tierMap = new Map();
  for (const r of videoReps) {
    const key = r.nominalHeight || r.bandwidth || r.dashVideoIdx;
    const prev = tierMap.get(key);
    if (!prev || r.bandwidth > prev.bandwidth) {
      tierMap.set(key, r);
    }
  }

  const sorted = Array.from(tierMap.values()).sort(
    (a, b) => (b.nominalHeight - a.nominalHeight) || (b.bandwidth - a.bandwidth)
  );

  const best = sorted[0] || null;
  const options = [
    {
      id: 'best',
      source: 'manifest',
      streamType: 'dash',
      mode: 'video',
      dashUrl: baseUrl,
      dashVideoIdx: best ? best.dashVideoIdx : 0,
      dashAudioId: bestAudioId,
      nominalHeight: best ? best.nominalHeight : 0,
      duration,
      label: `Migliore qualità${best?.nominalHeight ? ` (${best.nominalHeight}p)` : ''} • MP4 (Video + Audio)`,
      shortLabel: best?.nominalHeight ? `Max (${best.nominalHeight}p) MP4` : 'Max DASH MP4',
    },
  ];

  for (const r of sorted) {
    const dims = r.width && r.height ? `${r.width}×${r.height}` : '';
    const title = r.nominalHeight ? `${r.nominalHeight}p ${qualityTag(r.nominalHeight)}` : 'Stream DASH';
    options.push({
      id: r.nominalHeight ? `tier-${r.nominalHeight}` : `dash-${r.dashVideoIdx}`,
      source: 'manifest',
      streamType: 'dash',
      mode: 'video',
      dashUrl: baseUrl,
      dashVideoIdx: r.dashVideoIdx,
      dashAudioId: bestAudioId,
      nominalHeight: r.nominalHeight,
      width: r.width,
      height: r.height,
      duration,
      label: [title, dims, 'MP4', 'Video + Audio'].filter(Boolean).join(' • '),
      shortLabel: r.nominalHeight ? `${r.nominalHeight}p MP4` : 'DASH MP4',
    });
  }

  options.push(
    {
      id: 'audio-mp3',
      source: 'manifest',
      streamType: 'dash',
      mode: 'audio',
      audioFormat: 'mp3',
      dashUrl: baseUrl,
      dashAudioId: bestAudioId,
      duration,
      label: 'Solo Audio — MP3 (192 kbps)',
      shortLabel: 'Solo Audio MP3',
    },
    {
      id: 'audio-m4a',
      source: 'manifest',
      streamType: 'dash',
      mode: 'audio',
      audioFormat: 'm4a',
      dashUrl: baseUrl,
      dashAudioId: bestAudioId,
      duration,
      label: 'Solo Audio — M4A (AAC)',
      shortLabel: 'Solo Audio M4A',
    }
  );

  // Extract any external <BaseURL>, media="...", or initialization="..." URLs for DNR CDN header rules
  const segmentUrls = new Set();
  const baseUrlRegex = /<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/gi;
  let bm;
  while ((bm = baseUrlRegex.exec(xml)) !== null) {
    const raw = bm[1].trim();
    if (!raw) continue;
    try {
      const abs = new URL(raw, baseUrl).toString();
      if (/^https?:\/\//i.test(abs)) segmentUrls.add(abs);
    } catch {}
  }
  const tplAttrRegex = /\b(?:media|initialization)\s*=\s*"([^"]+)"/gi;
  let tm;
  while ((tm = tplAttrRegex.exec(xml)) !== null) {
    const raw = tm[1].trim().replace(/\$[^$]+\$/g, 'seg');
    if (!raw || raw.startsWith('#')) continue;
    try {
      const abs = new URL(raw, baseUrl).toString();
      if (/^https?:\/\//i.test(abs)) segmentUrls.add(abs);
    } catch {}
  }

  return {
    drmProtected,
    duration,
    representations: sorted,
    segmentUrls: Array.from(segmentUrls),
    options,
  };
}
