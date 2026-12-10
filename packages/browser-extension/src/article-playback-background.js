import { findOrSaveArticleDocument } from './article-document.js';
import { instanceUrl, sameConnection } from './api.js';
import { PLAYBACK_CURSOR_READ_LIMIT } from '../../../src/lib/client/tts/playback-control';

const KEY = 'openreaderDocumentPlayback';
const FRAME = 'article-player.html';

/** The article tab renders ranges; only the extension frame receives worker URLs. */
export function registerDocumentArticlePlayback(browser, apiCall, getConnection) {
  const storage = browser.storage.session ?? browser.storage.local;
  const active = async () => (await storage.get(KEY))[KEY] ?? null;
  const toArticle = (tabId, message) => browser.tabs.sendMessage(tabId, message, { frameId: 0 });
  let transitions = Promise.resolve();
  const ordered = (job) => {
    const next = transitions.then(job);
    transitions = next.catch(() => {});
    return next;
  };
  const pendingCursors = new Map();
  const waitForCursor = owner => pendingCursors.get(owner.id)?.catch(() => {});
  async function settle(owner, cursor) {
    if (!owner.sessionId) return;
    await waitForCursor(owner);
    const current = await active();
    const last = cursor ?? (current?.id === owner.id ? current.cursor : owner.cursor);
    if (!last) return;
    await apiCall('/documents/' + owner.documentId + '/playback/sessions/' + encodeURIComponent(owner.sessionId) + '/cursor',
      { ...last, playbackActive: false }, owner.connection).catch(() => {});
  }

  async function stopCurrent() {
    const owner = await active();
    if (!owner) return;
    await toArticle(owner.tabId, { type: 'openreader.document.stop', id: owner.id }).catch(() => {});
    await settle(owner);
    if ((await active())?.id === owner.id) await storage.remove(KEY);
  }

  const cleanupTab = tabId => void ordered(async () => {
    const owner = await active();
    if (owner?.tabId === tabId) await stopCurrent();
  }).catch(() => {});
  browser.tabs.onRemoved?.addListener(cleanupTab);
  browser.tabs.onUpdated?.addListener((tabId, change) => {
    if (change.status === 'loading') cleanupTab(tabId);
  });

  async function popupOwner(message, sender) {
    if (sender.url !== browser.runtime.getURL('index.html')) throw new Error('Open the extension to change playback settings.');
    const owner = await active();
    if (!owner || owner.id !== message.playerId || !sameConnection(owner.connection, message)) {
      throw new Error('That article is no longer active.');
    }
    return owner;
  }
  // Only the injected, top-level script of the actual mounted article can
  // report that the reader scrolled away. The page has no DOM message bridge.
  browser.runtime.onMessage.addListener((message, sender) => {
    if (message?.action !== 'articleNavigationChanged' || sender.id !== browser.runtime.id
        || (sender.frameId !== undefined && sender.frameId !== 0) || !Number.isSafeInteger(message.revision) || message.revision < 1) return;
    void active().then(owner => {
      if (!owner || owner.id !== message.id || owner.tabId !== sender.tab?.id
          || (sender.frameId === undefined && sender.url !== owner.articleUrl)) return;
      return storage.set({ openreaderDocumentFollowChange: { id: owner.id, following: false, revision: message.revision } });
    }).catch(() => {});
  });
  const methods = {
    async articleVoiceSettings(message, sender) {
      const owner = await popupOwner(message, sender);
      const base = '/documents/' + owner.documentId + '/playback/voice';
      const [settings, catalogue] = await Promise.all([
        apiCall(base, undefined, owner.connection),
        apiCall('/providers', undefined, owner.connection),
      ]);
      return { settings, providers: catalogue.data };
    },
    async articleVoiceOptions(message, sender) {
      const owner = await popupOwner(message, sender);
      const query = new URLSearchParams({ provider: message.provider, model: message.model });
      return apiCall('/voices?' + query, undefined, owner.connection);
    },
    putArticleVoice: (message, sender) => ordered(async () => {
      const owner = await popupOwner(message, sender);
      const settings = await apiCall('/documents/' + owner.documentId + '/playback/voice',
        { selection: message.selection, modelSpeed: message.modelSpeed, expectedOverride: message.expectedOverride }, owner.connection, 'PUT');
      const latest = await active();
      if (latest?.id === owner.id) await storage.set({ openreaderDocumentVoiceChange: { id: owner.id, revision: crypto.randomUUID() } });
      return settings;
    }),
    async articlePlaybackStatus() {
      const owner = await active();
      if (!owner) return {};
      const current = await toArticle(owner.tabId, { type: 'openreader.document.status', id: owner.id }).catch(() => null);
      return current?.active ? { tabId: owner.tabId, title: current.title, playerId: owner.id } : {};
    },
    async focusArticlePlayback() {
      const current = await methods.articlePlaybackStatus();
      if (current.tabId === undefined) return false;
      const tab = await browser.tabs.update(current.tabId, { active: true });
      if (tab?.windowId !== undefined) await browser.windows?.update(tab.windowId, { focused: true }).catch(() => {});
      return true;
    },
    startArticlePlayback: (message, sender) => {
      if (sender.url !== browser.runtime.getURL('index.html')) return null;
      return ordered(async () => {
        const { tabId, article, origin, connectionId, accountId } = message;
        if (!Number.isInteger(tabId)) throw new Error('Open the article first.');
        const tab = await browser.tabs.get(tabId);
        if (tab.incognito) throw new Error('OpenReader is unavailable in private windows.');
        if (!tab.url || tab.url !== article?.url) throw new Error('This tab changed. Open the extension again.');
        const prepared = await toArticle(tabId, { type: 'openreader.document.probe' }).catch(() => null);
        if (!prepared?.supported) return { supported: false };
        const connection = { origin, connectionId, accountId };
        if ((await getConnection()).readerEnabled) {
          const current = await apiCall('/reader?mode=shared-live', undefined, connection).catch(error => {
            if (error.status === 404 || error.status === 403) return null;
            throw error;
          });
          if (current?.source === 'live' && current.open === 'reader'
              && (current.playback === 'playing' || current.playback === 'preparing')) {
            const paused = await apiCall('/reader/commands', { type: 'pause', documentId: current.document.id }, connection);
            if (!['done', 'not_open'].includes(paused.outcome)) {
              throw new Error('Pause the OpenReader tab before starting playback here.');
            }
          }
        }
        // Both actions use the same library document. Existing copies keep
        // their name, folder, article version and already-generated audio.
        const { document } = await findOrSaveArticleDocument(article, {
          get: id => apiCall('/documents/' + id, undefined, connection),
          save: payload => apiCall('/documents', payload, connection),
        });
        await stopCurrent();
        const owner = { id: crypto.randomUUID(), launch: crypto.randomUUID(), tabId, articleUrl: tab.url, documentId: document.id, sessionId: null, connection };
        await storage.set({ [KEY]: owner });
        try {
          const result = await toArticle(tabId, { type: 'openreader.document.mount', id: owner.id, launch: owner.launch });
          if (!result?.supported) await storage.remove(KEY);
          return result?.supported ? { ...result, playerId: owner.id } : result;
        } catch (error) {
          await storage.remove(KEY);
          throw error;
        }
      });

    },
    stopArticlePlayback: () => ordered(stopCurrent),
    async articleFrame(message, sender) {
      // Safari and Chromium disagree on how a DOM MessagePort crosses this
      // origin. Authenticate every request at the extension runtime instead.
      // The URL fragment bootstraps only this rendered player; the private
      // grant, account credentials and worker URLs never cross into the page.
      if (sender.url?.split('#')[0] !== browser.runtime.getURL(FRAME)) return null;
      const owner = await active();
      if (!owner || owner.launch !== message.launch || (sender.tab?.id !== undefined && owner.tabId !== sender.tab.id)
        || (message.intent !== 'connect' && owner.id !== message.id)) {
        throw new Error('Open the extension to start this article.');
      }
      if (message.intent === 'connect') return { id: owner.id };
      if (message.intent === 'panel') {
        return toArticle(owner.tabId, { type: 'openreader.document.panel', id: owner.id, revision: message.revision, expanded: message.expanded === true });
      }
      if (message.intent === 'voice') {
        return apiCall('/documents/' + owner.documentId + '/playback/voice', undefined, owner.connection);
      }
      const base = '/documents/' + owner.documentId + '/playback';
      if (message.intent === 'prepare') return apiCall(base + '/prepare', {}, owner.connection);
      if (message.intent === 'openReader') {
        const doc = await apiCall('/documents/' + owner.documentId, undefined, owner.connection);
        await browser.tabs.create({ url: instanceUrl(doc.webUrl || '/app', owner.connection.origin) });
        return true;
      }
      if (message.intent === 'map') {
        return toArticle(owner.tabId, { type: 'openreader.document.map', id: owner.id, segments: message.segments });
      }
      if (message.intent === 'word') {
        return toArticle(owner.tabId, { type: 'openreader.document.word', id: owner.id, ordinal: message.ordinal, word: message.word });
      }
      if (message.intent === 'close') return ordered(async () => {
        if ((await active())?.id !== owner.id) return true;
        // Close the UI immediately. The worker pause is settled in the
        // background after any earlier in-flight cursor update.
        await toArticle(owner.tabId, { type: 'openreader.document.close', id: owner.id }).catch(() => {});
        await settle(owner, message.cursor);
        if ((await active())?.id === owner.id) await storage.remove(KEY);
        return true;
      });
      if (message.intent === 'follow') {
        return toArticle(owner.tabId, { type: 'openreader.document.follow', id: owner.id, enabled: message.enabled === true });
      }
      if (message.intent === 'session') {
        const value = await apiCall(base + '/sessions', message.start, owner.connection);
        if ((await active())?.id !== owner.id) throw new Error('This article is no longer playing.');
        await storage.set({ [KEY]: { ...owner, sessionId: value.sessionId,
          cursor: { sessionInstanceId: value.sessionInstanceId, ordinal: message.start.ordinal } } });
        return value;
      }
      if (!owner.sessionId) throw new Error('The playback session needs to be prepared.');
      const session = base + '/sessions/' + encodeURIComponent(owner.sessionId);
      if (message.intent === 'cursor') {
        const update = (async () => {
          const result = await apiCall(session + '/cursor', message.cursor, owner.connection);
          const fresh = await active();
          if (fresh?.id === owner.id && fresh.cursor?.ordinal !== message.cursor.ordinal) {
            await storage.set({ [KEY]: { ...fresh, cursor: {
              sessionInstanceId: message.cursor.sessionInstanceId, ordinal: message.cursor.ordinal,
            } } });
          }
          return result;
        })();
        pendingCursors.set(owner.id, update);
        try { return await update; }
        finally { if (pendingCursors.get(owner.id) === update) pendingCursors.delete(owner.id); }
      }
      if (message.intent === 'timeline') {
        const start = message.minOrdinal;
        const query = Number.isSafeInteger(start) && start >= 0
          ? `?minOrdinal=${start}&limit=${PLAYBACK_CURSOR_READ_LIMIT}&rows=window` : '';
        return apiCall(session + '/timeline' + query, undefined, owner.connection);
      }
      if (message.intent === 'eventTicket') {
        const suffix = message.operationId ? '?operationId=' + encodeURIComponent(message.operationId) : '';
        return apiCall(session + '/event-ticket' + suffix, undefined, owner.connection);
      }
      throw new Error('Unknown article playback request.');
    },
  };
  return methods;
}
