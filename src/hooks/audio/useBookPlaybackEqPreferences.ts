'use client';

import { createContext, useContext, useMemo, useRef, useState } from 'react';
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

type EqWrite = { owner: string; value: PlaybackEqOverride; persist: (value: PlaybackEqOverride) => Promise<void> };

/** Preview immediately; serialize writes and keep just the latest slider edit waiting. */
export function useBookPlaybackEqPreferences(
  owner: string,
  saved: PlaybackEqOverride,
  persist: (value: PlaybackEqOverride) => Promise<void>,
) {
  const [drafts, setDrafts] = useState(() => new Map<string, EqWrite>());
  const [failedOwners, setFailedOwners] = useState(() => new Set<string>());
  const pending = useRef(new Map<string, EqWrite>());
  const writing = useRef(false);

  const replace = (value: PlaybackEqOverride) => {
    const request = { owner, value: normalizePlaybackEqOverride(value), persist };
    pending.current.set(owner, request);
    setDrafts(current => new Map(current).set(owner, request));
    setFailedOwners(current => {
      if (!current.has(owner)) return current;
      const next = new Set(current); next.delete(owner); return next;
    });
    if (writing.current) return;
    writing.current = true;
    void (async () => {
      // A reader navigation may occur while a save runs. Each queued write
      // retains its original document callback; closing the panel does not
      // discard the last slider edit.
      for (;;) {
        const next = pending.current.values().next().value;
        if (!next) break;
        let failed = false;
        try { await next.persist(next.value); } catch { failed = true; }
        if (pending.current.get(next.owner) !== next) continue;
        pending.current.delete(next.owner);
        if (failed) setFailedOwners(current => new Set(current).add(next.owner));
        setDrafts(current => {
          if (current.get(next.owner) !== next) return current;
          const remaining = new Map(current); remaining.delete(next.owner); return remaining;
        });
      }
      writing.current = false;
    })();
  };
  return {
    overrides: drafts.get(owner)?.value ?? saved,
    update: (patch: PlaybackEqOverride) => replace({ ...(pending.current.get(owner)?.value ?? saved), ...patch }),
    reset: () => replace(EMPTY_PLAYBACK_EQ_OVERRIDE),
    saveFailed: failedOwners.has(owner),
  };
}

export const BookPlaybackEqContext = createContext<ReturnType<typeof useBookPlaybackEqPreferences> | null>(null);

export function useBookPlaybackEq() {
  const value = useContext(BookPlaybackEqContext);
  if (!value) throw new Error('Book playback EQ is not ready.');
  return value;
}
