'use strict';

function formatBytes(bytes) {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return null;
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `~${val >= 100 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

function formatDuration(seconds) {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function qualityTagForHeight(nominal) {
  if (nominal >= 2160) return '4K UHD';
  if (nominal >= 1440) return '2K QHD';
  if (nominal >= 1080) return 'Full HD';
  if (nominal >= 720) return 'HD';
  if (nominal >= 480) return 'SD';
  return 'Leggero';
}

function estimateFormatSize(fmt, duration) {
  if (fmt.filesize && fmt.filesize > 0) return fmt.filesize;
  if (fmt.filesize_approx && fmt.filesize_approx > 0) return fmt.filesize_approx;
  const bitrateKbps = fmt.tbr || fmt.vbr || fmt.abr || 0;
  if (bitrateKbps > 0 && duration && duration > 0) {
    return Math.round((bitrateKbps * 1000 / 8) * duration);
  }
  return 0;
}

function isAudioOnlyFormat(f) {
  if (!f) return false;
  if (f.vcodec === 'none' && f.acodec && f.acodec !== 'none') return true;
  if (f.resolution === 'audio only') return true;
  return false;
}

function isVideoCapableFormat(f) {
  if (!f || !f.format_id) return false;
  if (f.vcodec === 'none' || f.resolution === 'audio only') return false;
  if (f.ext === 'mhtml' || f.protocol === 'mhtml') return false; // storyboard thumbnails
  if (f.vcodec && f.vcodec !== 'none') return true;
  if ((f.height && f.height > 0) || (f.width && f.width > 0)) return true;
  return false;
}

function scoreVideoCandidate(f) {
  let score = 0;
  const vc = String(f.vcodec || '').toLowerCase();
  const ext = String(f.ext || '').toLowerCase();
  // Prefer widely compatible H.264/AVC for universal Windows/mobile playback
  if (vc.includes('avc1') || vc.includes('h264')) score += 40;
  else if (vc.includes('hev1') || vc.includes('hvc1') || vc.includes('h265')) score += 20;
  else if (vc.includes('vp9')) score += 15;
  else if (vc.includes('av01')) score += 10;

  if (ext === 'mp4') score += 25;
  else if (ext === 'webm') score += 10;

  if (f.acodec && f.acodec !== 'none') score += 12;
  if (f.fps && f.fps >= 50) score += 8;
  score += Math.min(30, (f.tbr || f.vbr || 0) / 500);
  return score;
}

function computeNominalResolution(w, h) {
  const width = Number(w) || 0;
  const height = Number(h) || 0;
  if (width > 0 && height > 0) {
    // Portrait / vertical video (e.g. 1080x1920 Shorts/TikTok/Reels) -> 1080p
    return height > width ? width : height;
  }
  return height || width || 0;
}

function buildAudioOnlyOptions(bestAudioSize) {
  const mp3SizeStr = formatBytes(bestAudioSize);
  return [
    {
      id: 'audio-mp3',
      mode: 'audio',
      audioFormat: 'mp3',
      selector: 'bestaudio/best',
      label: `Solo Audio — MP3 (320 kbps)${mp3SizeStr ? ` • ${mp3SizeStr}` : ''}`,
      shortLabel: 'Solo Audio MP3',
      nominalHeight: 0,
      hasAudio: true,
    },
    {
      id: 'audio-m4a',
      mode: 'audio',
      audioFormat: 'm4a',
      selector: 'bestaudio[ext=m4a]/bestaudio/best',
      label: `Solo Audio — M4A (AAC originale)${mp3SizeStr ? ` • ${mp3SizeStr}` : ''}`,
      shortLabel: 'Solo Audio M4A',
      nominalHeight: 0,
      hasAudio: true,
    },
  ];
}

function normalizeSingleVideo(rawInfo, sourceUrl) {
  const duration = Number(rawInfo.duration) || 0;
  const formats = Array.isArray(rawInfo.formats) ? rawInfo.formats : [];

  const audioOnlyFormats = formats.filter(isAudioOnlyFormat);
  const hasSeparateAudio = audioOnlyFormats.length > 0;

  let bestAudioSize = 0;
  for (const af of audioOnlyFormats) {
    const est = estimateFormatSize(af, duration);
    if (est > bestAudioSize) bestAudioSize = est;
  }

  const videoFormats = formats.filter(isVideoCapableFormat);
  const tierMap = new Map();

  for (const f of videoFormats) {
    const w = Number(f.width) || 0;
    const h = Number(f.height) || 0;
    let nominal = computeNominalResolution(w, h);
    if (!nominal && typeof f.format_note === 'string') {
      const m = f.format_note.match(/(\d{3,4})p/i);
      if (m) nominal = Number(m[1]);
    }
    if (!nominal) continue;

    // Group very close heights (e.g. 1078 and 1080 -> 1080)
    let bucket = nominal;
    const standardTiers = [2160, 1440, 1080, 720, 540, 480, 360, 240, 144];
    for (const std of standardTiers) {
      if (Math.abs(nominal - std) <= 12) {
        bucket = std;
        break;
      }
    }

    const score = scoreVideoCandidate(f);
    const existing = tierMap.get(bucket);
    if (!existing || score > existing.score) {
      tierMap.set(bucket, { format: f, score, nominal: bucket, width: w, height: h });
    }
  }

  const sortedTiers = Array.from(tierMap.values()).sort((a, b) => b.nominal - a.nominal);

  const options = [];
  const topTier = sortedTiers[0];
  const topResHint = topTier ? ` (${topTier.nominal}p)` : '';

  options.push({
    id: 'best',
    mode: 'video',
    selector: 'bestvideo+bestaudio[ext=m4a]/bestvideo+bestaudio/best',
    label: `Migliore qualità disponibile${topResHint} • MP4 (Video + Audio)`,
    shortLabel: topTier ? `Max (${topTier.nominal}p) MP4` : 'Max MP4',
    nominalHeight: topTier ? topTier.nominal : 9999,
    width: topTier ? topTier.width : (Number(rawInfo.width) || 0),
    height: topTier ? topTier.height : (Number(rawInfo.height) || 0),
    hasAudio: true,
  });

  for (const tier of sortedTiers) {
    const f = tier.format;
    const fid = String(f.format_id);
    const fps = f.fps && f.fps >= 48 ? Math.round(f.fps) : null;
    const isVideoOnly = f.acodec === 'none' || (!f.acodec && hasSeparateAudio);
    const estVideo = estimateFormatSize(f, duration);
    const estTotal = estVideo + (isVideoOnly ? bestAudioSize : 0);
    const sizeText = formatBytes(estTotal);
    const dimsText = tier.width && tier.height ? `${tier.width}×${tier.height}` : '';
    const tag = qualityTagForHeight(tier.nominal);

    const selector = isVideoOnly
      ? `${fid}+bestaudio[ext=m4a]/${fid}+bestaudio/${fid}`
      : `${fid}/best[height<=${tier.height || tier.nominal}]`;

    const parts = [
      `${tier.nominal}p${fps ? fps : ''} ${tag}`,
      dimsText,
      'MP4',
      sizeText,
      'Video + Audio',
    ].filter(Boolean);

    options.push({
      id: `tier-${tier.nominal}`,
      formatId: fid,
      mode: 'video',
      selector,
      label: parts.join(' • '),
      shortLabel: `${tier.nominal}p${fps ? fps : ''} MP4`,
      nominalHeight: tier.nominal,
      width: tier.width,
      height: tier.height,
      fps: fps || (f.fps ? Math.round(f.fps) : null),
      estimatedBytes: estTotal,
      hasAudio: true,
    });
  }

  // Fallback if formats list had no dimensions at all, but top-level dimensions exist
  if (sortedTiers.length === 0 && (rawInfo.width || rawInfo.height)) {
    const nominal = computeNominalResolution(rawInfo.width, rawInfo.height);
    if (nominal > 0) {
      const tag = qualityTagForHeight(nominal);
      const dimsText = rawInfo.width && rawInfo.height ? `${rawInfo.width}×${rawInfo.height}` : '';
      options.push({
        id: `tier-${nominal}`,
        mode: 'video',
        selector: 'bestvideo+bestaudio[ext=m4a]/bestvideo+bestaudio/best',
        label: [`${nominal}p ${tag}`, dimsText, 'MP4', 'Video + Audio'].filter(Boolean).join(' • '),
        shortLabel: `${nominal}p MP4`,
        nominalHeight: nominal,
        width: Number(rawInfo.width) || 0,
        height: Number(rawInfo.height) || 0,
        hasAudio: true,
      });
    }
  }

  options.push(...buildAudioOnlyOptions(bestAudioSize));

  let thumbnail = rawInfo.thumbnail || null;
  if (!thumbnail && Array.isArray(rawInfo.thumbnails) && rawInfo.thumbnails.length > 0) {
    thumbnail = rawInfo.thumbnails[rawInfo.thumbnails.length - 1].url || null;
  }

  return {
    id: String(rawInfo.id || 'video'),
    title: String(rawInfo.title || rawInfo.fulltitle || 'Video').trim(),
    thumbnail,
    duration,
    durationText: formatDuration(duration),
    uploader: rawInfo.uploader || rawInfo.channel || rawInfo.extractor_key || '',
    webpageUrl: rawInfo.webpage_url || sourceUrl,
    sourceUrl: rawInfo.original_url || sourceUrl,
    extractor: rawInfo.extractor_key || rawInfo.extractor || 'generic',
    isLive: Boolean(rawInfo.is_live),
    options,
  };
}

function normalizeProbeResult(rawInfo, sourceUrl) {
  if (!rawInfo || typeof rawInfo !== 'object') {
    return { videos: [] };
  }

  if (rawInfo._type === 'playlist' && Array.isArray(rawInfo.entries)) {
    const validEntries = rawInfo.entries
      .filter((e) => e && typeof e === 'object' && (e.formats || e.url || e.webpage_url))
      .slice(0, 10);

    if (validEntries.length > 0) {
      return {
        videos: validEntries.map((entry) =>
          normalizeSingleVideo(entry, entry.webpage_url || entry.url || sourceUrl)
        ),
      };
    }
  }

  return {
    videos: [normalizeSingleVideo(rawInfo, sourceUrl)],
  };
}

function normalizeFfprobeResult(probeJson, sourceUrl, fallbackTitle) {
  const streams = Array.isArray(probeJson?.streams) ? probeJson.streams : [];
  const fmt = probeJson?.format || {};

  const videoStreams = streams.filter((s) => s.codec_type === 'video');
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  const duration = Number(fmt.duration) || 0;
  const size = Number(fmt.size) || 0;

  let bestW = 0;
  let bestH = 0;
  for (const vs of videoStreams) {
    const w = Number(vs.width) || 0;
    const h = Number(vs.height) || 0;
    if (w * h > bestW * bestH) {
      bestW = w;
      bestH = h;
    }
  }

  const nominal = computeNominalResolution(bestW, bestH);
  const dims = bestW && bestH ? `${bestW}×${bestH}` : '';
  const sizeStr = formatBytes(size);
  const audioNote = audioStreams.length > 0 ? 'Video + Audio' : 'Video';

  const options = [
    {
      id: 'best',
      mode: 'video',
      selector: 'bestvideo+bestaudio[ext=m4a]/bestvideo+bestaudio/best',
      useFfprobeFallback: true,
      label: [
        nominal ? `${nominal}p ${qualityTagForHeight(nominal)}` : 'Qualità originale',
        dims,
        'MP4',
        sizeStr,
        audioNote,
      ]
        .filter(Boolean)
        .join(' • '),
      shortLabel: nominal ? `${nominal}p MP4` : 'MP4 Originale',
      nominalHeight: nominal,
      width: bestW,
      height: bestH,
      hasAudio: audioStreams.length > 0,
    },
    {
      id: 'audio-mp3',
      mode: 'audio',
      audioFormat: 'mp3',
      selector: 'bestaudio/best',
      useFfprobeFallback: true,
      label: 'Solo Audio — MP3 (320 kbps)',
      shortLabel: 'Solo Audio MP3',
      nominalHeight: 0,
      hasAudio: true,
    },
    {
      id: 'audio-m4a',
      mode: 'audio',
      audioFormat: 'm4a',
      selector: 'bestaudio/best',
      useFfprobeFallback: true,
      label: 'Solo Audio — M4A (AAC)',
      shortLabel: 'Solo Audio M4A',
      nominalHeight: 0,
      hasAudio: true,
    },
  ];

  let title = fallbackTitle || '';
  if (!title) {
    try {
      const u = new URL(sourceUrl);
      const base = u.pathname.split('/').filter(Boolean).pop() || 'Video';
      title = decodeURIComponent(base).replace(/\.[^.]+$/, '');
    } catch {
      title = 'Video';
    }
  }

  return {
    videos: [
      {
        id: 'ffprobe-stream',
        title,
        thumbnail: null,
        duration,
        durationText: formatDuration(duration),
        uploader: '',
        webpageUrl: sourceUrl,
        sourceUrl,
        extractor: 'ffprobe',
        isLive: false,
        options,
      },
    ],
  };
}

module.exports = {
  normalizeProbeResult,
  normalizeFfprobeResult,
  formatBytes,
  formatDuration,
  computeNominalResolution,
};
