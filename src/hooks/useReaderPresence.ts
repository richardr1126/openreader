'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTTS } from '@/contexts/TTSContext';
import type { ReaderType } from '@/types/user-state';

/**
 * Shares one reader view's live state with the connected apps the user
 * approved for it: the document, the sentence being read, the PDF page, any
 * selected text, and whether it is playing. Nothing is published unless an app
 * holds a reader scope, and the user can turn sharing off for this view.
 */
export type ReaderSharingApp = { id: string; name: string; scopes: string[] };

type Playback = 'playing' | 'paused' | 'preparing';

const HEARTBEAT_MS = 60_000;
const PUBLISH_DEBOUNCE_MS = 400;
const SELECTION_MAX_LENGTH = 2_000;
const SENTENCE_MAX_LENGTH = 1_000;
/** Per browser tab, which is one reader view until the reader has tabs of its own. */
const SHARING_OFF_KEY = 'openreader:reader-sharing-off';

function readSharingOff(): boolean {
  try {
    return window.sessionStorage.getItem(SHARING_OFF_KEY) === '1';
  } catch {
    return false;
  }
}

function writeSharingOff(off: boolean) {
  try {
    if (off) window.sessionStorage.setItem(SHARING_OFF_KEY, '1');
    else window.sessionStorage.removeItem(SHARING_OFF_KEY);
  } catch {
    // Without storage, the choice lasts until the page closes.
  }
}

function newReaderId(): string {
  return crypto.randomUUID().replace(/-/g, '');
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
    const watched = new Set<Document>();
    const watch = (target: Document) => {
      if (watched.has(target)) return;
      watched.add(target);
      target.addEventListener('selectionchange', update);
    };
    const watchFrame = (frame: HTMLIFrameElement) => {
      const attach = () => {
        try {
          if (frame.contentDocument) watch(frame.contentDocument);
        } catch {
          // Cross-origin.
        }
      };
      attach();
      frame.addEventListener('load', attach);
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
      watched.forEach(target => target.removeEventListener('selectionchange', update));
    };
  }, [enabled]);
  return enabled ? selection : null;
}

export function useReaderPresence({ documentId, readerType, active }: {
  documentId: string | undefined;
  readerType: ReaderType;
  /** True once the reader shows the document. */
  active: boolean;
}) {
  const { currentSentenceOrdinal, playbackSegments, playbackPhase, isPlaying, currDocPageNumber } = useTTS();
  const [readerId] = useState(newReaderId);
  const [apps, setApps] = useState<ReaderSharingApp[]>([]);
  const [sharingOff, setSharingOff] = useState(readSharingOff);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void fetch('/api/reader/presence', { signal: controller.signal, cache: 'no-store' })
      .then(response => (response.ok ? response.json() as Promise<{ apps: ReaderSharingApp[] }> : { apps: [] }))
      .then(body => setApps(body.apps))
      .catch(() => undefined);
    return () => controller.abort();
  }, [active]);

  const sharing = active && !sharingOff && apps.length > 0 && Boolean(documentId);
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

  const stateRef = useRef(state);
  const sharingRef = useRef(sharing);
  useEffect(() => {
    stateRef.current = state;
    sharingRef.current = sharing;
  }, [sharing, state]);
  const lastCommandRef = useRef<{ id: string; outcome: string } | null>(null);

  const remove = useCallback((keepalive: boolean) => {
    void fetch(`/api/reader/presence?readerId=${readerId}`, { method: 'DELETE', keepalive }).catch(() => undefined);
  }, [readerId]);

  const publish = useCallback(async () => {
    const current = stateRef.current;
    // A hidden tab still counts while it plays; otherwise its state lapses.
    if (!current || (document.visibilityState !== 'visible' && current.playback !== 'playing')) return;
    const response = await fetch('/api/reader/presence', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...current, lastCommand: lastCommandRef.current }),
    }).catch(() => null);
    // The last app with a reader scope was disconnected.
    if (response?.status === 409) setApps([]);
    // Sharing was turned off while this publish was on its way.
    else if (!sharingRef.current) remove(false);
  }, [remove]);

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

  const setSharing = useCallback((on: boolean) => {
    writeSharingOff(!on);
    setSharingOff(!on);
  }, []);

  return { apps, sharing, sharingAvailable: active && apps.length > 0, setSharing, readerId, publish, lastCommandRef };
}
