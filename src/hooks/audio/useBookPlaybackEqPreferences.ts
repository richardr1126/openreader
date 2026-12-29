'use client';

import { createContext, useCallback, useContext, useMemo, useState, useSyncExternalStore } from 'react';
import { useAuthSession } from '@/hooks/useAuthSession';
import {
  EMPTY_PLAYBACK_EQ_OVERRIDE, normalizePlaybackEqOverride, resolvePlaybackEq, type PlaybackEqOverride, type PlaybackEqSettings,
} from '@/lib/shared/playback-eq-settings';

export type BookPlaybackEqPreview = { owner: string; overrides: PlaybackEqOverride };

export function bookPlaybackEqOwner(accountId: string | undefined, documentId: string | undefined) {
  return `${accountId ?? 'no-session'}:${documentId ?? ''}`;
}

/** The player must never use a preview owned by a different book or account. */
export function useReaderPlaybackEq(documentId: string, defaults: PlaybackEqSettings) {
  const { data: session } = useAuthSession();
  const owner = bookPlaybackEqOwner(session?.user?.id, documentId);
  const [preview, setBookPlaybackEqOverride] = useState<BookPlaybackEqPreview | null>(null);
  if (preview && preview.owner !== owner) setBookPlaybackEqOverride(null);
  const playbackEq = useMemo(() => resolvePlaybackEq(defaults,
    preview?.owner === owner ? preview.overrides : EMPTY_PLAYBACK_EQ_OVERRIDE), [defaults, owner, preview]);
  return { playbackEq, setBookPlaybackEqOverride };
}

type EqWrite = { value: PlaybackEqOverride; persist: (value: PlaybackEqOverride) => Promise<void> };
type EqSnapshot = { pending?: EqWrite; saveFailed: boolean };
const IDLE: EqSnapshot = { saveFailed: false };

// This queue belongs to the browser's account/book pair, not the mounted
// reader. A queued slider edit must not dispatch from an obsolete reader
// after a newer edit from the reopened book has already saved.
const snapshots = new Map<string, EqSnapshot>();
const writing = new Set<string>();
const subscribers = new Map<string, Set<() => void>>();

function publish(owner: string, snapshot: EqSnapshot) {
  // A failed save has an on-screen error only while that reader is mounted.
  // Once its write settles and its last subscriber leaves, retain nothing.
  if (snapshot.pending || (snapshot.saveFailed && subscribers.has(owner))) snapshots.set(owner, snapshot);
  else snapshots.delete(owner);
  subscribers.get(owner)?.forEach(listener => listener());
}

function subscribe(owner: string, listener: () => void) {
  const listeners = subscribers.get(owner) ?? new Set<() => void>();
  subscribers.set(owner, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      subscribers.delete(owner);
      if (!snapshots.get(owner)?.pending) snapshots.delete(owner);
    }
  };
}

async function drain(owner: string) {
  if (writing.has(owner)) return;
  writing.add(owner);
  try {
    for (;;) {
      const next = snapshots.get(owner)?.pending;
      if (!next) return;
      let failed = false;
      try { await next.persist(next.value); } catch { failed = true; }
      if (snapshots.get(owner)?.pending !== next) continue;
      publish(owner, { saveFailed: failed });
    }
  } finally { writing.delete(owner); }
}

/** Preview immediately; serialize writes and keep just the latest slider edit waiting. */
export function useBookPlaybackEqPreferences(
  owner: string,
  saved: PlaybackEqOverride,
  persist: (value: PlaybackEqOverride) => Promise<void>,
) {
  const snapshot = useSyncExternalStore(
    useCallback(listener => subscribe(owner, listener), [owner]),
    useCallback(() => snapshots.get(owner) ?? IDLE, [owner]),
    () => IDLE,
  );

  const replace = (value: PlaybackEqOverride) => {
    publish(owner, { pending: { value: normalizePlaybackEqOverride(value), persist }, saveFailed: false });
    void drain(owner);
  };
  return {
    overrides: snapshot.pending?.value ?? saved,
    update: (patch: PlaybackEqOverride) => replace({ ...(snapshots.get(owner)?.pending?.value ?? saved), ...patch }),
    reset: () => replace(EMPTY_PLAYBACK_EQ_OVERRIDE),
    saveFailed: snapshot.saveFailed,
  };
}

export const BookPlaybackEqContext = createContext<ReturnType<typeof useBookPlaybackEqPreferences> | null>(null);

export function useBookPlaybackEq() {
  const value = useContext(BookPlaybackEqContext);
  if (!value) throw new Error('Book playback EQ is not ready.');
  return value;
}
