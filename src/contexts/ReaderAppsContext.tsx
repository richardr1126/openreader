'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Button, ModalFrame, ModalTitle } from '@/components/ui';
import { useConfig } from '@/contexts/ConfigContext';
import { useAuthSession } from '@/hooks/useAuthSession';
import { useLatestRef } from '@/hooks/useLatestRef';
import { queryKeys } from '@/lib/client/query-keys';
import type { ReaderSharingDefault } from '@/lib/shared/reader-sharing';
import type { ReaderType } from '@/types/user-state';

/**
 * The page's link to the connected apps that can see or control the reader.
 * One per tab, in every app page: it finds those apps, holds the tab's
 * command stream, and asks the sharing question the first time an app calls
 * before the user has chosen a default.
 */
export type ReaderSharingApp = { id: string; name: string; scopes: string[] };

export type ReaderCommand =
  | { id: string; type: 'goto'; documentId: string; readerType: ReaderType; segmentKey: string | null; page: number | null }
  | { id: string; type: 'play'; documentId: string }
  | { id: string; type: 'pause'; documentId: string };

export type ReaderCommandOutcome = 'done' | 'needs_user_gesture' | 'not_found' | 'failed';

type CommandHandler = (command: ReaderCommand) => void;

/** Where a goto command opens its book. */
export function readerCommandUrl(command: Extract<ReaderCommand, { type: 'goto' }>): string {
  const params = new URLSearchParams();
  if (command.segmentKey) params.set('at', command.segmentKey);
  if (command.page !== null) params.set('page', String(command.page));
  const query = params.toString();
  return `/${command.readerType}/${encodeURIComponent(command.documentId)}${query ? `?${query}` : ''}`;
}

const HEARTBEAT_MS = 60_000;
const PUBLISH_DEBOUNCE_MS = 400;
/** Reader pages publish their own state; every other app page stands for the library. */
const READER_PATH = /^\/(pdf|epub|html)\//;

type ReaderAppsContextValue = {
  readerId: string;
  apps: ReaderSharingApp[];
  /** The last app with a reader scope went away. */
  appsGone: () => void;
  /** The reader view that applies commands; null when it closes. */
  setCommandHandler: (handler: CommandHandler | null) => void;
};

const ReaderAppsContext = createContext<ReaderAppsContextValue | null>(null);

/** How long a closed command stream waits before reconnecting, after the browser gives up on it. */
const COMMANDS_RECONNECT_MS = 10_000;

/** `crypto.randomUUID` exists only in secure contexts, and a plain-HTTP LAN address is not one. */
export function newReaderId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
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
  const [readerId] = useState(newReaderId);
  const [apps, setApps] = useState<ReaderSharingApp[]>([]);
  const [question, setQuestion] = useState<{ id: string; appName: string } | null>(null);
  const handlerRef = useRef<CommandHandler | null>(null);
  const askingRef = useLatestRef(preferencesReady && readerSharing === 'ask');

  // Apps approved or disconnected in another tab show up when this one is next shown.
  useEffect(() => {
    if (!signedIn) return;
    let controller = new AbortController();
    const discover = () => {
      controller.abort();
      controller = new AbortController();
      void fetch('/api/reader/presence', { signal: controller.signal, cache: 'no-store' })
        .then(response => (response.ok ? response.json() as Promise<{ apps: ReaderSharingApp[] }> : { apps: [] }))
        .then(body => setApps(body.apps))
        .catch(() => undefined);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') discover();
    };
    discover();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      controller.abort();
    };
  }, [signedIn]);

  const linked = signedIn && apps.length > 0;
  const pathname = usePathname();
  const router = useRouter();
  const inReader = READER_PATH.test(pathname ?? '');
  // Away from a book, apps see only that OpenReader is open, and only when the user shares by default.
  const libraryShared = linked && !inReader && preferencesReady && readerSharing === 'share';
  const lastCommandRef = useRef<{ id: string; outcome: ReaderCommandOutcome } | null>(null);

  /** `force` marks a command's outcome, which must arrive even as the command navigates away. */
  const publishLibrary = useCallback(async (force = false) => {
    const response = await fetch('/api/reader/presence', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ readerId, documentId: null, readerType: null, segmentKey: null, segmentOrdinal: null, page: null,
        sentence: null, selection: null, playback: 'paused', lastCommand: lastCommandRef.current,
        background: document.visibilityState !== 'visible' }),
      keepalive: force,
    }).catch(() => null);
    if (response?.status === 409) {
      const code = await response.json().then((body: { error?: { code?: string } }) => body.error?.code, () => undefined);
      if (code === 'READER_SHARING_OFF') setApps([]);
    }
  }, [readerId]);

  useEffect(() => {
    if (!libraryShared) return;
    const first = window.setTimeout(() => void publishLibrary(), PUBLISH_DEBOUNCE_MS);
    const heartbeat = window.setInterval(() => void publishLibrary(), HEARTBEAT_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void publishLibrary();
    };
    const onPageHide = () => {
      void fetch(`/api/reader/presence?readerId=${readerId}`, { method: 'DELETE', keepalive: true }).catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    // Commands reach the library only for books: goto opens one here.
    handlerRef.current = (command) => {
      const outcome: ReaderCommandOutcome = command.type === 'goto' ? 'done' : 'not_found';
      if (command.type === 'goto') router.push(readerCommandUrl(command));
      lastCommandRef.current = { id: command.id, outcome };
      void publishLibrary(true);
    };
    return () => {
      window.clearTimeout(first);
      window.clearInterval(heartbeat);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      handlerRef.current = null;
      // A reader view taking over publishes its own state shortly after; a private book publishes none.
      onPageHide();
    };
  }, [libraryShared, publishLibrary, readerId, router]);

  useEffect(() => {
    if (!linked) return;
    let source: EventSource | null = null;
    let retry: number | undefined;
    const parse = <T,>(event: Event): T | null => {
      try {
        return JSON.parse((event as MessageEvent<string>).data) as T;
      } catch {
        return null;
      }
    };
    const connect = () => {
      source = new EventSource(`/api/reader/presence/commands?readerId=${readerId}`);
      source.addEventListener('command', (event) => {
        const command = parse<ReaderCommand>(event);
        if (command) handlerRef.current?.(command);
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
      // The browser retries a dropped stream itself; an error response closes it for good.
      source.onerror = () => {
        if (source?.readyState !== EventSource.CLOSED) return;
        retry = window.setTimeout(connect, COMMANDS_RECONNECT_MS);
      };
    };
    connect();
    return () => {
      window.clearTimeout(retry);
      source?.close();
    };
  }, [askingRef, linked, queryClient, readerId, sessionId]);

  const appsGone = useCallback(() => setApps([]), []);
  const setCommandHandler = useCallback((handler: CommandHandler | null) => { handlerRef.current = handler; }, []);

  return <ReaderAppsContext.Provider value={{ readerId, apps: linked ? apps : [], appsGone, setCommandHandler }}>
    {children}
    {question && <SharingQuestion key={question.id} appName={question.appName} onDone={() => setQuestion(null)} />}
  </ReaderAppsContext.Provider>;
}

export function useReaderApps(): ReaderAppsContextValue {
  const value = useContext(ReaderAppsContext);
  if (!value) throw new Error('useReaderApps must be used inside ReaderAppsProvider');
  return value;
}
