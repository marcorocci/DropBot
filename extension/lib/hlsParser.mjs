// Pure ES module HLS (.m3u8) Master & Media playlist parser (Worker & Node compatible)

const WIDEVINE_KEYFORMAT = 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed';

function parseAttributeList(str) {
  const attrs = {};
  if (!str) return attrs;
  const regex = /([A-Za-z0-9_-]+)\s*=\s*("([^"]*)"|([^,]*))/g;
  let m;
  while ((m = regex.exec(str)) !== null) {
    attrs[m[1].toUpperCase()] = m[3] !== undefined ? m[3] : m[4].trim();
  }
  return attrs;
}

function isDolbyAudioTrack(track) {
  const sig = `${track?.groupId || ''} ${track?.name || ''} ${track?.channels || ''} ${track?.url || ''}`;
  if (/ec-?3|eac-?3|ac-?3|atmos|joc/i.test(sig)) return true;
  const chNum = Number.parseInt(String(track?.channels || ''), 10);
  return Number.isFinite(chNum) && chNum > 2;
}

function pickBestAudioTrack(tracks) {
  const withUrl = (tracks || []).filter((t) => Boolean(t && t.url));
  if (withUrl.length === 0) return null;
  const nonDolby = withUrl.filter((t) => !isDolbyAudioTrack(t));
  const pool = nonDolby.length > 0 ? nonDolby : withUrl;
  return (
    pool.find((t) => t.isDefault) ||
    pool.find((t) => t.autoSelect) ||
    pool[0]
  );
}

function findGroupTracks(audioGroups, groupId) {
  if (!groupId) return null;
  if (audioGroups.has(groupId)) return audioGroups.get(groupId);
  const lower = groupId.toLowerCase();
  for (const [k, v] of audioGroups.entries()) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function scoreVariant(v) {
  const codecs = String(v.codecs || '');
  const hasPlayableAudioCodec = /\b(mp4a|aac|mp3|opus|vorbis)\b/i.test(codecs);
  const hasDolbyOnlyCodec = /\b(ec-3|ac-3)\b/i.test(codecs) && !hasPlayableAudioCodec;
  const hasH264 = /\bavc1\b/i.test(codecs);
  const isDolbyVisionOrPq = v.videoRange === 'PQ' || /\b(dvh1|dvhe)\b/i.test(codecs);
  const hasAnyAudio = Boolean(v.audioUrl) || hasPlayableAudioCodec;

  let score = 0;
  if (hasAnyAudio) score += 100_000_000_000;
  if (!hasDolbyOnlyCodec && !v.hasUnsupportedAudio) score += 50_000_000_000;
  if (!isDolbyVisionOrPq) score += 20_000_000_000;
  if (hasH264) score += 10_000_000_000;
  score += Math.min(9_000_000_000, v.bandwidth || 0);
  return score;
}

function parseByteRange(raw, prevOffset) {
  if (!raw) return null;
  const [lenStr, offStr] = raw.split('@');
  const length = Number.parseInt(lenStr, 10);
  if (!Number.isFinite(length) || length <= 0) return null;
  const offset = offStr !== undefined ? Number.parseInt(offStr, 10) : prevOffset;
  return { offset: Number.isFinite(offset) ? offset : 0, length };
}

function resolveUri(uri, baseUrl) {
  if (!uri) return '';
  try {
    return new URL(uri, baseUrl).toString();
  } catch {
    return uri;
  }
}

function qualityTag(nominal) {
  if (nominal >= 2160) return '4K UHD';
  if (nominal >= 1440) return '2K QHD';
  if (nominal >= 1080) return 'Full HD';
  if (nominal >= 720) return 'HD';
  if (nominal >= 480) return 'SD';
  return 'Leggero';
}

function computeNominal(w, h) {
  if (w > 0 && h > 0) return h > w ? w : h;
  return h || w || 0;
}

function formatSizeApprox(bytes) {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let idx = 0;
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024;
    idx++;
  }
  return `~${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[idx]}`;
}

export function parseHlsPlaylist(text, baseUrl) {
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');

  let drmProtected = false;
  const audioGroups = new Map(); // groupId -> [{ name, language, isDefault, autoSelect, url }]
  const variants = [];
  const segments = [];

  let isMaster = false;
  let mediaSequence = 0;
  let hasEndList = false;
  let totalDuration = 0;

  let pendingStreamInf = null;
  let pendingDuration = null;
  let pendingByteRange = null;
  let lastByteRangeEnd = 0;
  let currentKey = null;
  let currentMap = null;
  let segIndex = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const attrs = parseAttributeList(line.slice(line.indexOf(':') + 1));
      const method = (attrs.METHOD || '').toUpperCase();
      const keyFormat = (attrs.KEYFORMAT || '').toLowerCase();

      if (
        keyFormat === WIDEVINE_KEYFORMAT ||
        keyFormat.includes('streamingkeydelivery') ||
        keyFormat.includes('playready') ||
        method === 'SAMPLE-AES-CTR' ||
        method === 'SAMPLE-AES-CENC'
      ) {
        drmProtected = true;
      } else if (method === 'NONE') {
        currentKey = null;
      } else if (method === 'AES-128' && attrs.URI) {
        currentKey = {
          method: 'AES-128',
          url: resolveUri(attrs.URI, baseUrl),
          iv: attrs.IV || null,
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MEDIA:'.length));
      if ((attrs.TYPE || '').toUpperCase() === 'AUDIO') {
        const groupId = attrs['GROUP-ID'] || 'default';
        if (!audioGroups.has(groupId)) audioGroups.set(groupId, []);
        audioGroups.get(groupId).push({
          groupId,
          name: attrs.NAME || 'Audio',
          language: attrs.LANGUAGE || '',
          assocLanguage: attrs['ASSOC-LANGUAGE'] || '',
          channels: attrs.CHANNELS || '',
          isDefault: /^YES$/i.test(attrs.DEFAULT || ''),
          autoSelect: /^YES$/i.test(attrs.AUTOSELECT || ''),
          url: attrs.URI ? resolveUri(attrs.URI, baseUrl) : '',
        });
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      isMaster = true;
      const attrs = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
      let width = 0;
      let height = 0;
      if (attrs.RESOLUTION) {
        const parts = attrs.RESOLUTION.toLowerCase().split('x');
        width = Number.parseInt(parts[0], 10) || 0;
        height = Number.parseInt(parts[1], 10) || 0;
      }
      pendingStreamInf = {
        bandwidth: Number.parseInt(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0,
        width,
        height,
        fps: Number.parseFloat(attrs['FRAME-RATE'] || '0') || 0,
        codecs: attrs.CODECS || '',
        audioGroup: attrs.AUDIO || '',
        videoRange: (attrs['VIDEO-RANGE'] || '').toUpperCase(),
      };
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const seq = Number.parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10);
      if (Number.isFinite(seq)) mediaSequence = seq;
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        const mapRange = parseByteRange(attrs.BYTERANGE, 0);
        if (mapRange) {
          lastByteRangeEnd = mapRange.offset + mapRange.length;
        }
        currentMap = {
          url: resolveUri(attrs.URI, baseUrl),
          byteRange: mapRange,
          key: currentKey ? { ...currentKey } : null,
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const br = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), lastByteRangeEnd);
      if (br) {
        pendingByteRange = br;
        lastByteRangeEnd = br.offset + br.length;
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const durStr = line.slice('#EXTINF:'.length).split(',')[0];
      pendingDuration = Number.parseFloat(durStr) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-ENDLIST')) {
      hasEndList = true;
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    // URI line
    const resolved = resolveUri(line, baseUrl);
    if (pendingStreamInf) {
      // Defer audioGroup lookup until AFTER the full playlist is parsed (EXT-X-MEDIA often appears at bottom!)
      variants.push({
        ...pendingStreamInf,
        url: resolved,
        audioUrl: '',
        hasUnsupportedAudio: false,
        nominalHeight: computeNominal(pendingStreamInf.width, pendingStreamInf.height),
      });
      pendingStreamInf = null;
    } else if (pendingDuration !== null) {
      totalDuration += pendingDuration;
      segments.push({
        url: resolved,
        duration: pendingDuration,
        sequence: mediaSequence + segIndex,
        byteRange: pendingByteRange,
        map: currentMap ? { ...currentMap } : null,
        key: currentKey ? { ...currentKey } : null,
      });
      segIndex++;
      pendingDuration = null;
      pendingByteRange = null;
    }
  }

  if (isMaster) {
    // Phase 2: resolve #EXT-X-MEDIA:TYPE=AUDIO for every variant now that all tags are parsed
    const allAudioTracks = [];
    for (const tracks of audioGroups.values()) {
      for (const t of tracks) {
        if (t.url) allAudioTracks.push(t);
      }
    }
    const globalBestAudio = pickBestAudioTrack(allAudioTracks);
    const globalBestNonDolbyAudio = pickBestAudioTrack(allAudioTracks.filter((t) => !isDolbyAudioTrack(t)));
    const anyVariantSpecifiesAudioGroup = variants.some((v) => Boolean(v.audioGroup));

    for (const v of variants) {
      const codecs = String(v.codecs || '');
      const hasPlayableAudioCodec = /\b(mp4a|aac|mp3|opus|vorbis)\b/i.test(codecs);
      const hasDolbyOnlyCodec = /\b(ec-3|ac-3)\b/i.test(codecs) && !hasPlayableAudioCodec;

      const groupTracks = findGroupTracks(audioGroups, v.audioGroup);
      if (groupTracks && groupTracks.length > 0) {
        const picked = pickBestAudioTrack(groupTracks);
        if (picked && picked.url) {
          v.audioUrl = picked.url;
          if (hasDolbyOnlyCodec || isDolbyAudioTrack(picked)) {
            v.hasUnsupportedAudio = true;
          }
        }
      }

      // If variant declared Dolby-only audio and a Stereo AAC audio group exists in the same Master, mark & allow fallback
      if (v.hasUnsupportedAudio && globalBestNonDolbyAudio?.url) {
        v.fallbackAacAudioUrl = globalBestNonDolbyAudio.url;
      }

      // If #EXT-X-STREAM-INF omitted AUDIO="" despite separate #EXT-X-MEDIA:TYPE=AUDIO URIs in the Master
      const fallbackAudio = globalBestNonDolbyAudio || globalBestAudio;
      if (!v.audioUrl && fallbackAudio?.url) {
        if (!anyVariantSpecifiesAudioGroup || (!hasPlayableAudioCodec && !hasDolbyOnlyCodec)) {
          v.audioUrl = fallbackAudio.url;
        }
      }
    }

    // Deduplicate variants by nominal height: prioritize playable AAC audio + H.264 + SDR over Dolby/video-only, then bandwidth
    const tierMap = new Map();
    for (const v of variants) {
      const key = v.nominalHeight || Math.round(v.bandwidth / 1000) || variants.indexOf(v);
      const existing = tierMap.get(key);
      if (!existing || scoreVariant(v) > scoreVariant(existing)) {
        tierMap.set(key, v);
      }
    }
    const sorted = Array.from(tierMap.values())
      .map((v) => {
        // If even the best available variant at this tier only pointed to Dolby EC-3 while AAC exists, substitute AAC track
        if (v.hasUnsupportedAudio && v.fallbackAacAudioUrl) {
          return { ...v, audioUrl: v.fallbackAacAudioUrl, hasUnsupportedAudio: false };
        }
        return v;
      })
      .sort((a, b) => (b.nominalHeight - a.nominalHeight) || (b.bandwidth - a.bandwidth));

    const best = sorted[0] || null;
    const options = [];
    if (best) {
      options.push({
        id: 'best',
        source: 'manifest',
        streamType: 'hls',
        mode: 'video',
        videoPlaylistUrl: best.url,
        audioPlaylistUrl: best.audioUrl || '',
        nominalHeight: best.nominalHeight,
        width: best.width,
        height: best.height,
        label: `Migliore qualità (${best.nominalHeight ? best.nominalHeight + 'p' : 'Auto'}) • MP4 (Video + Audio)`,
        shortLabel: best.nominalHeight ? `Max (${best.nominalHeight}p) MP4` : 'Max MP4',
      });
    }

    for (const v of sorted) {
      const dims = v.width && v.height ? `${v.width}×${v.height}` : '';
      const fps = v.fps >= 48 ? Math.round(v.fps) : null;
      const mbps = v.bandwidth ? `${(v.bandwidth / 1000000).toFixed(1)} Mbps` : '';
      const tierLabel = v.nominalHeight
        ? `${v.nominalHeight}p${fps || ''} ${qualityTag(v.nominalHeight)}`
        : mbps || 'Stream';

      options.push({
        id: v.nominalHeight ? `tier-${v.nominalHeight}` : `bw-${v.bandwidth}`,
        source: 'manifest',
        streamType: 'hls',
        mode: 'video',
        videoPlaylistUrl: v.url,
        audioPlaylistUrl: v.audioUrl || '',
        nominalHeight: v.nominalHeight,
        width: v.width,
        height: v.height,
        label: [tierLabel, dims, 'MP4', 'Video + Audio'].filter(Boolean).join(' • '),
        shortLabel: v.nominalHeight ? `${v.nominalHeight}p MP4` : 'MP4',
      });
    }

    const dedicatedAudioUrl =
      globalBestNonDolbyAudio?.url ||
      best?.audioUrl ||
      sorted.find((v) => v.audioUrl)?.audioUrl ||
      globalBestAudio?.url ||
      '';
    const audioSource = dedicatedAudioUrl || best?.url || baseUrl;
    options.push(
      {
        id: 'audio-mp3',
        source: 'manifest',
        streamType: 'hls',
        mode: 'audio',
        audioFormat: 'mp3',
        videoPlaylistUrl: dedicatedAudioUrl ? '' : audioSource,
        audioPlaylistUrl: dedicatedAudioUrl,
        label: 'Solo Audio — MP3 (192 kbps)',
        shortLabel: 'Solo Audio MP3',
      },
      {
        id: 'audio-m4a',
        source: 'manifest',
        streamType: 'hls',
        mode: 'audio',
        audioFormat: 'm4a',
        videoPlaylistUrl: dedicatedAudioUrl ? '' : audioSource,
        audioPlaylistUrl: dedicatedAudioUrl,
        label: 'Solo Audio — M4A (AAC)',
        shortLabel: 'Solo Audio M4A',
      }
    );

    const childUrlSet = new Set();
    for (const v of variants) {
      if (v.url) childUrlSet.add(v.url);
      if (v.audioUrl) childUrlSet.add(v.audioUrl);
    }
    for (const tracks of audioGroups.values()) {
      for (const t of tracks) {
        if (t.url) childUrlSet.add(t.url);
      }
    }

    return {
      isMaster: true,
      drmProtected,
      variants: sorted,
      childUrls: Array.from(childUrlSet),
      options,
    };
  }

  // Media playlist directly
  const estBytes = totalDuration > 0 ? 0 : 0;
  const options = [
    {
      id: 'best',
      source: 'manifest',
      streamType: 'hls',
      mode: 'video',
      videoPlaylistUrl: baseUrl,
      audioPlaylistUrl: '',
      label: `Qualità stream HLS • MP4 (Video + Audio)${estBytes ? ' • ' + formatSizeApprox(estBytes) : ''}`,
      shortLabel: 'HLS MP4',
    },
    {
      id: 'audio-mp3',
      source: 'manifest',
      streamType: 'hls',
      mode: 'audio',
      audioFormat: 'mp3',
      videoPlaylistUrl: baseUrl,
      audioPlaylistUrl: '',
      label: 'Solo Audio — MP3 (192 kbps)',
      shortLabel: 'Solo Audio MP3',
    },
    {
      id: 'audio-m4a',
      source: 'manifest',
      streamType: 'hls',
      mode: 'audio',
      audioFormat: 'm4a',
      videoPlaylistUrl: baseUrl,
      audioPlaylistUrl: '',
      label: 'Solo Audio — M4A (AAC)',
      shortLabel: 'Solo Audio M4A',
    },
  ];

  return {
    isMaster: false,
    drmProtected,
    segments,
    totalDuration,
    isLive: !hasEndList,
    options,
  };
}
