export const KOFI_URL = 'https://ko-fi.com/marco_rocci';
export const SUPPORT_MILESTONES = [3, 10, 25, 50];
export const DISMISS_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
export const CLICK_COOLDOWN_MS = 45 * 24 * 60 * 60 * 1000; // 45 days

function toNonNegInt(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

export function normalizeSupportStats(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    completedCount: toNonNegInt(src.completedCount),
    totalBytes: toNonNegInt(src.totalBytes),
    dismissedAtCount: toNonNegInt(src.dismissedAtCount),
    dismissedAtTs: toNonNegInt(src.dismissedAtTs),
    clickedSupportAtCount: toNonNegInt(src.clickedSupportAtCount),
    clickedSupportAtTs: toNonNegInt(src.clickedSupportAtTs),
  };
}

export function currentMilestoneForCount(count) {
  const n = toNonNegInt(count);
  if (n < 3) return 0;
  if (n >= 50) return Math.floor(n / 50) * 50;
  let reached = 0;
  for (const m of SUPPORT_MILESTONES) {
    if (m <= n) reached = m;
  }
  return reached;
}

export function shouldShowSupportBanner(rawStats, now = Date.now()) {
  const stats = normalizeSupportStats(rawStats);
  const milestone = currentMilestoneForCount(stats.completedCount);
  if (milestone <= 0) return false;

  if (stats.clickedSupportAtTs > 0) {
    const enoughDownloads = stats.completedCount >= stats.clickedSupportAtCount + 50;
    const enoughTime = now - stats.clickedSupportAtTs >= CLICK_COOLDOWN_MS;
    if (!enoughDownloads || !enoughTime) return false;
  }

  if (stats.dismissedAtCount >= milestone) return false;
  if (stats.dismissedAtTs > 0 && now - stats.dismissedAtTs < DISMISS_COOLDOWN_MS) {
    return false;
  }

  return true;
}

export function applyCompletedDownload(rawStats, bytes = 0) {
  const stats = normalizeSupportStats(rawStats);
  return {
    ...stats,
    completedCount: stats.completedCount + 1,
    totalBytes: stats.totalBytes + toNonNegInt(bytes),
  };
}

export function applySupportDismissed(rawStats, now = Date.now()) {
  const stats = normalizeSupportStats(rawStats);
  return {
    ...stats,
    dismissedAtCount: Math.max(stats.dismissedAtCount, stats.completedCount),
    dismissedAtTs: toNonNegInt(now),
  };
}

export function applySupportClicked(rawStats, now = Date.now()) {
  const stats = normalizeSupportStats(rawStats);
  return {
    ...stats,
    clickedSupportAtCount: stats.completedCount,
    clickedSupportAtTs: toNonNegInt(now),
    dismissedAtCount: Math.max(
      stats.dismissedAtCount,
      currentMilestoneForCount(stats.completedCount)
    ),
  };
}
