// The marker is uploaded only after every 5.7 Desktop installer is available.
// It is deliberately separate from the legacy updater's manifests.
export const DESKTOP_DOWNLOAD_URL = 'https://github.com/richardr1126/openreader/releases/tag/v5.7.0';
export const MANUAL_UPDATE_MARKER = 'https://github.com/richardr1126/openreader/releases/download/v5.7.0/desktop-manual-update.json';

export async function manualUpdateAvailable(fetchMarker = fetch) {
  try {
    const result = await fetchMarker(MANUAL_UPDATE_MARKER, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!result.ok) return false;
    const notice = await result.json();
    return notice?.version === '5.7.0' && notice.manual === true;
  } catch {
    // Offline, timed out, or the release hasn't been enabled yet.
    return false;
  }
}
