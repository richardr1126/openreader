import { EXTENSION_INITIAL_STATE_PREFIX, EXTENSION_READER_OPT_IN, EXTENSION_READER_SCOPES, EXTENSION_RETURN_PATH } from '../../../src/lib/shared/extension-consent.ts';

import { DESKTOP_PROTOCOL, desktopReaderPath } from '../../../desktop/src/protocol.mjs';

export const CONNECTION_STORAGE_KEY = 'openreaderConnection';
export const SAVE_SCOPES = ['documents:read', 'documents:write'];
export const READER_SCOPES = EXTENSION_READER_SCOPES;
export const DEFAULT_ORIGIN = 'https://openreader.richardr.dev';
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export const CALLBACK_PATH = EXTENSION_RETURN_PATH;
export const EXTENSION_CLIENT_ID = DEFAULT_ORIGIN + '/oauth/browser-extension.json';

export function connectionScopes(scopeSelection, enableReader) {
  // A legacy instance approves every requested scope. Never include playback
  // on initial connection unless the server lets the user opt in.
  return [...SAVE_SCOPES, 'offline_access', ...(scopeSelection || enableReader ? READER_SCOPES : [])];
}

const base64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
export async function browserAuthorization(endpoints, clientId, redirectUri, scopes, playbackOptional = false) {
  const state = (playbackOptional ? EXTENSION_INITIAL_STATE_PREFIX : '') + base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const url = new URL(endpoints.authorize);
  url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri,
    response_type: 'code', resource: endpoints.resource, scope: scopes.join(' '), state,
    code_challenge: challenge, code_challenge_method: 'S256', prompt: 'consent' });
  return { state, verifier, redirectUri, verifyUrl: url.href };
}

export function browserAuthorizationResult(pending, value) {
  if (!value || pending.kind !== 'browser') return null;
  const url = new URL(value);
  if (url.origin + url.pathname !== pending.redirectUri || url.hash || url.username || url.password) return null;
  const params = url.searchParams;
  if (params.getAll('state').length !== 1 || params.get('state') !== pending.state) return null;
  if (params.getAll('error').length === 1 && !params.has('code')) return { denied: true };
  const code = params.get('code');
  return code && code.length <= 2048 && params.getAll('code').length === 1 && !params.has('error') ? { code } : null;
}

export function instanceOrigin(value) {
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error('Enter the full URL of your OpenReader instance.'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Use an HTTPS instance address with no path. HTTP is available on localhost for development.');
  }
  return url.origin;
}

export function desktopInstanceOrigin(value) {
  const input = new URL(value.trim());
  if (input.pathname === '/api/mcp') input.pathname = '/';
  const origin = instanceOrigin(input.href);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(input.hostname)) {
    throw new Error('OpenReader Desktop must be running on this computer. Paste its local address from Connected apps.');
  }
  return origin;
}

export function desktopApprovalDetails(code, origin, optIn, now = Date.now()) {
  if (typeof code.device_code !== 'string' || !code.device_code || code.device_code.length > 2048
      || typeof code.user_code !== 'string' || !code.user_code || code.user_code.length > 32
      || !Number.isFinite(code.expires_in) || code.expires_in <= 0) {
    throw new Error('OpenReader did not return a usable Desktop approval.');
  }
  const url = new URL(instanceUrl(code.verification_uri_complete || code.verification_uri, origin));
  if (url.pathname !== '/oauth/device' || url.hash) throw new Error('Unexpected Desktop approval page.');
  url.search = new URLSearchParams({ user_code: code.user_code, ...(optIn ? { [EXTENSION_READER_OPT_IN]: '1' } : {}) });
  const interval = Math.max(5, Number.isFinite(code.interval) ? code.interval : 5) * 1000;
  return { deviceCode: code.device_code, verifyUrl: url.href, interval, next: now + interval,
    expires: now + Math.min(code.expires_in, 600) * 1000 };
}

export function instanceUrl(value, origin) {
  const url = new URL(value, origin);
  if (url.origin !== origin || url.username || url.password) throw new Error('OpenReader returned a link on a different site.');
  return url.href;
}

/** Clickable app links only; no arbitrary web address or command enters Desktop. */
export function desktopOpenUrl(target, origin) {
  let url;
  try {
    if (desktopInstanceOrigin(origin) !== origin) return null;
    url = new URL(instanceUrl(target, origin));
  } catch {
    return null;
  }
  if (url.hash) return null;
  const destination = DESKTOP_PROTOCOL + '://open';
  if (url.pathname === '/app' && !url.search) return destination + '/library';
  if (url.pathname === '/app/settings' && url.search === '?section=connected-apps') return destination + '/connections';
  const reader = desktopReaderPath(url);
  return reader ? destination + reader : null;
}

export function sameConnection(state, expected) {
  const expectedId = expected.connectionId ?? null;
  const nextId = state.connectionId ?? null;
  const sameAccount = (state.accountId ?? null) === (expected.accountId ?? null);
  // Discovering an account does not switch connections. Only a matching
  // nonempty connection ID may admit a previously unknown account ID.
  const discoveredAccount = expected.accountId == null && expectedId !== null && expectedId === nextId;
  return state.origin === expected.origin && (sameAccount || discoveredAccount)
    && (!('connectionId' in expected) || nextId === expectedId)
    && (!('clientId' in expected) || state.clientId === expected.clientId);
}

export function hostPermission(origin) {
  const url = new URL(origin);
  return url.protocol + '//' + url.hostname + '/*';
}

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message || body?.error_description || 'OpenReader returned HTTP ' + status + '.');
    this.status = status;
    this.code = body?.error?.code ?? body?.error;
  }
}

export async function request(origin, url, { accessToken, json, form, method, signal } = {}) {
  const headers = { Accept: 'application/json' };
  if (accessToken) headers.Authorization = 'Bearer ' + accessToken;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const timeout = AbortSignal.timeout(65000);
  const response = await fetch(instanceUrl(url, origin), {
    method: method ?? (json !== undefined || form ? 'POST' : 'GET'),
    headers, credentials: 'omit', redirect: 'error', cache: 'no-store',
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    body: json !== undefined ? JSON.stringify(json) : form ? new URLSearchParams(form) : undefined,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, body);
  if (!body) throw new Error('This address did not return an OpenReader API response.');
  return body;
}

export async function discover(origin) {
  const protectedResource = await request(origin, '/.well-known/oauth-protected-resource/api/v1');
  const resource = origin + '/api/v1';
  if (protectedResource.resource !== resource ||
      !protectedResource.authorization_servers?.includes(origin + '/api/auth')) {
    throw new Error('The instance’s public address does not match its OAuth configuration.');
  }
  const meta = await request(origin, '/.well-known/oauth-authorization-server/api/auth');
  if (meta.issuer !== origin + '/api/auth' || !meta.token_endpoint || !meta.authorization_endpoint) {
    throw new Error('This OpenReader instance doesn’t advertise browser sign-in.');
  }
  return {
    resource, token: instanceUrl(meta.token_endpoint, origin),
    scopeSelection: protectedResource.openreader_scope_selection_supported === true,
    desktopApproval: protectedResource.openreader_desktop_protocol === DESKTOP_PROTOCOL,
    authorize: instanceUrl(meta.authorization_endpoint, origin),
    device: meta.device_authorization_endpoint && instanceUrl(meta.device_authorization_endpoint, origin),
    cimd: meta.client_id_metadata_document_supported === true,
    registration: meta.registration_endpoint && instanceUrl(meta.registration_endpoint, origin),
  };
}

export function tokenRecord(token, now = Date.now(), previousScopes = []) {
  if (typeof token.access_token !== 'string' || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
    throw new Error('OpenReader returned an invalid session.');
  }
  return { value: token.access_token, refresh: token.refresh_token ?? null,
    expires: now + token.expires_in * 1000, scopes: typeof token.scope === 'string' ? token.scope.split(/\s+/).filter(Boolean) : [...previousScopes] };
}

export const publicState = state => ({
  origin: state.origin, connected: Boolean(state.token),
  accountId: state.accountId ?? null,
  connectionId: state.connectionId ?? null,
  saveEnabled: Boolean(state.token && SAVE_SCOPES.every(scope => state.token.scopes.includes(scope))),
  connectionProblem: state.connectionProblem ?? null,
  readerEnabled: Boolean(state.token && READER_SCOPES.every(scope => state.token.scopes.includes(scope))),
  articleEnabled: Boolean(state.token?.scopes.includes('audio:generate')),
  desktop: state.connectionKind === 'desktop',
  pending: state.pending ? { kind: state.pending.kind, expires: state.pending.expires, retryAt: state.pending.next } : null,
});

export function readerControls(reader, enabled) {
  return enabled && reader?.source === 'live' && reader?.open === 'reader' && ['playing', 'paused'].includes(reader.playback);
}
