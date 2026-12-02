// Smart Naming utility: cleans noisy browser tab titles into clean filenames

const SITE_SUFFIX_PATTERNS = [
  /\s+[-–—|]\s+YouTube\s*$/i,
  /\s+[-–—|]\s+Vimeo\s*$/i,
  /\s+[-–—|]\s+Twitch\s*$/i,
  /\s+[-–—|]\s+Dailymotion\s*$/i,
  /\s+[-–—|]\s+TikTok\s*$/i,
  /\s+[-–—|]\s+Instagram\s*$/i,
  /\s+[-–—|]\s+Facebook\s*$/i,
  /\s+[-–—|]\s+Reddit\s*$/i,
  /\s+[-–—|]\s+RaiPlay\s*$/i,
  /\s+on\s+(X|Twitter)\s*$/i,
  /\s+[-–—|]\s+Watch\s+online.*$/i,
  /\s+[-–—|]\s+Guarda\s+online.*$/i,
];

export function cleanMediaTitle(rawTitle, fallback = 'Video') {
  if (!rawTitle || typeof rawTitle !== 'string') return fallback;

  let title = rawTitle.trim();
  // Remove leading unread/notification counters like "(3) Video Title"
  title = title.replace(/^\(\d+\+?\)\s+/, '');

  for (const re of SITE_SUFFIX_PATTERNS) {
    title = title.replace(re, '');
  }

  // Strip Windows/POSIX illegal filename characters and control chars
  title = title
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');

  if (title.length > 130) {
    title = title.slice(0, 130).trim().replace(/[. ]+$/g, '');
  }

  return title || fallback;
}
