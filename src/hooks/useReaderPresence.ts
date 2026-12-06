'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { readerCommandUrl, useReaderApps, type ReaderCommand, type ReaderCommandOutcome as CommandOutcome, type ReaderState } from '@/contexts/ReaderAppsContext';
import { useTTS } from '@/contexts/TTSContext';
import { useLatestRef } from '@/hooks/useLatestRef';
import { isPageAudioUnlocked } from '@/lib/client/tts/page-audio';
import { linkedSegment } from '@/lib/shared/reading-position';
import type { ReaderType } from '@/types/user-state';

/**
 * Answers for one reader view when a connected app the user approved asks: the
 * document, the sentence being read, the PDF page, any selected text, and
 * whether it is playing. Nothing leaves the page until an app asks, and then
 * only if the document's `shareWithApps` setting allows it.
 */

const SELECTION_MAX_LENGTH = 2_000;
const SENTENCE_MAX_LENGTH = 1_000;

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

export function useReaderPresence({ documentId, readerType, active, shared }: {
  documentId: string | undefined;
  readerType: ReaderType;
  /** True once the reader shows the document. */
  active: boolean;
  /** The document's sharing setting. */
  shared: boolean;
}) {
  const { currentSentenceOrdinal, playbackSegments, playbackPhase, explicitPlaybackNavigationRevision, isPlaying, currDocPageNumber, skipToOrdinal, togglePlay, pause } = useTTS();
  const router = useRouter();
  const { apps, setView, notifyReaderChanged } = useReaderApps();
  // The server refused this document because it was made private on another device.
  const [withheldId, setWithheldId] = useState<string | null>(null);
  // Bumped when the user shares the book again, so a refusal already on its way cannot undo that.
  const shareGeneration = useRef(0);
  const withheld = Boolean(documentId) && withheldId === documentId;

  const sharing = active && shared && !withheld && apps.length > 0 && Boolean(documentId);
  const controllable = sharing && apps.some(app => app.scopes.includes('reader:control'));
  const state = useLatestRef((): ReaderState | null => {
    if (!sharing || !documentId) return null;
    const segment = currentSentenceOrdinal === null ? null
      : playbackSegments.find(entry => entry.ordinal === currentSentenceOrdinal) ?? null;
    const starting = isPlaying && (playbackPhase === 'planning' || playbackPhase === 'seeking' || playbackPhase === 'buffering' || playbackPhase === 'ready');
    return {
      documentId,
      readerType,
      segmentKey: segment?.key ?? null,
      segmentOrdinal: segment?.ordinal ?? null,
      page: readerType === 'pdf' && currDocPageNumber > 0 ? currDocPageNumber : null,
      sentence: clip(segment?.text, SENTENCE_MAX_LENGTH),
      selection: currentSelection(),
      playback: playbackPhase === 'playing' ? 'playing' : starting ? 'preparing' : 'paused',
    };
  });

  const apply = useLatestRef((command: ReaderCommand): CommandOutcome => {
    // The server routed this for the document it checked; a view that has moved on ignores it.
    if (command.type !== 'goto' && command.documentId !== documentId) return 'not_found';
    if (command.type === 'pause') {
      pause();
      return 'done';
    }
    if (command.type === 'play') {
      if (isPlaying) return 'done';
      if (!isPageAudioUnlocked()) return 'needs_user_gesture';
      togglePlay();
      return 'done';
    }
    const link = { segmentKey: command.segmentKey, page: command.page };
    if (command.documentId !== documentId || command.readerType !== readerType) {
      router.push(readerCommandUrl(command));
      return 'done';
    }
    if (!link.segmentKey && link.page === null) return 'done';
    const target = linkedSegment(playbackSegments.map(entry => ({ segmentKey: entry.key, ordinal: entry.ordinal, locator: entry.ownerLocator })), link);
    if (!target) return 'not_found';
    return skipToOrdinal(target.segmentOrdinal) ? 'done' : 'failed';
  });

  // Registered even while nothing is shared, so the library never answers for a private book.
  useEffect(() => {
    setView({
      state: () => {
        const current = state.current();
        if (!current) return null;
        const generation = shareGeneration.current;
        return { state: current, onNotShared: () => {
          if (generation === shareGeneration.current) setWithheldId(current.documentId);
        } };
      },
      command: controllable ? command => apply.current(command) : null,
    });
    return () => setView(null);
  }, [apply, controllable, setView, state]);

  // Signal document and transport transitions, not the word/sentence clock.
  // A view becoming private invalidates the last shared snapshot once.
  const wasSharing = useRef(false);
  useEffect(() => {
    if (sharing || wasSharing.current) notifyReaderChanged();
    wasSharing.current = sharing;
  }, [sharing, documentId, isPlaying, playbackPhase, explicitPlaybackNavigationRevision, notifyReaderChanged]);

  /** Turning sharing back on here clears a refusal from another device's setting. */
  const clearWithheld = useCallback(() => {
    shareGeneration.current += 1;
    setWithheldId(null);
  }, []);
  return { apps, sharing, withheld, clearWithheld, sharingAvailable: active && apps.length > 0 };
}
