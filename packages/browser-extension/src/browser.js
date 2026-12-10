import { CONNECTION_STORAGE_KEY, DEFAULT_ORIGIN, desktopInstanceOrigin, hostPermission, instanceOrigin, instanceUrl, publicState, sameConnection } from './api.js';
import { webUrl } from './capture-model.js';

const browser = globalThis.browser ?? globalThis.chrome;
const demoPage = { url: 'https://example.org/field-notes', title: 'Notes from the coast', article: 'The tide was low enough to cross the rocks.\n\nWe followed the headland until the lighthouse came into view.', selection: 'We followed the headland until the lighthouse came into view.' };
const demoDocument = { id: 'demo', name: 'Notes from the coast.md', webUrl: DEFAULT_ORIGIN + '/app' };
let preview = { origin: DEFAULT_ORIGIN, connected: true, articleEnabled: true, readerEnabled: true, pending: null, accountId: 'preview' };
let playing = false;
const demo = {
  status: () => preview,
  connect: ({ origin, reader }) => (preview = { ...preview, origin, connected: true, readerEnabled: reader }),
  disconnect: () => (preview = { ...preview, connected: false }),
  folders: () => [{ id: 'articles', name: 'Articles' }],
  save: ({ document }) => ({ ...demoDocument, name: document.name || 'Saved article' }),
  reader: () => ({ source: 'live', open: 'reader', document: demoDocument, playback: playing ? 'playing' : 'paused', webUrl: demoDocument.webUrl }),
  command: ({ command }) => { playing = command === 'play'; return { outcome: 'done' }; },
};
export const isPreview = !browser?.runtime?.id;

export async function isPrivateWindow() {
  if (isPreview) return false;
  if (browser.extension?.inIncognitoContext) return true;
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  return Boolean(tab?.incognito);
}

export async function preferredScreen(next) {
  if (isPreview) return next || 'listen';
  const data = await browser.storage.local.get('openreaderDraft');
  if (data.openreaderDraft?.expires > Date.now()) return 'save';
  return 'listen';
}

export async function rpc(action, payload = {}) {
  if (isPreview) return demo[action]?.(payload);
  const result = await browser.runtime.sendMessage({ action, ...payload });
  if (!result) throw new Error('The extension needs to be reloaded.');
  if (result.error) throw Object.assign(new Error(result.error.message), result.error);
  return result.value;
}

export function watchConnection(onChange) {
  if (isPreview) return () => {};
  const listener = (changes, area) => {
    if (area !== 'local' || !changes[CONNECTION_STORAGE_KEY]) return;
    onChange(publicState(changes[CONNECTION_STORAGE_KEY].newValue ?? { origin: DEFAULT_ORIGIN }));
  };
  browser.storage.onChanged.addListener(listener);
  return () => browser.storage.onChanged.removeListener(listener);
}

export async function connect(raw, reader = false, desktop = false) {
  const origin = desktop ? desktopInstanceOrigin(raw) : instanceOrigin(raw);
  if (!isPreview && !await browser.permissions.request({ origins: [hostPermission(origin)] })) {
    throw new Error('Allow access to your OpenReader instance to connect.');
  }
  return rpc('connect', { origin, reader, desktop });
}

export async function activeCapture() {
  if (isPreview) return demoPage;
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (tab?.incognito) return {};
  const { openreaderDraft: draft } = await browser.storage.local.get('openreaderDraft');
  if (draft) {
    await browser.storage.local.remove('openreaderDraft');
    if (draft.expires > Date.now()) return { ...draft, article: '', initialMode: 'selection' };
  }
  if (new URLSearchParams(location.search).has('selection')) return {};
  if (!tab?.id) return {};
  const url = webUrl(tab.url);
  const summary = { url: url?.href, title: tab.title ?? '', article: '', selection: '' };
  if (url && /\.pdf$/i.test(url.pathname)) return { ...summary, initialMode: 'pdf' };
  try {
    await browser.scripting.executeScript({ target: { tabId: tab.id }, files: ['capture.js'] });
    const result = await browser.tabs.sendMessage(tab.id, { type: 'openreader.capture' }, { frameId: 0 });
    if (result?.error) return { ...summary, notice: result.error };
    return result?.value ?? summary;
  } catch {
    return { ...summary, notice: 'This tab doesn’t allow text capture. Try a link or open an ordinary web page.' };
  }
}

export async function activePlaybackArticle(instance) {
  if (isPreview) return { ...demoPage, tabId: -1 };
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (tab?.incognito) return {};
  const url = webUrl(tab?.url);
  if (tab?.id === undefined || !url) return {};
  if (url.origin === instance && /^\/(app|html|pdf|epub)(\/|$)/.test(url.pathname)) return { readerTab: true };
  try {
    await browser.scripting.executeScript({ target: { tabId: tab.id }, files: ['article-playback-content.js'] });
    const probe = await browser.tabs.sendMessage(tab.id, { type: 'openreader.document.probe', includeArticle: true }, { frameId: 0 });
    if (!probe?.supported || !probe.capture?.article) return {};
    return { ...probe.capture, tabId: tab.id };
  } catch {
    return {};
  }
}

export async function startPagePlayback(article, session, folderId) {
  if (isPreview) return { supported: true };
  await browser.scripting.insertCSS({ target: { tabId: article.tabId }, files: ['article-highlight.css'] });
  return rpc('startArticlePlayback', { tabId: article.tabId, article: { ...article, folderId },
    origin: session.origin, accountId: session.accountId, connectionId: session.connectionId });
}

export async function openInstance(origin, target, reuse = false) {
  const url = instanceUrl(target, origin);
  if (isPreview) return window.open(url, '_blank', 'noopener');
  if (reuse) {
    const targetUrl = new URL(url);
    const matches = (await browser.tabs.query({ url: hostPermission(origin) })).filter(tab => {
      if (tab.incognito) return false;
      try {
        const local = new URL(tab.url);
        return local.origin === origin && local.pathname === targetUrl.pathname;
      } catch { return false; }
    });
    if (matches.length === 1 && matches[0].id !== undefined) {
      await browser.tabs.update(matches[0].id, { active: true });
      if (matches[0].windowId !== undefined) await browser.windows?.update(matches[0].windowId, { focused: true }).catch(() => {});
      return;
    }
  }
  await browser.tabs.create({ url });
}

export async function openExistingReader(origin) {
  if (!isPreview) {
    const candidates = (await browser.tabs.query({ url: hostPermission(origin) })).filter(tab => {
      if (tab.incognito) return false;
      try {
        const url = new URL(tab.url);
        return url.origin === origin && /^\/(html|pdf|epub)\/[a-f0-9]{64}\/?$/i.test(url.pathname);
      } catch { return false; }
    });
    if (candidates.length === 1 && candidates[0].id !== undefined) {
      await browser.tabs.update(candidates[0].id, { active: true });
      if (candidates[0].windowId !== undefined) await browser.windows?.update(candidates[0].windowId, { focused: true }).catch(() => {});
      return;
    }
  }
  await openInstance(origin, '/app');
}

export function savedUrl(document) {
  if (document.webUrl) return document.webUrl;
  const route = { html: 'html', epub: 'epub', pdf: 'pdf', docx: 'html' }[document.type];
  return route ? '/' + route + '/' + encodeURIComponent(document.id) : '/app';
}

function accountPreference(session, name) {
  return session.accountId ? 'openreader.' + name + ':' + session.origin + ':' + session.accountId : null;
}

export async function preferredFolder(session, value) {
  if (isPreview) return '';
  const key = accountPreference(session, 'folder');
  if (!key) return '';
  if (value !== undefined) await browser.storage.local.set({ [key]: value });
  return (await browser.storage.local.get(key))[key] || '';
}

export async function uploadPdf(session, file, title) {
  if (isPreview) return 'preview';
  const { origin, accountId, connectionId } = session;
  const name = (title.trim().replace(/\.pdf$/i, '') || file.name.replace(/\.pdf$/i, '')) + '.pdf';
  const upload = await rpc('preparePdf', { origin, accountId, connectionId, file: { name, size: file.size, lastModified: file.lastModified } });
  const url = new URL(upload.url);
  // Never forward an instance bearer token to a separate storage origin.
  if (upload.headers.Authorization && url.origin !== origin) throw new Error('The transfer address changed.');
  const uploadOrigin = url.origin !== origin ? hostPermission(url.origin) : null;
  if (!uploadOrigin || await browser.permissions.contains({ origins: [uploadOrigin] })) {
    return transferPdf(upload, file);
  }
  // Permission requests require a fresh click. Keep the existing upload receipt
  // so granting permission does not start a second intake operation.
  const authorizeUpload = () => browser.permissions.request({ origins: [uploadOrigin] });
  const resumeUpload = async () => {
    const current = await rpc('status');
    if (!current.connected || !sameConnection(current, { origin, accountId, connectionId })) {
      throw new Error('The active connection changed. Try again.');
    }
    if (Number.isFinite(upload.expiresAt) && upload.expiresAt <= Date.now()) {
      // A new signed URL may use a different host, so check permission again.
      return uploadPdf(current, file, title);
    }
    return transferPdf(upload, file);
  };
  throw Object.assign(new Error('Allow access to the storage host to transfer this PDF.'), {
    uploadHost: url.host, authorizeUpload, resumeUpload,
  });
}

async function transferPdf(upload, file) {
  let response;
  try {
    response = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: file,
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(120000) });
  } catch {
    throw new Error('This browser couldn’t transfer the PDF. You can upload the same file from the OpenReader library.');
  }
  if (!response.ok) throw new Error('The PDF transfer failed. Try again or upload it from the OpenReader library.');
  return upload.id;
}
