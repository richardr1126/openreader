// Shared by the installed shell, the approval pages, and the browser extension.
export const DESKTOP_APP_ID = 'dev.richardr.openreader.desktop';
export const DESKTOP_UPDATE_CHANNEL = 'latest-desktop';
export const DESKTOP_PROTOCOL = 'openreader-desktop';

/** The only reader destinations supported by the external Desktop handoff. */
export function desktopReaderPath(url) {
  const route = /^\/(html|epub|pdf)\/[a-f0-9]{64}$/.exec(url.pathname);
  if (!route || url.hash) return null;
  const params = new URLSearchParams();
  const [at] = url.searchParams.getAll('at');
  const [page] = url.searchParams.getAll('page');
  if (at && at.trim() && at.length <= 512 && url.searchParams.getAll('at').length === 1) params.set('at', at);
  if (route[1] === 'pdf' && page && /^[1-9]\d{0,5}$/.test(page) && url.searchParams.getAll('page').length === 1) params.set('page', page);
  return url.pathname + (params.size ? '?' + params : '');
}
