'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTTS } from '@/contexts/TTSContext';
import { useLatestRef } from '@/hooks/useLatestRef';
import { linkedSegment } from '@/lib/shared/reading-position';
import type { ReaderType } from '@/types/user-state';

/**
 * Shares one reader view's live state with the connected apps the user
 * approved for it: the document, the sentence being read, the PDF page, any
 * selected text, and whether it is playing. Nothing is published unless an app
 * holds a reader scope and the document's `shareWithApps` setting allows it.
 */
export type ReaderSharingApp = { id: string; name: string; scopes: string[] };

type Playback = 'playing' | 'paused' | 'preparing';

const HEARTBEAT_MS = 60_000;
const PUBLISH_DEBOUNCE_MS = 400;
const SELECTION_MAX_LENGTH = 2_000;
const SENTENCE_MAX_LENGTH = 1_000;

/** `crypto.randomUUID` exists only in secure contexts, and a plain-HTTP LAN address is not one. */
export function newReaderId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function clip(text: string | null | undefined, max: number): string | null {
  const trimmed = text?.replace(/\s+/g, ' ').trim() ?? '';
  return trimmed ? trimmed.slice(0, max) : null;
}

/** The text selected in the page or in a same-origin frame (EPUB chapters render in one). */
function currentSelection(): string | null {
  const own = clip(window.getSelection()?.toString(), SELECTION_MAX_LENGTH);
  if (own) return own;
  for (const frame of Array.from(document.querySelectorAll('iframe'))) {
    try {
      const text = clip(frame.contentWindow?.getSelection()?.toString(), SELECTION_MAX_LENGTH);
      if (text) return text;
    } catch {
      // A cross-origin frame is not the reader's.
    }
  }
  return null;
}

/** Follows the selection in the page and in every same-origin frame it holds, now or later. */
function useSelectedText(enabled: boolean): string | null {
  const [selection, setSelection] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const update = () => setSelection(currentSelection());
    // One signal removes every listener, including ones a late frame load would add.
    const listeners = new AbortController();
    const { signal } = listeners;
    const watched = new WeakSet<Document | HTMLIFrameElement>();
    const watch = (target: Document) => {
      if (signal.aborted || watched.has(target)) return;
      watched.add(target);
      target.addEventListener('selectionchange', update, { signal });
    };
    const watchFrame = (frame: HTMLIFrameElement) => {
      if (watched.has(frame)) return;
      watched.add(frame);
      const attach = () => {
        try {
          if (frame.contentDocument) watch(frame.contentDocument);
        } catch {
          // Cross-origin.
        }
      };
      attach();
      frame.addEventListener('load', attach, { signal });
    };
    watch(document);
    document.querySelectorAll('iframe').forEach(watchFrame);
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach((node) => {
          if (node instanceof HTMLIFrameElement) watchFrame(node);
          else if (node instanceof Element) node.querySelectorAll('iframe').forEach(watchFrame);
        });
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    // A selection kept from before sharing turned on replaces any stale one.
    const initial = window.requestAnimationFrame(update);
    return () => {
      window.cancelAnimationFrame(initial);
      observer.disconnect();
      listeners.abort();
    };
  }, [enabled]);
  return enabled ? selection : null;
}

type ReaderCommand =
  | { id: string; type: 'goto'; documentId: string; readerType: ReaderType; segmentKey: string | null; page: number | null }
  | { id: string; type: 'play'; documentId: string }
  | { id: string; type: 'pause'; documentId: string };

type CommandOutcome = 'done' | 'needs_user_gesture' | 'not_found' | 'failed';

/** How long a closed command stream waits before reconnecting, after the browser gives up on it. */
const COMMANDS_RECONNECT_MS = 10_000;

export function useReaderPresence({ documentId, readerType, active, shared }: {
  documentId: string | undefined;
  readerType: ReaderType;
  /** True once the reader shows the document. */
  active: boolean;
  /** The document's sharing setting. */
  shared: boolean;
}) {
  const { currentSentenceOrdinal, playbackSegments, playbackPhase, isPlaying, currDocPageNumber, skipToOrdinal, togglePlay, pause } = useTTS();
  const router = useRouter();
  const [readerId] = useState(newReaderId);
  const [apps, setApps] = useState<ReaderSharingApp[]>([]);
  // The server refused this document because it was made private on another device.
  const [withheldId, setWithheldId] = useState<string | null>(null);
  const withheld = Boolean(documentId) && withheldId === documentId;

  // Apps approved or disconnected in another tab show up when this one is next shown.
  useEffect(() => {
    if (!active) return;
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
  }, [active]);

  const sharing = active && shared && !withheld && apps.length > 0 && Boolean(documentId);
  const controllable = sharing && apps.some(app => app.scopes.includes('reader:control'));
  const selection = useSelectedText(sharing);
  const segment = currentSentenceOrdinal === null ? null
    : playbackSegments.find(entry => entry.ordinal === currentSentenceOrdinal) ?? null;
  const playback: Playback = playbackPhase === 'playing' ? 'playing'
    : isPlaying && (playbackPhase === 'planning' || playbackPhase === 'seeking' || playbackPhase === 'buffering' || playbackPhase === 'ready') ? 'preparing'
      : 'paused';
  const state = useMemo(() => (documentId ? {
    readerId,
    documentId,
    readerType,
    segmentKey: segment?.key ?? null,
    segmentOrdinal: segment?.ordinal ?? null,
    page: readerType === 'pdf' && currDocPageNumber > 0 ? currDocPageNumber : null,
    sentence: clip(segment?.text, SENTENCE_MAX_LENGTH),
    selection,
    playback,
  } : null), [currDocPageNumber, documentId, playback, readerId, readerType, segment, selection]);

  const stateRef = useLatestRef(state);
  const sharingRef = useLatestRef(sharing);
  const lastCommandRef = useRef<{ id: string; outcome: CommandOutcome } | null>(null);

  const remove = useCallback((keepalive: boolean) => {
    void fetch(`/api/reader/presence?readerId=${readerId}`, { method: 'DELETE', keepalive }).catch(() => undefined);
  }, [readerId]);

  /** `force` reports a command's outcome even from a hidden view. */
  const publish = useCallback(async (force = false) => {
    const current = stateRef.current;
    // A hidden tab still counts while it plays; otherwise its state lapses.
    if (!current || (!force && document.visibilityState !== 'visible' && current.playback !== 'playing')) return;
    const response = await fetch('/api/reader/presence', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...current, lastCommand: lastCommandRef.current }),
      // An outcome still arrives when the command navigates away from this view.
      keepalive: force,
    }).catch(() => null);
    if (response?.status === 409) {
      const code = await response.json().then((body: { error?: { code?: string } }) => body.error?.code, () => undefined);
      if (code === 'DOCUMENT_NOT_SHARED') setWithheldId(current.documentId);
      // The last app with a reader scope was disconnected.
      else setApps([]);
    }
    // Sharing was turned off while this publish was on its way.
    else if (!sharingRef.current) remove(false);
  }, [remove, sharingRef, stateRef]);

  // Changes publish shortly after they settle.
  useEffect(() => {
    if (!sharing) return;
    const timer = window.setTimeout(() => void publish(), PUBLISH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [publish, sharing, state]);

  // An idle view renews its state so it stays reachable; a hidden one lets it lapse.
  useEffect(() => {
    if (!sharing) return;
    const heartbeat = window.setInterval(() => void publish(), HEARTBEAT_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void publish();
    };
    const onPageHide = () => remove(true);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.clearInterval(heartbeat);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      remove(false);
    };
  }, [publish, remove, sharing]);

  const apply = useLatestRef((command: ReaderCommand): CommandOutcome => {
    // The server routed this for the document it checked; a view that has moved on ignores it.
    if (command.type !== 'goto' && command.documentId !== documentId) return 'not_found';
    if (command.type === 'pause') {
      pause();
      return 'done';
    }
    if (command.type === 'play') {
      // Browsers start audio only after the user has interacted with the page.
      if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return 'needs_user_gesture';
      if (!isPlaying) togglePlay();
      return 'done';
    }
    const link = { segmentKey: command.segmentKey, page: command.page };
    if (command.documentId !== documentId || command.readerType !== readerType) {
      const params = new URLSearchParams();
      if (link.segmentKey) params.set('at', link.segmentKey);
      if (link.page !== null) params.set('page', String(link.page));
      const query = params.toString();
      router.push(`/${command.readerType}/${encodeURIComponent(command.documentId)}${query ? `?${query}` : ''}`);
      return 'done';
    }
    if (!link.segmentKey && link.page === null) return 'done';
    const target = linkedSegment(playbackSegments.map(entry => ({ segmentKey: entry.key, ordinal: entry.ordinal, locator: entry.ownerLocator })), link);
    if (!target) return 'not_found';
    return skipToOrdinal(target.segmentOrdinal) ? 'done' : 'failed';
  });

  // Commands from apps with reader:control. The outcome rides on the next publish.
  useEffect(() => {
    if (!controllable) return;
    let source: EventSource | null = null;
    let retry: number | undefined;
    const connect = () => {
      source = new EventSource(`/api/reader/presence/commands?readerId=${readerId}`);
      source.addEventListener('command', (event) => {
        let command: ReaderCommand;
        try {
          command = JSON.parse((event as MessageEvent<string>).data) as ReaderCommand;
        } catch {
          return;
        }
        let outcome: CommandOutcome;
        try {
          outcome = apply.current(command);
        } catch {
          outcome = 'failed';
        }
        lastCommandRef.current = { id: command.id, outcome };
        void publish(true);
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
  }, [apply, controllable, publish, readerId]);

  /** Turning sharing back on here clears a refusal from another device's setting. */
  const clearWithheld = useCallback(() => setWithheldId(null), []);
  return { apps, sharing, withheld, clearWithheld, sharingAvailable: active && apps.length > 0 };
}
