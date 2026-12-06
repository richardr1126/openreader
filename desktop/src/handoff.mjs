// Connected-app approval links. The owner's session lives only in the desktop
// window, so when an app opens OpenReader's sign-in page in the system browser,
// the page offers an openreader-desktop:// link that hands the request to the window
// (knowledge-docs/DESKTOP_SINGLE_OWNER.md). The link only opens the consent
// screen: the owner still chooses Allow or Deny there.

import { DESKTOP_PROTOCOL as PROTOCOL } from './protocol.mjs';

export { PROTOCOL };

// Better Auth adds these when it signs the authorize request for the sign-in page.
const SIGNING_PARAMS = ['sig', 'exp', 'ba_iat', 'ba_pl', 'ba_param'];
// The desktop owner has no interactive sign-in or account picker.
const UNSUPPORTED_PROMPTS = new Set(['login', 'select_account']);

/**
 * The app path an openreader-desktop:// link opens, or null for anything else.
 * openreader-desktop://oauth/authorize?<query> resumes an authorization request and
 * openreader-desktop://oauth/device?user_code=<code> opens a device approval.
 * openreader-desktop://open/* only opens recognized, local library and reader pages.
 */
export function handoffPath(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== `${PROTOCOL}:` || url.username || url.password || url.hash) return null;
  if (url.host === 'open') {
    if (url.search) return null;
    if (url.pathname === '/library') return '/app';
    if (url.pathname === '/connections') return '/app/settings?section=connected-apps';
    return /^\/(html|epub|pdf)\/[a-f0-9]{64}$/.test(url.pathname) ? url.pathname : null;
  }
  if (url.host !== 'oauth') return null;
  const params = new URLSearchParams(url.search);
  if (url.pathname === '/authorize') {
    if (!params.get('client_id')) return null;
    for (const name of SIGNING_PARAMS) params.delete(name);
    const prompt = params.get('prompt')?.split(' ').filter((value) => value && !UNSUPPORTED_PROMPTS.has(value)).join(' ');
    if (prompt) params.set('prompt', prompt);
    else params.delete('prompt');
    return `/api/auth/oauth2/authorize?${params}`;
  }
  if (url.pathname === '/device') {
    const code = params.get('user_code')?.trim();
    if (!code) return '/oauth/device';
    const deviceParams = new URLSearchParams({ user_code: code });
    if (params.get('openreader_reader_controls') === '1') deviceParams.set('openreader_reader_controls', '1');
    return `/oauth/device?${deviceParams}`;
  }
  return null;
}

/** The openreader-desktop:// links on a command line (Windows and Linux deliver them this way). */
export function handoffLinksInArgv(argv) {
  return argv.filter((arg) => typeof arg === 'string' && arg.startsWith(`${PROTOCOL}://`));
}
