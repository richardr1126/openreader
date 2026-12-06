import { ApiError, DEFAULT_ORIGIN, DEVICE_GRANT, CALLBACK_PATH, EXTENSION_CLIENT_ID, browserAuthorization, browserAuthorizationResult, connectionScopes, discover, instanceOrigin, instanceUrl, publicState, request, sameConnection, tokenRecord } from './api.js';
import { EXTENSION_APP_NAME, EXTENSION_READER_OPT_IN } from '../../../src/lib/shared/extension-consent.ts';
import { registerDocumentArticlePlayback } from './article-playback-background.js';
import { importEventTicketPath, importReceiptPath } from './import-progress.js';

const browser = globalThis.browser ?? globalThis.chrome;
const KEY = 'openreaderConnection';
void browser.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
// One serial owner for refresh-token rotation and persistent OAuth state.
let tail = Promise.resolve();
function serial(run) {
  const next = tail.then(run, run);
  tail = next.catch(() => {});
  return next;
}
const read = async () => (await browser.storage.local.get(KEY))[KEY] ?? { origin: DEFAULT_ORIGIN };
const write = state => browser.storage.local.set({ [KEY]: state });

async function startConnection(value, enableReader) {
  const origin = instanceOrigin(value);
  const old = await read();
  const endpoints = await discover(origin);
  const scopes = enableReader === 'article'
    ? [...new Set([...connectionScopes(false, false), ...(old.origin === origin ? old.token?.scopes ?? [] : []), 'audio:generate'])]
    : connectionScopes(endpoints.scopeSelection, enableReader);
  // The hosted authorization-code path remains opt-in for development until
  // installed Chrome and Safari both pass the return journey.
  const browserFlow = import.meta.env.OPENREADER_BROWSER_OAUTH === '1';
  const fixture = import.meta.env.OPENREADER_BROWSER_OAUTH_TEST === '1' &&
    /^http:\/\/(localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin);
  const redirectUri = origin + CALLBACK_PATH;
  if (endpoints.authorize && browserFlow && (fixture || origin === DEFAULT_ORIGIN && endpoints.cimd)) {
    let clientId = EXTENSION_CLIENT_ID;
    if (fixture && old.origin === origin && old.connectionKind === 'browser' && old.clientId && old.clientId !== EXTENSION_CLIENT_ID) {
      clientId = old.clientId;
    } else if (fixture) {
      const client = await request(origin, endpoints.registration, { json: {
        client_name: 'Browser sign-in fixture', application_type: 'native', token_endpoint_auth_method: 'none',
        redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
        scope: connectionScopes(true, false).join(' '), resources: [endpoints.resource],
      } });
      if (typeof client.client_id !== 'string') throw new Error('The local fixture did not return a client ID.');
      clientId = client.client_id;
    }
    const details = await browserAuthorization(endpoints, clientId, redirectUri, scopes, endpoints.scopeSelection && !enableReader);
    const reuse = old.origin === origin && old.clientId === clientId;
    const next = { origin, endpoints, clientId, connectionKind: 'browser', token: reuse ? old.token : null, accountId: reuse ? old.accountId : null, connectionId: reuse ? old.connectionId : null,
      pending: { kind: 'browser', ...details, expires: Date.now() + 10 * 60 * 1000 } };
    await write(next);
    return publicState(next);
  }
  let clientId = origin === old.origin && old.clientId !== EXTENSION_CLIENT_ID && old.connectionKind !== 'browser' ? old.clientId : null;
  if (!clientId) {
    if (!endpoints.registration) throw new Error('This instance has disabled registration for new connected apps.');
    const client = await request(origin, endpoints.registration, { json: {
      client_name: EXTENSION_APP_NAME, application_type: 'native',
      token_endpoint_auth_method: 'none', grant_types: [DEVICE_GRANT, 'refresh_token'],
      response_types: [],
      scope: connectionScopes(true, false).join(' '), resources: [endpoints.resource],
    } });
    if (typeof client.client_id !== 'string' || !client.client_id) throw new Error('OpenReader did not return a client ID.');
    clientId = client.client_id;
  }
  let code;
  try {
    code = await request(origin, endpoints.device, { form: { client_id: clientId, scope: scopes.join(' '), resource: endpoints.resource } });
  } catch (error) {
    if (error instanceof ApiError && error.code === 'invalid_client' && old.origin === origin && old.clientId === clientId) {
      await write({ origin });
      throw new Error('This OpenReader connection ended. Connect again to register a new one.');
    }
    throw error;
  }
  if (typeof code.device_code !== 'string' || typeof code.user_code !== 'string' ||
      typeof code.verification_uri !== 'string' || !Number.isFinite(code.expires_in) || code.expires_in <= 0) {
    throw new Error('OpenReader did not return a usable sign-in code.');
  }
  const interval = Math.max(5, Number(code.interval) || 5) * 1000;
  const now = Date.now();
  const reuse = origin === old.origin && old.clientId === clientId;
  const verifyUrl = new URL(instanceUrl(code.verification_uri_complete || code.verification_uri, origin));
  if (endpoints.scopeSelection && enableReader) {
    verifyUrl.searchParams.set('user_code', code.user_code);
    verifyUrl.searchParams.set(EXTENSION_READER_OPT_IN, '1');
  }
  const nextState = { origin, endpoints, clientId, connectionKind: 'device',
    token: reuse ? old.token : null,
    accountId: reuse ? old.accountId : null,
    connectionId: reuse ? old.connectionId : null,
    pending: { deviceCode: code.device_code, userCode: code.user_code,
      verifyUrl: verifyUrl.href,
      expires: now + code.expires_in * 1000, interval, next: now + interval } };
  await write(nextState);
  return publicState(nextState);
}

async function acceptToken(state, token, connectionKind) {
  const credentials = tokenRecord(token);
  let accountId = null;
  if (credentials.scopes.includes('documents:read')) {
    const me = await request(state.origin, '/api/v1/me', { accessToken: credentials.value }).catch(() => null);
    if (typeof me?.id === 'string') accountId = me.id;
  }
  const next = { ...state, pending: null, connectionProblem: null, connectionKind, token: credentials, accountId, connectionId: crypto.randomUUID() };
  await write(next);
  return publicState(next);
}

async function completeBrowserSignIn(tabId, value) {
  const state = await read();
  const { pending, origin, endpoints, clientId } = state;
  if (pending?.kind !== 'browser' || pending.tabId !== tabId || pending.expires <= Date.now()) return publicState(state);
  const result = browserAuthorizationResult(pending, value);
  if (!result) return publicState(state);
  // Remove the callback parameters from the visible page and never expose
  // the verifier, code, or token to the popup or the return page.
  void browser.tabs.update(tabId, { url: pending.redirectUri }).catch(() => {});
  try {
    if (result.denied) throw new Error('OpenReader access wasn’t approved.');
    const token = await request(origin, endpoints.token, { form: {
      client_id: clientId, grant_type: 'authorization_code', resource: endpoints.resource,
      code: result.code, redirect_uri: pending.redirectUri, code_verifier: pending.verifier,
    } });
    return await acceptToken(state, token, 'browser');
  } catch (error) {
    const next = { ...state, pending: null, connectionProblem: error.message };
    await write(next);
    return publicState(next);
  }
}

async function openApproval() {
  const state = await read();
  if (!state.pending) return;
  if (state.pending.kind !== 'browser') { await browser.tabs.create({ url: state.pending.verifyUrl }); return; }
  const oldTab = state.pending.tabId && await browser.tabs.get(state.pending.tabId).catch(() => null);
  if (oldTab?.url?.startsWith(state.origin + '/')) { await browser.tabs.update(oldTab.id, { active: true }); return; }
  const tab = await browser.tabs.create({ url: 'about:blank' });
  await write({ ...state, pending: { ...state.pending, tabId: tab.id } });
  await browser.tabs.update(tab.id, { url: state.pending.verifyUrl });
}

async function poll() {
  const state = await read();
  const { pending, origin, endpoints, clientId } = state;
  if (!pending) return publicState(state);
  if (pending.expires <= Date.now()) {
    await write({ ...state, pending: null });
    throw new Error('This sign-in code expired. Start again for a new code.');
  }
  if (pending.kind === 'browser') {
    const tab = pending.tabId && await browser.tabs.get(pending.tabId).catch(() => null);
    return tab ? completeBrowserSignIn(tab.id, tab.url) : publicState(state);
  }
  if (pending.next > Date.now()) return publicState(state);
  try {
    const token = await request(origin, endpoints.token, { form: {
      client_id: clientId, grant_type: DEVICE_GRANT, resource: endpoints.resource, device_code: pending.deviceCode,
    } });
    return await acceptToken(state, token, 'device');
  } catch (error) {
    if (error.code === 'authorization_pending' || error.code === 'slow_down') {
      const interval = pending.interval + (error.code === 'slow_down' ? 5000 : 0);
      await write({ ...state, pending: { ...pending, interval, next: Date.now() + interval } });
      return publicState(state);
    }
    if (error instanceof ApiError && error.status < 500) {
      if (error.code === 'invalid_client' && clientId !== EXTENSION_CLIENT_ID) await write({ origin });
      else await write({ ...state, pending: null });
    }
    throw error;
  }
}

function requireSameConnection(state, expected) {
  if (!expected) return;
  if (!sameConnection(state, expected)) {
    throw new Error('The active connection changed. Try again.');
  }
}

function access(expected, rejectedToken) {
  return serial(async () => {
    const state = await read();
    requireSameConnection(state, expected);
    if (!state.token) throw new Error('Connect to OpenReader first.');
    if (state.token.value !== rejectedToken && state.token.expires > Date.now() + 30000) return state;
    if (!state.token.refresh) throw new Error('Your session expired. Disconnect and sign in again.');
    try {
      const token = await request(state.origin, state.endpoints.token, { form: {
        client_id: state.clientId, grant_type: 'refresh_token', resource: state.endpoints.resource, refresh_token: state.token.refresh,
      } });
      const next = { ...state, token: tokenRecord(token, Date.now(), state.token.scopes) };
      await write(next);
      return next;
    } catch (error) {
      if (error instanceof ApiError && ['invalid_grant', 'invalid_client'].includes(error.code)) {
        const clientId = error.code === 'invalid_client' && state.clientId !== EXTENSION_CLIENT_ID ? null : state.clientId;
        await write({ ...state, clientId, pending: null, token: null, accountId: null, connectionId: null });
        throw new Error('Your OpenReader authorization ended. Connect again.');
      }
      throw error;
    }
  });
}

async function apiCall(path, json, expected, method) {
  const original = await access(expected);
  const call = connection => request(connection.origin, '/api/v1' + path, { accessToken: connection.token.value, json, method });
  try { return await call(original); } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    // Check identity inside the same queue that rotates credentials.
    const current = await access({ ...original, connectionId: original.connectionId ?? null }, original.token.value);
    return call(current);
  }
}

async function connectionStatus() {
  const state = await read();
  if (state.accountId || !state.token?.scopes.includes('documents:read')) return publicState(state);
  const expected = { origin: state.origin, clientId: state.clientId, accountId: null, connectionId: state.connectionId ?? null };
  const me = await apiCall('/me', undefined, expected).catch(() => null);
  if (typeof me?.id !== 'string') return publicState(await read());
  return serial(async () => {
    const latest = await read();
    // Do not attribute a discovery result to a connection that has since changed.
    if (latest.token && latest.connectionId && latest.connectionId === expected.connectionId && !latest.accountId) {
      const next = { ...latest, accountId: me.id };
      await write(next);
      return publicState(next);
    }
    return publicState(latest);
  });
}

const IMPORT_KEY = 'openreaderPendingImport';
const importStorage = browser.storage.session ?? browser.storage.local;
let importTail = Promise.resolve();
function queueImport(run) {
  const next = importTail.then(run);
  importTail = next.catch(() => {});
  return next;
}
async function readPendingImport(expected) {
  const entry = (await importStorage.get(IMPORT_KEY))[IMPORT_KEY];
  if (!entry) return null;
  const current = await read();
  return sameConnection(current, entry.expected) && sameConnection(current, expected) ? entry.receipt : null;
}
async function clearPendingImport(id, expected) {
  if ((await readPendingImport(expected))?.id === id) await importStorage.remove(IMPORT_KEY);
}

const articlePlayback = registerDocumentArticlePlayback(browser, apiCall, connectionStatus);
const handlers = {
  ...articlePlayback,
  status: connectionStatus,
  connect: async ({ origin, reader }) => {
    await articlePlayback.stopArticlePlayback();
    return serial(() => startConnection(origin, reader));
  },
  poll: () => serial(poll),
  openApproval: () => serial(openApproval).then(() => true),
  cancel: () => serial(async () => {
    const state = { ...await read(), pending: null }; await write(state); return publicState(state);
  }),
  disconnect: async () => {
    await articlePlayback.stopArticlePlayback();
    return serial(async () => {
      const old = await read();
      const state = { origin: old.origin, clientId: old.clientId, connectionKind: old.connectionKind };
      await write(state); return publicState(state);
    });
  },
  folders: async ({ origin, accountId, connectionId }) => {
    const data = [];
    let cursor;
    for (let page = 0; page < 10; page += 1) {
      const result = await apiCall('/folders?limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), undefined, { origin, accountId, connectionId });
      data.push(...result.data);
      if (!result.nextCursor || result.nextCursor === cursor) break;
      cursor = result.nextCursor;
    }
    return data;
  },
  recentlyAdded: async ({ origin, accountId, connectionId }) => {
    const page = await apiCall('/documents?sort=added&limit=5', undefined, { origin, accountId, connectionId });
    // Pre-sort instances ignore unknown query parameters. Never present their
    // ID-ordered results as the most recent documents.
    return page.sort === 'added' && Array.isArray(page.data) ? page.data.slice(0, 5) : [];
  },
  preparePdf: async ({ file, origin, accountId, connectionId }) => {
    if (typeof file?.name !== 'string' || !/\.pdf$/i.test(file.name) || !Number.isSafeInteger(file.size) || file.size <= 0) {
      throw new Error('Choose a non-empty PDF.');
    }
    const expected = { origin, accountId, connectionId };
    const prepared = await apiCall('/uploads', file, expected);
    const url = new URL(prepared.url, origin);
    if (url.username || url.password || !(url.origin === origin || url.protocol === 'https:')) throw new Error('OpenReader returned an unsafe upload address.');
    const headers = { 'Content-Type': prepared.headers?.['Content-Type'] || 'application/pdf' };
    if (url.origin === origin) {
      if (url.pathname !== '/api/v1/uploads/' + encodeURIComponent(prepared.id) + '/file' || url.search || url.hash) {
        throw new Error('OpenReader returned an invalid upload path.');
      }
      const connection = await access(expected);
      headers.Authorization = 'Bearer ' + connection.token.value;
    } else {
      // Preserve signed headers without accepting credentials or arbitrary headers
      // supplied by the instance for a distinct origin.
      const encryption = new Headers(prepared.headers).get('x-amz-server-side-encryption');
      if (encryption) headers['x-amz-server-side-encryption'] = encryption;
    }
    return { id: prepared.id, url: url.href, headers, expiresAt: prepared.expiresAt };
  },
  save: ({ document, origin, accountId, connectionId }) => queueImport(async () => {
    const expected = { origin, accountId, connectionId };
    await access(expected);
    const previous = await readPendingImport(expected);
    if (previous) return { receipt: previous, resumed: true };
    const saved = await apiCall('/documents', document, expected);
    if (saved.statusUrl) {
      importReceiptPath(saved.id);
      const receipt = { id: saved.id, operationId: saved.operationId, status: saved.status, error: saved.error, document: saved.document };
      if (saved.status !== 'failed' && sameConnection(await read(), expected))
        await importStorage.set({ [IMPORT_KEY]: { expected, receipt } });
      return { receipt };
    }
    if (!saved.id) throw new Error('OpenReader did not return a saved document or an import receipt.');
    try { return await apiCall('/documents/' + encodeURIComponent(saved.id), undefined, expected); }
    catch { return saved; } // Creation succeeded; discovery failure must not suggest retrying the write.
  }),
  pendingImport: ({ origin, accountId, connectionId }) => readPendingImport({ origin, accountId, connectionId }),
  importStatus: ({ id, origin, accountId, connectionId }) => queueImport(async () => {
    const expected = { origin, accountId, connectionId };
    const path = importReceiptPath(id);
    try {
      const result = await apiCall(path, undefined, expected);
      if (result.status === 'ready' || result.status === 'failed') await clearPendingImport(id, expected);
      else if ((await readPendingImport(expected))?.id === id) await importStorage.set({ [IMPORT_KEY]: {
        expected, receipt: { id, operationId: result.operationId, status: result.status },
      } });
      return result;
    } catch (error) {
      if ([404, 410].includes(error.status)) await clearPendingImport(id, expected);
      throw error;
    }
  }),
  importTicket: ({ id, operationId, origin, accountId, connectionId }) =>
    apiCall(importEventTicketPath(id, operationId), undefined, { origin, accountId, connectionId }),
  reader: ({ origin, accountId, connectionId, sharedOnly }) => apiCall(
    sharedOnly ? '/reader?mode=shared-live' : '/reader', undefined, { origin, accountId, connectionId },
  ),
  readerEventTicket: ({ origin, accountId, connectionId }) => apiCall(
    '/reader/event-ticket', undefined, { origin, accountId, connectionId },
  ),
  command: async ({ command, documentId, origin, accountId, connectionId }) => {
    if (!['play', 'pause'].includes(command)) throw new Error('Unknown playback command.');
    const expected = { origin, accountId, connectionId };
    const current = await apiCall('/reader', undefined, expected);
    if (current.source !== 'live' || current.open !== 'reader' || current.document?.id !== documentId) return { outcome: 'not_open' };
    if (command === 'play') await articlePlayback.stopArticlePlayback();
    return apiCall('/reader/commands', { type: command, documentId }, expected);
  },
};

browser.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== browser.runtime.id || sender.tab && !sender.url?.startsWith(browser.runtime.getURL('')) ||
      !message || !Object.hasOwn(handlers, message.action)) return;
  Promise.resolve().then(() => handlers[message.action](message, sender)).then(
    value => reply({ value }),
    error => reply({ error: { message: error.message, status: error.status, code: error.code } }),
  );
  return true;
});

browser.tabs.onUpdated.addListener((tabId, changes) => {
  if (changes.url?.includes(CALLBACK_PATH)) void serial(() => completeBrowserSignIn(tabId, changes.url)).catch(() => {});
});

const menus = browser.menus ?? browser.contextMenus;
browser.runtime.onInstalled.addListener(() => {
  menus?.create({ id: 'openreader-selection', title: 'Save selection to OpenReader', contexts: ['selection'], documentUrlPatterns: ['http://*/*', 'https://*/*'] });
  // Upgrades no longer keep a local document history. Leave unrelated
  // preferences and the connection alone.
  void (async () => {
    const store = browser.storage.local;
    const keys = store.getKeys ? await store.getKeys() : Object.keys(await store.get(null));
    const history = keys.filter(key => key.startsWith('openreader.recent:'));
    if (history.length) await store.remove(history);
  })().catch(() => {});
});
menus?.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'openreader-selection' || !info.selectionText?.trim()) return;
  await browser.storage.local.set({ openreaderDraft: { selection: info.selectionText, url: info.pageUrl, title: tab?.title, expires: Date.now() + 600000 } });
  try { await browser.action.openPopup(); } catch { await browser.tabs.create({ url: browser.runtime.getURL('index.html?selection=1') }); }
});
