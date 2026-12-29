import { StrictMode, createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ReaderPayload } from '@/types/reader-bootstrap';
import type { ReaderDocument } from '@/types/documents';
import type { ReaderType } from '@/types/user-state';
import { queryKeys } from '@/lib/client/query-keys';
import { writeReaderSettings } from '@/lib/client/reader-settings-writes';
import { ApiError } from '@/lib/client/api/http';

const mocks = vi.hoisted(() => ({
  getReaderBootstrap: vi.fn(),
  subscribeReaderBootstrap: vi.fn(),
  ensureCachedDocument: vi.fn(),
  putDocumentSettings: vi.fn(),
}));

vi.mock('@/hooks/useAuthSession', () => ({
  useAuthSession: () => ({ data: { user: { id: 'reader-test-user' } }, isPending: false }),
}));
vi.mock('@/lib/client/api/reader-bootstrap', () => ({
  getReaderBootstrap: (...args: unknown[]) => mocks.getReaderBootstrap(...args),
  subscribeReaderBootstrap: (...args: unknown[]) => mocks.subscribeReaderBootstrap(...args),
}));
vi.mock('@/lib/client/cache/documents', () => ({
  ensureCachedDocument: (...args: unknown[]) => mocks.ensureCachedDocument(...args),
}));
vi.mock('@/lib/client/api/documents', () => ({
  putDocumentSettings: (...args: unknown[]) => mocks.putDocumentSettings(...args),
}));
vi.mock('@/lib/client/api/user-state', () => ({
  putDocumentProgress: vi.fn(async () => undefined),
}));

import { useReaderBootstrap } from '@/hooks/useReaderBootstrap';

function payload(readerType: ReaderType): ReaderPayload {
  const document = {
    id: `doc-${readerType}`,
    name: `fixture.${readerType === 'html' ? 'txt' : readerType}`,
    type: readerType,
    size: 4,
    lastModified: 1,
    contentVersion: 'content-v1',
  };
  const base = {
    documentId: document.id,
    settings: { schemaVersion: 1 as const, language: 'en' },
    plan: {
      planId: 'plan-v1',
      planObjectKey: 'plans/v1.json',
      planSignature: 'signature-v1',
      sessionId: '',
      documentId: document.id,
      readerType,
      plannedCount: 0,
      segments: [],
    },
    initialPosition: null,
    playback: {
      request: { documentId: document.id, settings: { providerRef: 'openai', providerType: 'openai' as const, ttsModel: 'tts-1', voice: 'alloy', nativeSpeed: 1 } },
      seekLayout: { planId: 'plan-v1', startOrdinal: 0, generationStartOrdinal: 0, status: null, durationMs: 0, segments: [] },
    },
  };
  if (readerType === 'pdf') {
    return {
      ...base,
      readerType,
      document: { ...document, type: 'pdf' },
      layoutUpdateAvailable: false,
      parsedDocument: {
        schemaVersion: 1,
        documentId: document.id,
        parserVersion: 'test',
        parsedAt: 1,
        pages: [],
      },
    };
  }
  if (readerType === 'epub') {
    return { ...base, readerType, document: { ...document, type: 'epub' } };
  }
  return { ...base, readerType, document: { ...document, type: 'html' } };
}

function sourceDocument(readerType: ReaderType): ReaderDocument {
  const base = {
    id: `doc-${readerType}`,
    name: `fixture.${readerType === 'html' ? 'txt' : readerType}`,
    size: 4,
    lastModified: 1,
    contentVersion: 'content-v1',
  };
  if (readerType === 'html') return { ...base, type: 'html', data: 'Text' };
  if (readerType === 'epub') return { ...base, type: 'epub', data: new ArrayBuffer(4) };
  return { ...base, type: 'pdf', data: new ArrayBuffer(4) };
}

type BootstrapHook = ReturnType<typeof useReaderBootstrap>;
let latest: BootstrapHook | null = null;

function BootstrapProbe({ documentId, nonce }: { documentId: string; nonce: number }) {
  latest = useReaderBootstrap(documentId);
  return createElement('div', {
    'data-source-status': latest.documentSource.status,
    'data-nonce': nonce,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

let root: Root;
let container: HTMLElement;
let queryClient: QueryClient;
let restoreDom: (() => void) | null = null;

function defineGlobal(name: string, value: unknown) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  }
  throw new Error('Timed out waiting for reader query state');
}

beforeEach(() => {
  const parsed = parseHTML('<html><body><div id="root"></div></body></html>');
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({
    window: parsed.window,
    document: parsed.document,
    Node: parsed.window.Node,
    Element: parsed.window.Element,
    HTMLElement: parsed.window.HTMLElement,
    Event: parsed.window.Event,
    navigator: parsed.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    defineGlobal(name, value);
  }
  restoreDom = () => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  };
  container = parsed.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  latest = null;
  mocks.getReaderBootstrap.mockReset();
  mocks.subscribeReaderBootstrap.mockReset();
  mocks.subscribeReaderBootstrap.mockReturnValue(() => undefined);
  mocks.ensureCachedDocument.mockReset();
  mocks.putDocumentSettings.mockReset();
  mocks.putDocumentSettings.mockImplementation(async (_id, settings) => ({ settings }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  queryClient.clear();
  await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  restoreDom?.();
  restoreDom = null;
});

function renderProbe(readerType: ReaderType, nonce: number) {
  return root.render(createElement(
    StrictMode,
    null,
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(BootstrapProbe, { documentId: `doc-${readerType}`, nonce }),
    ),
  ));
}

test('an appearance save after an acknowledged book voice save keeps the new voice', async () => {
  const initial = payload('pdf');
  initial.settings.presentation = { showsLayout: true };
  mocks.getReaderBootstrap.mockResolvedValueOnce({ status: 'ready', payload: initial });
  mocks.ensureCachedDocument.mockResolvedValue(sourceDocument('pdf'));
  await act(async () => renderProbe('pdf', 0));
  await waitFor(() => latest?.documentSource.status === 'ready');
  await act(async () => { await latest!.updateReaderSettings({ presentation: {} }); });
  const voiceOverride = { providerRef: 'fish', ttsModel: 's2.1-pro-free', voice: 'clone:new' };
  // The voice save goes through the playback controller, not this hook.
  await act(async () => { await writeReaderSettings(queryClient, 'reader-test-user', 'doc-pdf',
    { ...initial.settings, presentation: {}, voiceOverride }); });
  await act(async () => { await latest!.updateReaderSettings({ presentation: { showsLayout: true } }); });
  const last = mocks.putDocumentSettings.mock.calls.at(-1);
  expect(last?.[1]).toEqual({ presentation: { showsLayout: true } });
  expect(last?.[2]).toMatchObject({ appearanceOnly: true, expectedOwnerUserId: 'reader-test-user' });
});

test('retry adopts a new pending operation when settings refetch failed over cached ready data', async () => {
  const initial = payload('pdf');
  mocks.getReaderBootstrap.mockResolvedValueOnce({ status: 'ready', payload: initial });
  mocks.ensureCachedDocument.mockResolvedValue(sourceDocument('pdf'));
  await act(async () => renderProbe('pdf', 0));
  await waitFor(() => latest?.documentSource.status === 'ready');
  mocks.getReaderBootstrap.mockRejectedValueOnce(new Error('Settings refetch failed'));
  await act(async () => {
    await expect(latest!.updateSettings({ ...initial.settings, language: 'de' })).rejects.toThrow('Settings refetch failed');
  });
  await waitFor(() => latest?.replanError?.message === 'Settings refetch failed');
  mocks.getReaderBootstrap.mockResolvedValueOnce({ status: 'pending', operationId: 'retry-operation' });
  await act(async () => { await latest!.retry(); });
  await waitFor(() => mocks.subscribeReaderBootstrap.mock.calls.length > 0);
  expect(queryClient.getQueryData(queryKeys.readerBootstrap('reader-test-user', 'doc-pdf')))
    .toMatchObject({ status: 'pending', operationId: 'retry-operation' });
});

test.each(['http', 'sse'])('a delayed %s replan cannot undo a newer appearance or EQ save', async (delivery) => {
  const initial = payload('pdf');
  initial.settings.presentation = { showsLayout: true };
  initial.settings.playbackEq = { enabled: true, lowDb: 3 };
  initial.settings.pdf = { skipBlockKinds: ['header'] };
  mocks.getReaderBootstrap.mockResolvedValueOnce({ status: 'ready', payload: initial });
  mocks.ensureCachedDocument.mockResolvedValue(sourceDocument('pdf'));
  await act(async () => renderProbe('pdf', 0));
  await waitFor(() => latest?.documentSource.status === 'ready');
  const pending = deferred<import('@/types/reader-bootstrap').ReaderBootstrapResult>();
  mocks.getReaderBootstrap.mockReturnValueOnce(pending.promise);
  let saving: Promise<void> | undefined;
  await act(async () => { saving = latest!.updateSettings({ ...initial.settings, pdf: { skipBlockKinds: [] } }); });
  await waitFor(() => mocks.getReaderBootstrap.mock.calls.length === 2);
  await act(async () => { await latest!.updateReaderSettings({ presentation: {}, playbackEq: { enabled: false } }); });
  expect(mocks.putDocumentSettings.mock.calls.at(-1)?.[1]).toEqual({ presentation: {}, playbackEq: { enabled: false } });
  if (delivery === 'http') {
    await act(async () => { pending.resolve({ status: 'ready', payload: initial }); await saving; });
  } else {
    await act(async () => { pending.resolve({ status: 'pending', operationId: 'replan' }); await saving; });
    await waitFor(() => mocks.subscribeReaderBootstrap.mock.calls.length > 0);
    const snapshot = mocks.subscribeReaderBootstrap.mock.calls.at(-1)![1] as (value: unknown) => void;
    await act(async () => snapshot({ status: 'ready', payload: initial }));
  }
  await waitFor(() => latest?.result.status === 'ready' && latest.result.payload.settings.presentation?.showsLayout === undefined);
  if (latest!.result.status === 'ready') {
    expect(latest!.result.payload.settings.presentation).toEqual({});
    expect(latest!.result.payload.settings.playbackEq).toEqual({ enabled: false });
  }
});

test.each(['http', 'sse'])('a delayed %s bootstrap on a reopened reader keeps an older mount\'s newer EQ commit', async (delivery) => {
  const initial = payload('pdf');
  initial.settings.playbackEq = { enabled: true, lowDb: 1 };
  const saved = { ...initial.settings, playbackEq: { enabled: true, lowDb: 3 } };
  const key = queryKeys.readerBootstrap('reader-test-user', 'doc-pdf');
  mocks.getReaderBootstrap.mockResolvedValueOnce({ status: 'ready', payload: initial });
  mocks.ensureCachedDocument.mockResolvedValue(sourceDocument('pdf'));
  await act(async () => renderProbe('pdf', 0));
  await waitFor(() => latest?.documentSource.status === 'ready');

  const writing = deferred<{ settings: typeof saved }>();
  mocks.putDocumentSettings.mockReturnValueOnce(writing.promise);
  let save!: Promise<void>;
  await act(async () => { save = latest!.updateReaderSettings({ playbackEq: saved.playbackEq }); });
  await waitFor(() => mocks.putDocumentSettings.mock.calls.length === 1);
  await act(async () => root.render(null));
  await waitFor(() => queryClient.getQueryState(key) === undefined);

  const reading = deferred<import('@/types/reader-bootstrap').ReaderBootstrapResult>();
  mocks.getReaderBootstrap.mockReturnValueOnce(reading.promise);
  await act(async () => renderProbe('pdf', 1));
  await waitFor(() => mocks.getReaderBootstrap.mock.calls.length === 2);
  if (delivery === 'sse') {
    await act(async () => reading.resolve({ status: 'pending', operationId: 'reopened' }));
    await waitFor(() => mocks.subscribeReaderBootstrap.mock.calls.length === 1);
  }
  await act(async () => { writing.resolve({ settings: saved }); await save; });
  const stale = { status: 'ready' as const, payload: initial };
  if (delivery === 'http') {
    await act(async () => reading.resolve(stale));
  } else {
    const snapshot = mocks.subscribeReaderBootstrap.mock.calls.at(-1)![1] as (value: unknown) => void;
    await act(async () => snapshot(stale));
  }
  await waitFor(() => latest?.documentSource.status === 'ready');
  expect(latest!.result.status === 'ready' && latest!.result.payload.settings.playbackEq).toEqual(saved.playbackEq);

  // A new read started after the commit must not be pinned to that value.
  const later = { ...initial, settings: { ...initial.settings, playbackEq: {} } };
  mocks.getReaderBootstrap.mockResolvedValueOnce({ status: 'ready', payload: later });
  await act(async () => latest!.retry());
  await waitFor(() => latest?.result.status === 'ready' && Object.keys(latest.result.payload.settings.playbackEq ?? {}).length === 0);
  expect(latest!.result.status === 'ready' && latest!.result.payload.settings.playbackEq).toEqual({});
});

test('an appearance save while the open reader replans succeeds without waiting for the plan', async () => {
  const initial = payload('pdf');
  initial.settings.pdf = { skipBlockKinds: ['header'] };
  mocks.getReaderBootstrap.mockResolvedValueOnce({ status: 'ready', payload: initial });
  mocks.ensureCachedDocument.mockResolvedValue(sourceDocument('pdf'));
  await act(async () => renderProbe('pdf', 0));
  await waitFor(() => latest?.documentSource.status === 'ready');
  mocks.getReaderBootstrap.mockResolvedValueOnce({ status: 'pending', operationId: 'replan' });
  await act(async () => { await latest!.updateSettings({ ...initial.settings, pdf: { skipBlockKinds: [] } }); });
  await waitFor(() => latest?.replanning === true);
  await act(async () => { await latest!.updateReaderSettings({ presentation: { showsLayout: true } }); });
  expect(mocks.putDocumentSettings.mock.calls.at(-1)?.[1]).toEqual({ presentation: { showsLayout: true } });
  // The reader still shows its retained result while it replans; the change shows there too.
  await act(async () => { await latest!.updateReaderSettings({ shareWithApps: false }); });
  expect(latest!.replanning).toBe(true);
  expect(latest!.result.status === 'ready' && latest!.result.payload.settings.shareWithApps).toBe(false);
});

test('reader settings saves run one at a time and send only the fields they change', async () => {
  mocks.getReaderBootstrap.mockResolvedValueOnce({ status: 'ready', payload: payload('pdf') });
  mocks.ensureCachedDocument.mockResolvedValue(sourceDocument('pdf'));
  await act(async () => renderProbe('pdf', 0));
  await waitFor(() => latest?.documentSource.status === 'ready');
  const slow = deferred<{ settings: import('@/types/document-settings').DocumentSettings }>();
  mocks.putDocumentSettings.mockImplementationOnce(async (_id, settings) => { await slow.promise; return { settings }; });
  let appearance: Promise<void> | undefined;
  let sharing: Promise<void> | undefined;
  await act(async () => {
    appearance = latest!.updateReaderSettings({ presentation: { showsLayout: true } });
    sharing = latest!.updateReaderSettings({ shareWithApps: false });
  });
  // A slower appearance save can't land after turning sharing off and undo it.
  expect(mocks.putDocumentSettings).toHaveBeenCalledTimes(1);
  await act(async () => { slow.resolve({ settings: payload('pdf').settings }); await appearance; await sharing; });
  const [first, second] = mocks.putDocumentSettings.mock.calls.map(call => call[1]);
  expect(first).toEqual({ presentation: { showsLayout: true } });
  expect(second).toEqual({ shareWithApps: false });
});

test('a reader settings save queued before opening another document still saves to its own', async () => {
  mocks.getReaderBootstrap.mockImplementation(async (id: string) => ({ status: 'ready', payload: payload(id === 'doc-epub' ? 'epub' : 'pdf') }));
  mocks.ensureCachedDocument.mockImplementation(async (metadata: { type: string }) => sourceDocument(metadata.type === 'epub' ? 'epub' : 'pdf'));
  await act(async () => renderProbe('pdf', 0));
  await waitFor(() => latest?.documentSource.status === 'ready');
  const slow = deferred<{ settings: import('@/types/document-settings').DocumentSettings }>();
  mocks.putDocumentSettings.mockImplementationOnce(async (_id, settings) => { await slow.promise; return { settings }; });
  let appearance: Promise<void> | undefined;
  let sharing: Promise<void> | undefined;
  await act(async () => {
    appearance = latest!.updateReaderSettings({ presentation: { showsLayout: true } });
    sharing = latest!.updateReaderSettings({ shareWithApps: false });
  });
  await act(async () => renderProbe('epub', 0));
  await act(async () => { slow.resolve({ settings: payload('pdf').settings }); await appearance; await sharing; });
  expect(mocks.putDocumentSettings.mock.calls.map(call => call[0])).toEqual(['doc-pdf', 'doc-pdf']);
});

test.each(['presentation', 'playbackEq'] as const)('a held %s acknowledgement cannot overtake a reopened reader\'s other setting', async (firstField) => {
  const initial = payload('pdf');
  initial.settings.playbackEq = { enabled: true, lowDb: 1 };
  initial.settings.presentation = { showsLayout: true };
  let stored = initial.settings;
  mocks.getReaderBootstrap.mockImplementation(async () => ({ status: 'ready', payload: { ...initial, settings: stored } }));
  mocks.ensureCachedDocument.mockResolvedValue(sourceDocument('pdf'));
  await act(async () => renderProbe('pdf', 0));
  await waitFor(() => latest?.documentSource.status === 'ready');
  const presentation = { presentation: { showsLayout: false } };
  const equalizer = { playbackEq: { enabled: true, lowDb: 3 } };
  const first = firstField === 'presentation' ? presentation : equalizer;
  const second = firstField === 'presentation' ? equalizer : presentation;
  const held = deferred<void>();
  // The first write has already committed on the server but its response is held.
  // Any second dispatch before that acknowledgement would be a stale-response race.
  mocks.putDocumentSettings.mockImplementation(async (_id, patch) => {
    stored = { ...stored, ...patch };
    const acknowledgement = stored;
    if (mocks.putDocumentSettings.mock.calls.length === 1) await held.promise;
    return { settings: acknowledgement, applied: true };
  });
  let oldWrite!: Promise<void>;
  await act(async () => { oldWrite = latest!.updateReaderSettings(first); });
  await waitFor(() => mocks.putDocumentSettings.mock.calls.length === 1);
  await act(async () => root.render(null));
  await waitFor(() => queryClient.getQueryState(queryKeys.readerBootstrap('reader-test-user', 'doc-pdf')) === undefined);
  await act(async () => renderProbe('pdf', 1));
  await waitFor(() => latest?.documentSource.status === 'ready');
  let newWrite!: Promise<void>;
  await act(async () => { newWrite = latest!.updateReaderSettings(second); });
  expect(mocks.putDocumentSettings.mock.calls).toHaveLength(1);
  await act(async () => { held.resolve(); await oldWrite; await newWrite; });
  expect(mocks.putDocumentSettings.mock.calls.map(call => call[1])).toEqual([first, second]);
  const expected = { ...initial.settings, ...presentation, ...equalizer };
  expect(stored).toEqual(expected);
  await waitFor(() => latest?.result.status === 'ready' && latest.result.payload.settings.playbackEq?.lowDb === 3);
  expect(latest!.result.status === 'ready' && latest!.result.payload.settings).toEqual(expected);
  await act(async () => latest!.retry());
  expect(latest!.result.status === 'ready' && latest!.result.payload.settings).toEqual(expected);
});

test('full and partial settings share a writer, but different accounts and books do not', async () => {
  const initial = payload('pdf').settings;
  const held = deferred<void>();
  mocks.putDocumentSettings.mockImplementation(async (_id, settings, options) => {
    if (settings.language === 'de') await held.promise;
    return { settings: { ...initial, ...settings }, applied: true };
  });
  const speech = writeReaderSettings(queryClient, 'old-account', 'shared-book', { ...initial, language: 'de' });
  const equalizer = writeReaderSettings(queryClient, 'old-account', 'shared-book', { playbackEq: { lowDb: 3 } }, { appearanceOnly: true });
  const otherAccount = writeReaderSettings(queryClient, 'new-account', 'shared-book', { playbackEq: { lowDb: -1 } }, { appearanceOnly: true });
  const otherBook = writeReaderSettings(queryClient, 'old-account', 'other-book', { playbackEq: { lowDb: -2 } }, { appearanceOnly: true });
  await act(async () => { await otherAccount; await otherBook; });
  expect(mocks.putDocumentSettings.mock.calls.map(([id, settings, options]) => [id, settings, options.expectedOwnerUserId])).toEqual([
    ['shared-book', { ...initial, language: 'de' }, 'old-account'],
    ['shared-book', { playbackEq: { lowDb: -1 } }, 'new-account'],
    ['other-book', { playbackEq: { lowDb: -2 } }, 'old-account'],
  ]);
  await act(async () => { held.resolve(); await speech; await equalizer; });
  expect(mocks.putDocumentSettings.mock.calls.at(-1)?.slice(0, 2)).toEqual(['shared-book', { playbackEq: { lowDb: 3 } }]);
  expect(mocks.putDocumentSettings.mock.calls.at(-1)?.[2]).toMatchObject({ appearanceOnly: true, expectedOwnerUserId: 'old-account' });
});

test('a failed settings writer releases its tail and the next same-book write saves', async () => {
  const first = deferred<never>();
  mocks.putDocumentSettings.mockReturnValueOnce(first.promise);
  const old = writeReaderSettings(queryClient, 'account', 'book', { playbackEq: { lowDb: 1 } }, { appearanceOnly: true }).catch(error => error);
  const next = writeReaderSettings(queryClient, 'account', 'book', { playbackEq: { lowDb: 2 } }, { appearanceOnly: true });
  await act(async () => {});
  expect(mocks.putDocumentSettings.mock.calls).toHaveLength(1);
  await act(async () => { first.reject(new Error('offline')); await old; await next; });
  expect(mocks.putDocumentSettings.mock.calls).toHaveLength(2);
  await act(async () => { await writeReaderSettings(queryClient, 'account', 'book', { playbackEq: { lowDb: 3 } }, { appearanceOnly: true }); });
  expect(mocks.putDocumentSettings.mock.calls).toHaveLength(3);
});


test('one book or account clock watermark cannot affect another owner after correcting the clock', async () => {
  const realTime = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(realTime + 600_000);
  try {
    const key = queryKeys.readerBootstrap('account', 'book');
    queryClient.setQueryData(key, { status: 'ready', payload: payload('pdf') });
    await writeReaderSettings(queryClient, 'account', 'book', { playbackEq: { lowDb: 1 } }, { appearanceOnly: true });
    const firstTime = mocks.putDocumentSettings.mock.calls[0][2].clientUpdatedAtMs;
    clock.mockReturnValue(realTime);
    await writeReaderSettings(queryClient, 'account', 'other-book', { playbackEq: { lowDb: 2 } }, { appearanceOnly: true });
    await writeReaderSettings(queryClient, 'other-account', 'book', { playbackEq: { lowDb: 3 } }, { appearanceOnly: true });
    await writeReaderSettings(queryClient, 'account', 'book', { playbackEq: { lowDb: 4 } }, { appearanceOnly: true });
    const [, otherBook, otherAccount, sameOwner] = mocks.putDocumentSettings.mock.calls.map(call => call[2].clientUpdatedAtMs);
    expect(otherBook).toBe(realTime);
    expect(otherAccount).toBe(realTime);
    expect(sameOwner).toBeGreaterThan(firstTime);
  } finally {
    clock.mockRestore();
  }
});

test('reopening an idle book restores its stored revision, then learns a newer rejected revision', async () => {
  const realTime = Date.now();
  const storedRevision = realTime + 600_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(realTime);
  try {
    const key = queryKeys.readerBootstrap('account', 'book');
    const initial = payload('pdf');
    queryClient.setQueryData(key, { status: 'ready', payload: { ...initial, settingsRevision: storedRevision } });
    queryClient.removeQueries({ queryKey: key });
    queryClient.setQueryData(key, { status: 'ready', payload: { ...initial, settingsRevision: storedRevision } });
    const serverRevision = storedRevision + 10;
    mocks.putDocumentSettings.mockResolvedValueOnce({ settings: initial.settings, clientUpdatedAtMs: serverRevision, applied: false });
    const rejected = await writeReaderSettings(queryClient, 'account', 'book', { ...initial.settings, language: 'de' });
    expect(rejected.applied).toBe(false);
    expect(mocks.putDocumentSettings.mock.calls[0][2].clientUpdatedAtMs).toBeGreaterThan(storedRevision);
    await writeReaderSettings(queryClient, 'account', 'book', { playbackEq: { lowDb: 1 } }, { appearanceOnly: true });
    expect(mocks.putDocumentSettings.mock.calls[1][2].clientUpdatedAtMs).toBeGreaterThan(serverRevision);
  } finally {
    clock.mockRestore();
  }
});

test('a known HTTP rejection whose error body times out is not replayed', async () => {
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  try {
    mocks.putDocumentSettings.mockImplementationOnce(async () => {
      controller.abort();
      throw new ApiError('Account changed', 409);
    });
    await expect(writeReaderSettings(queryClient, 'account', 'book', { playbackEq: { lowDb: 1 } }, { appearanceOnly: true }))
      .rejects.toMatchObject({ name: 'ApiError', status: 409 });
    expect(mocks.putDocumentSettings.mock.calls).toHaveLength(1);
  } finally {
    timeout.mockRestore();
  }
});

test('a timed-out save replays the same revision before dispatching the next write', async () => {
  const deadlines: AbortController[] = [];
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  try {
    mocks.putDocumentSettings.mockImplementationOnce((_id, _settings, { signal }) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
    const replay = deferred<{ settings: unknown }>();
    mocks.putDocumentSettings.mockReturnValueOnce(replay.promise);
    const first = writeReaderSettings(queryClient, 'account', 'book', { playbackEq: { lowDb: 1 } }, { appearanceOnly: true });
    const next = writeReaderSettings(queryClient, 'account', 'book', { playbackEq: { lowDb: 2 } }, { appearanceOnly: true });
    await act(async () => {});
    expect(mocks.putDocumentSettings.mock.calls).toHaveLength(1);
    await act(async () => deadlines[0].abort());
    expect(mocks.putDocumentSettings.mock.calls).toHaveLength(2);
    const [original, retry] = mocks.putDocumentSettings.mock.calls;
    expect(retry.slice(0, 2)).toEqual(original.slice(0, 2));
    expect(retry[2].clientUpdatedAtMs).toBe(original[2].clientUpdatedAtMs);
    expect(retry[2].signal).not.toBe(original[2].signal);
    await act(async () => { replay.resolve({ settings: payload('pdf').settings }); await first; await next; });
    expect(mocks.putDocumentSettings.mock.calls).toHaveLength(3);
    expect(mocks.putDocumentSettings.mock.calls[2][2].clientUpdatedAtMs).toBeGreaterThan(retry[2].clientUpdatedAtMs);
    expect(timeout).toHaveBeenCalledWith(30_000);
  } finally {
    timeout.mockRestore();
  }
});

test('two timed-out attempts surface uncertainty and release the writer for a later revision', async () => {
  const deadlines: AbortController[] = [];
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  try {
    const stall = (_id: string, _settings: unknown, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    mocks.putDocumentSettings.mockImplementationOnce(stall).mockImplementationOnce(stall);
    const first = writeReaderSettings(queryClient, 'account', 'book', { playbackEq: { lowDb: 1 } }, { appearanceOnly: true }).catch(error => error);
    const next = writeReaderSettings(queryClient, 'account', 'book', { playbackEq: { lowDb: 2 } }, { appearanceOnly: true });
    await act(async () => {});
    await act(async () => deadlines[0].abort());
    expect(mocks.putDocumentSettings.mock.calls).toHaveLength(2);
    await act(async () => { deadlines[1].abort(); await first; await next; });
    expect(await first).toMatchObject({ message: 'Could not confirm saved reader settings. Reopen the book to check them.' });
    expect(mocks.putDocumentSettings.mock.calls).toHaveLength(3);
    const [original, retry, newer] = mocks.putDocumentSettings.mock.calls.map(call => call[2]);
    expect(retry.clientUpdatedAtMs).toBe(original.clientUpdatedAtMs);
    expect(newer.clientUpdatedAtMs).toBeGreaterThan(retry.clientUpdatedAtMs);
  } finally {
    timeout.mockRestore();
  }
});

describe('reader document source acquisition', () => {
  test('replaces ready state with force-operation progress without a second bootstrap POST', async () => {
    const readyPayload = payload('pdf');
    mocks.getReaderBootstrap.mockResolvedValue({ status: 'ready', payload: readyPayload });
    mocks.ensureCachedDocument.mockResolvedValue(sourceDocument('pdf'));

    await act(async () => renderProbe('pdf', 0));
    await waitFor(() => latest?.documentSource.status === 'ready');

    await act(async () => latest?.restart({
      operationId: 'parse-op',
      progress: {
        kind: 'pdf-parse',
        phase: 'queued',
        pagesParsed: 0,
        totalPages: 0,
      },
    }));
    await waitFor(() => latest?.result.status === 'pending');
    expect(latest?.result).toMatchObject({
      status: 'pending',
      operationId: 'parse-op',
      progress: { phase: 'queued' },
    });
    expect(mocks.getReaderBootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.subscribeReaderBootstrap).toHaveBeenCalledWith(
      'doc-pdf',
      expect.any(Function),
    );

    const onSnapshot = mocks.subscribeReaderBootstrap.mock.calls.at(-1)?.[1] as
      | ((snapshot: unknown) => void)
      | undefined;
    await act(async () => onSnapshot?.({
      status: 'pending',
      progress: {
        kind: 'pdf-parse',
        phase: 'parsing',
        pagesParsed: 2,
        totalPages: 5,
      },
    }));
    await waitFor(() => latest?.result.status === 'pending'
      && latest.result.progress?.phase === 'parsing');
    expect(latest?.result).toMatchObject({
      status: 'pending',
      operationId: 'parse-op',
      progress: { phase: 'parsing', pagesParsed: 2 },
    });

    await act(async () => onSnapshot?.({ status: 'ready', payload: readyPayload }));
    await waitFor(() => latest?.result.status === 'ready');
    expect(latest?.result.status).toBe('ready');
  });

  for (const readerType of ['pdf', 'epub', 'html'] as const) {
    test(`shares one deferred ${readerType} source request across Strict Mode and rerenders`, async () => {
      const pendingSource = deferred<ReaderDocument>();
      mocks.getReaderBootstrap.mockResolvedValue({ status: 'ready', payload: payload(readerType) });
      mocks.ensureCachedDocument.mockReturnValue(pendingSource.promise);

      await act(async () => renderProbe(readerType, 0));
      await waitFor(() => mocks.ensureCachedDocument.mock.calls.length === 1);

      for (let index = 1; index <= 50; index += 1) {
        await act(async () => renderProbe(readerType, index));
      }
      expect(mocks.getReaderBootstrap).toHaveBeenCalledTimes(1);
      expect(mocks.ensureCachedDocument).toHaveBeenCalledTimes(1);

      await act(async () => pendingSource.resolve(sourceDocument(readerType)));
      await waitFor(() => latest?.documentSource.status === 'ready');
      expect(mocks.ensureCachedDocument).toHaveBeenCalledTimes(1);
    });
  }

  test('does not retry a failed source until the explicit source retry command', async () => {
    mocks.getReaderBootstrap.mockResolvedValue({ status: 'ready', payload: payload('pdf') });
    mocks.ensureCachedDocument
      .mockRejectedValueOnce(new Error('source unavailable'))
      .mockResolvedValueOnce(sourceDocument('pdf'));

    await act(async () => renderProbe('pdf', 0));
    await waitFor(() => latest?.documentSource.status === 'error');
    expect(mocks.ensureCachedDocument).toHaveBeenCalledTimes(1);

    for (let index = 1; index <= 20; index += 1) {
      await act(async () => renderProbe('pdf', index));
    }
    expect(mocks.ensureCachedDocument).toHaveBeenCalledTimes(1);

    await act(async () => {
      await latest?.retryDocumentSource();
    });
    await waitFor(() => latest?.documentSource.status === 'ready');
    expect(mocks.ensureCachedDocument).toHaveBeenCalledTimes(2);
  });

  test('uses a new source query only when document content identity changes', async () => {
    mocks.getReaderBootstrap.mockResolvedValue({ status: 'ready', payload: payload('html') });
    mocks.ensureCachedDocument.mockResolvedValue(sourceDocument('html'));

    await act(async () => renderProbe('html', 0));
    await waitFor(() => latest?.documentSource.status === 'ready');
    expect(mocks.ensureCachedDocument).toHaveBeenCalledTimes(1);

    const nextPayload = payload('html');
    nextPayload.document.contentVersion = 'content-v2';
    queryClient.setQueryData(
      queryKeys.readerBootstrap('reader-test-user', 'doc-html'),
      { status: 'ready', payload: nextPayload },
    );
    await act(async () => renderProbe('html', 1));
    await waitFor(() => mocks.ensureCachedDocument.mock.calls.length === 2);
    expect(mocks.ensureCachedDocument).toHaveBeenCalledTimes(2);
  });
});
