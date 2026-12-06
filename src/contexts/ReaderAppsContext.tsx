'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Button, ModalFrame, ModalTitle } from '@/components/ui';
import { useConfig } from '@/contexts/ConfigContext';
import { useAuthSession } from '@/hooks/useAuthSession';
import { useLatestRef } from '@/hooks/useLatestRef';
import { queryKeys } from '@/lib/client/query-keys';
import { unlockPageAudioOnGesture } from '@/lib/client/tts/page-audio';
import { createClientId } from '@/lib/client/id';
import type { ReaderSharingDefault } from '@/lib/shared/reader-sharing';
import type { ReaderType } from '@/types/user-state';

/**
 * The page's link to the connected apps that can see or control the reader.
 * One per tab, in every app page: it finds those apps, holds the tab's
 * stream, answers what they ask of it, and asks the sharing question the first time an app calls
 * before the user has chosen a default.
 */
export type ReaderSharingApp = { id: string; name: string; scopes: string[] };

export type ReaderCommand =
  | { id: string; type: 'goto'; documentId: string; readerType: ReaderType; segmentKey: string | null; page: number | null }
  | { id: string; type: 'play'; documentId: string }
  | { id: string; type: 'pause'; documentId: string };

export type ReaderCommandOutcome = 'done' | 'needs_user_gesture' | 'not_found' | 'failed';

/** What a page shows an app that asks. */
export type ReaderState = {
  documentId: string | null;
  readerType: ReaderType | null;
  segmentKey: string | null;
  segmentOrdinal: number | null;
  page: number | null;
  sentence: string | null;
  selection: string | null;
  playback: 'playing' | 'paused' | 'preparing';
};

/** The reader view in this tab. Its answers are read only when an app asks. */
export type ReaderView = {
  /** Null while the book is kept from apps. */
  state: () => { state: ReaderState; onNotShared: () => void } | null;
  /** Null when the view does not apply a command, which then goes unreported. */
  command: ((command: ReaderCommand) => ReaderCommandOutcome) | null;
};

/** Where a goto command opens its book. */
export function readerCommandUrl(command: Extract<ReaderCommand, { type: 'goto' }>): string {
  const params = new URLSearchParams();
  if (command.segmentKey) params.set('at', command.segmentKey);
  if (command.page !== null) params.set('page', String(command.page));
  const query = params.toString();
  return `/${command.readerType}/${encodeURIComponent(command.documentId)}${query ? `?${query}` : ''}`;
}

/** Reader pages answer for themselves; every other app page stands for the library. */
const READER_PATH = /^\/(pdf|epub|html)\//;

type ReaderAppsContextValue = {
  apps: ReaderSharingApp[];
  /** The reader view that answers for this tab; null when it closes. */
  setView: (view: ReaderView | null) => void;
  notifyReaderChanged: (flush?: boolean) => void;
};

const ReaderAppsContext = createContext<ReaderAppsContextValue | null>(null);

/** How long a refused stream waits before reconnecting, doubling while it keeps being refused. */
const STREAM_RECONNECT_MS = 10_000;
const STREAM_RECONNECT_MAX_MS = 60_000;
/** A stream that stayed open a while reconnects at once, with a new token. */
const STREAM_RESUME_MS = 1_000;
const STREAM_HEALTHY_MS = 30_000;

const LIBRARY_STATE: ReaderState = { documentId: null, readerType: null, segmentKey: null, segmentOrdinal: null, page: null,
  sentence: null, selection: null, playback: 'paused' };

/** How long ago the user last looked at this tab. */
function useIdleTime(): () => number {
  const lastActive = useRef(0);
  useEffect(() => {
    const active = () => { lastActive.current = Date.now(); };
    active();
    const listeners = new AbortController();
    // Leaving the tab marks the moment too, as it was in front until then.
    for (const type of ['focus', 'blur']) window.addEventListener(type, active, { signal: listeners.signal });
    document.addEventListener('visibilitychange', active, { signal: listeners.signal });
    return () => listeners.abort();
  }, []);
  return useCallback(() => (document.hasFocus() ? 0 : Math.max(0, Date.now() - lastActive.current)), []);
}

function SharingQuestion({ appName, onDone }: { appName: string; onDone: () => void }) {
  const { updateConfigKey } = useConfig();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const answer = (choice: ReaderSharingDefault) => {
    setSaving(true);
    setFailed(false);
    void updateConfigKey('readerSharing', choice).then(onDone, () => {
      setSaving(false);
      setFailed(true);
    });
  };
  return <ModalFrame open onClose={() => { if (!saving) onDone(); }}>
    <ModalTitle>Share your reader with {appName}?</ModalTitle>
    <p className="mt-2 text-sm text-soft">It would see the book and sentence you are reading and any text you select, and could move or play the reader if you allowed that. Each book&apos;s eye switch overrides this.</p>
    {failed && <p role="alert" className="mt-3 text-sm text-danger">Could not save your choice. Try again.</p>}
    <div className="mt-6 flex justify-end gap-3">
      <Button variant="outline" size="sm" disabled={saving} onClick={() => answer('private')}>Keep private</Button>
      <Button autoFocus variant="primary" size="sm" disabled={saving} onClick={() => answer('share')}>Share</Button>
    </div>
  </ModalFrame>;
}

export function ReaderAppsProvider({ children }: { children: ReactNode }) {
  const { data: session } = useAuthSession();
  const signedIn = Boolean(session?.user && !session.user.isAnonymous);
  const sessionId = session?.user?.id ?? 'no-session';
  const { readerSharing, preferencesReady } = useConfig();
  const queryClient = useQueryClient();
  const [readerId] = useState(createClientId);
  // Kept with the account they belong to, so the next one to sign in never sees them.
  const [found, setFound] = useState<{ sessionId: string; apps: ReaderSharingApp[] } | null>(null);
  const apps = found?.sessionId === sessionId ? found.apps : [];
  const [question, setQuestion] = useState<{ id: string; appName: string } | null>(null);
  const viewRef = useRef<ReaderView | null>(null);
  const publisher = useRef<{ url: string; account: string } | null>(null);
  const lastSignal = useRef(0);
  const queuedSignal = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const notifyReaderChanged = useCallback((flush = false) => {
    const send = () => {
      queuedSignal.current = undefined;
      const current = publisher.current;
      if (!current || current.account !== sessionId) return;
      lastSignal.current = Date.now();
      void fetch(current.url, { method: 'POST', credentials: 'omit', keepalive: true,
        referrerPolicy: 'no-referrer' }).catch(() => undefined);
    };
    if (!publisher.current) return;
    if (flush) { clearTimeout(queuedSignal.current); send(); return; }
    if (queuedSignal.current) return;
    const wait = Math.max(0, 750 - (Date.now() - lastSignal.current));
    if (wait) queuedSignal.current = setTimeout(send, wait); else send();
  }, [sessionId]);
  const idleTime = useIdleTime();
  const askingRef = useLatestRef(preferencesReady && readerSharing === 'ask');

  useEffect(() => unlockPageAudioOnGesture(document), []);

  // Apps approved or disconnected in another tab show up when this one is next shown.
  // Each look replaces the one before, so a late answer cannot undo a newer one.
  const lookRef = useRef<AbortController | null>(null);
  const discover = useCallback(() => {
    lookRef.current?.abort();
    const look = new AbortController();
    lookRef.current = look;
    void fetch('/api/reader/presence', { signal: look.signal, cache: 'no-store' })
      // A failed look keeps what is known, so a server restart does not end the stream.
      .then(async (response) => {
        if (!response.ok) return;
        const body = await response.json() as { apps: ReaderSharingApp[] };
        if (!look.signal.aborted) setFound({ sessionId, apps: body.apps });
      })
      .catch(() => undefined);
  }, [sessionId]);
  useEffect(() => {
    if (!signedIn) return;
    const onVisibility = () => {
      if (document.visibilityState === 'visible') discover();
    };
    discover();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      lookRef.current?.abort();
    };
  }, [discover, signedIn]);

  const linked = signedIn && apps.length > 0;
  const pathname = usePathname();
  const router = useRouter();
  const inReader = READER_PATH.test(pathname ?? '');
  // Away from a book, apps see only that OpenReader is open, and only when the user shares by default.
  const libraryShared = linked && !inReader && preferencesReady && readerSharing === 'share';

  const librarySharedRef = useLatestRef(libraryShared);
  const lastVisibleSharing = useRef<{ account: string; shared: boolean } | null>(null);

  /** What this tab shows now, asked for by an app. */
  const answer = useLatestRef(async (queryId: string) => {
    const shown = viewRef.current?.state() ?? null;
    const state = shown?.state ?? (libraryShared ? LIBRARY_STATE : null);
    const response = await fetch('/api/reader/presence', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queryId, readerId, state: state && { ...state, idleMs: state.playback === 'playing' ? 0 : idleTime() } }),
    }).catch(() => null);
    if (response?.status !== 409) return;
    const code = await response.json().then((body: { error?: { code?: string } }) => body.error?.code, () => undefined);
    if (code === 'DOCUMENT_NOT_SHARED') shown?.onNotShared();
    // No app was connected when this was sent; one may have connected since.
    else if (code === 'READER_SHARING_OFF') discover();
  });

  const apply = useLatestRef((command: ReaderCommand) => {
    let outcome: ReaderCommandOutcome;
    if (viewRef.current) {
      if (!viewRef.current.command) return;
      try {
        outcome = viewRef.current.command(command);
      } catch {
        outcome = 'failed';
      }
    } else if (libraryShared) {
      // Commands reach the library only for books: goto opens one here.
      outcome = command.type === 'goto' ? 'done' : 'not_found';
      if (command.type === 'goto') router.push(readerCommandUrl(command));
    } else return;
    // keepalive: the outcome still arrives when the command navigates away.
    void fetch('/api/reader/presence', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commandId: command.id, outcome }),
      keepalive: true,
    }).catch(() => undefined);
  });

  useEffect(() => {
    if (!linked) return;
    let source: EventSource | null = null;
    let retry: number | undefined;
    let delay = STREAM_RECONNECT_MS;
    const stopped = new AbortController();
    const parse = <T,>(event: Event): T | null => {
      try {
        return JSON.parse((event as MessageEvent<string>).data) as T;
      } catch {
        return null;
      }
    };
    const reconnect = (wait: number) => {
      if (stopped.signal.aborted) return;
      retry = window.setTimeout(connect, wait);
    };
    // Refused: perhaps the last reader app is gone, which ends this stream for good.
    const refused = () => {
      discover();
      reconnect(delay);
      delay = Math.min(delay * 2, STREAM_RECONNECT_MAX_MS);
    };
    const connect = async () => {
      // The stream runs on the worker, opened with a short-lived token from this app.
      const response = await fetch(`/api/reader/presence/commands?readerId=${readerId}`, { signal: stopped.signal, cache: 'no-store' })
        .catch(() => null);
      if (stopped.signal.aborted) return;
      const ticket = response?.ok
        ? await response.json().then((body: { url?: string; changeUrl?: string }) => body, () => undefined) : undefined;
      if (!ticket?.url || stopped.signal.aborted) return refused();
      publisher.current = ticket.changeUrl ? { url: ticket.changeUrl, account: sessionId } : null;
      let openedAt = 0;
      source = new EventSource(ticket.url);
      source.addEventListener('open', () => {
        openedAt = Date.now();
        if (viewRef.current?.state() || librarySharedRef.current) notifyReaderChanged();
      });
      source.addEventListener('query', (event) => {
        const query = parse<{ id: string }>(event);
        if (query) void answer.current(query.id);
      });
      source.addEventListener('command', (event) => {
        const command = parse<ReaderCommand>(event);
        if (command) apply.current(command);
      });
      source.addEventListener('approval', (event) => {
        const request = parse<{ id: string; appName: string }>(event);
        // A tab that already knows the answer leaves the question to settle on its own.
        if (request && askingRef.current) setQuestion(request);
      });
      source.addEventListener('answered', () => {
        setQuestion(null);
        void queryClient.invalidateQueries({ queryKey: queryKeys.preferences(sessionId) });
      });
      // The browser's own retry would reuse a token that has expired, so this one owns reconnecting.
      source.onerror = () => {
        source?.close();
        publisher.current = null;
        // One that keeps dropping at once backs off like a refusal.
        if (!openedAt || Date.now() - openedAt < STREAM_HEALTHY_MS) return refused();
        delay = STREAM_RECONNECT_MS;
        reconnect(STREAM_RESUME_MS);
      };
    };
    void connect();
    return () => {
      stopped.abort();
      window.clearTimeout(retry);
      source?.close();
      publisher.current = null;
      clearTimeout(queuedSignal.current);
      queuedSignal.current = undefined;
    };
  }, [answer, apply, askingRef, discover, librarySharedRef, linked, notifyReaderChanged, queryClient, readerId, sessionId]);

  useEffect(() => {
    if (!linked) return;
    const signalVisibleChange = () => {
      const previous = lastVisibleSharing.current;
      const shared = Boolean(viewRef.current?.state()) || libraryShared;
      if (shared || (previous?.account === sessionId && previous.shared)) notifyReaderChanged();
      lastVisibleSharing.current = { account: sessionId, shared };
    };
    signalVisibleChange();
    const signalPageExit = () => {
      if (lastVisibleSharing.current?.shared || viewRef.current?.state()) notifyReaderChanged(true);
    };
    document.addEventListener('visibilitychange', signalVisibleChange);
    window.addEventListener('focus', signalVisibleChange);
    window.addEventListener('pagehide', signalPageExit);
    return () => {
      document.removeEventListener('visibilitychange', signalVisibleChange);
      window.removeEventListener('focus', signalVisibleChange);
      window.removeEventListener('pagehide', signalPageExit);
    };
  }, [libraryShared, linked, notifyReaderChanged, pathname, sessionId]);

  const setView = useCallback((view: ReaderView | null) => { viewRef.current = view; }, []);

  return <ReaderAppsContext.Provider value={{ apps: linked ? apps : [], setView, notifyReaderChanged }}>
    {children}
    {question && <SharingQuestion key={question.id} appName={question.appName} onDone={() => setQuestion(null)} />}
  </ReaderAppsContext.Provider>;
}

export function useReaderApps(): ReaderAppsContextValue {
  const value = useContext(ReaderAppsContext);
  if (!value) throw new Error('useReaderApps must be used inside ReaderAppsProvider');
  return value;
}
