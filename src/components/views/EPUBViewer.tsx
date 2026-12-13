'use client';

import { useEffect, useEffectEvent, useLayoutEffect, useRef, useCallback, useState } from 'react';
import type { Book, Contents, NavItem, Rendition } from 'epubjs';
import { useTTS, useTTSHighlight } from '@/contexts/TTSContext';
import { useEPUBTheme } from '@/hooks/epub/useEPUBTheme';
import { useEpubSavedHighlights } from '@/hooks/epub/useEpubSavedHighlights';
import { useReaderAppearance } from '@/contexts/ReaderAppearanceContext';
import { useEPUBResize } from '@/hooks/epub/useEPUBResize';
import type { EpubDocumentState } from '@/app/(app)/epub/[id]/useEpubDocument';
import { hardenEpubSection } from '@/lib/client/epub/epub-section-hardening';
import { unlockPageAudioOnGesture } from '@/lib/client/tts/page-audio';
import { relayEpubKeyDown } from '@/hooks/audio/usePlaybackKeyboardControls';

interface EPUBViewerProps {
  className?: string;
  /** Space kept below the book for a bar floating over it; filled with the book's page colour. */
  bottomInset?: number;
  onReady?: () => void;
  onError?: (error: Error) => void;
  epubState: Pick<
    EpubDocumentState,
    | 'currDocData'
    | 'isPlaybackReady'
    | 'placementLifecycle'
    | 'renderedTextRevision'
    | 'renderedTextMapsRef'
    | 'handleLocationChanged'
    | 'bookRef'
    | 'renditionRef'
    | 'setToc'
    | 'setRendition'
    | 'refreshRenderedPlacement'
    | 'highlightSegment'
    | 'clearHighlights'
    | 'highlightWordIndex'
    | 'followSpokenWord'
    | 'clearWordHighlights'
  >;
}

function EpubRenditionHost({
  data,
  onError,
  onRendition,
  onToc,
}: {
  data: ArrayBuffer;
  onError?: (error: Error) => void;
  onRendition: (rendition: Rendition) => void;
  onToc: (toc: NavItem[]) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const reportToc = useEffectEvent(onToc);
  const reportRendition = useEffectEvent(onRendition);
  const reportError = useEffectEvent((error: Error) => onError?.(error));

  useEffect(() => {
    let active = true;
    let book: Book | null = null;
    let rendition: Rendition | null = null;

    void import('epubjs')
      .then(async ({ default: createBook }) => {
        book = createBook(data);
        const [, navigation] = await Promise.all([book.opened, book.loaded.navigation]);
        if (!active || !hostRef.current || !book.isOpen) return;

        reportToc(navigation.toc);
        // Sections are stripped of script so the frame can allow scripts:
        // WebKit only dispatches the reader's listeners in a frame that does.
        book.spine.hooks.content.register(hardenEpubSection);
        rendition = book.renderTo(hostRef.current, {
          width: '100%',
          height: '100%',
          allowScriptedContent: true,
        });
        rendition.hooks.content.register((contents: Contents) => { unlockPageAudioOnGesture(contents.document); });
        rendition.on('keydown', relayEpubKeyDown);
        reportRendition(rendition);
        // Deliberately do not call display here. The document controller waits
        // for the authoritative plan, resolves its stable locator to one CFI,
        // and owns the single startup display command.
      })
      .catch((error) => {
        if (!active) return;
        reportError(
          error instanceof Error ? error : new Error('Failed to render EPUB'),
        );
      });

    return () => {
      active = false;
      try {
        rendition?.destroy();
      } catch {
        // The book teardown below is the final ownership boundary.
      }
      try {
        book?.destroy();
      } catch {
        // Already closed renditions are safe to discard.
      }
    };
  }, [data]);

  return <div ref={hostRef} className="h-full w-full" />;
}

export function EPUBViewer({ className = '', bottomInset = 0, epubState, onReady, onError }: EPUBViewerProps) {
  const {
    currDocData,
    isPlaybackReady,
    placementLifecycle,
    renderedTextRevision,
    renderedTextMapsRef,
    handleLocationChanged,
    bookRef,
    renditionRef,
    setToc,
    setRendition,
    refreshRenderedPlacement,
    highlightSegment,
    clearHighlights,
    highlightWordIndex,
    clearWordHighlights,
    followSpokenWord,
  } = epubState;
  const {
    registerLocationChangeHandler,
    followingNarration,
  } = useTTS();
  const {
    currentSegment,
    currentSentenceAlignment,
    currentWordIndex
  } = useTTSHighlight();
  const { presentation: { epubTheme, highlightWords: epubWordHighlightEnabled } } = useReaderAppearance();
  const [activeRendition, setActiveRendition] = useState<Rendition>();
  const { typography } = useReaderAppearance();
  const { pageColor } = useEPUBTheme(epubTheme, activeRendition, typography, () => {
    void refreshRenderedPlacement({ preservePlaybackCursor: true });
  });
  useEpubSavedHighlights({ renderedTextMapsRef, renderedTextRevision });
  const containerRef = useRef<HTMLDivElement>(null);
  const { isResizing, setIsResizing, dimensions } = useEPUBResize(containerRef);

  const handleRendition = useCallback((rendition: Rendition) => {
    setActiveRendition(rendition);
    setRendition(rendition);
  }, [setRendition]);

  const checkResize = useCallback(() => {
    if (isResizing && dimensions && bookRef.current?.isOpen && renditionRef.current) {
      void refreshRenderedPlacement({ preservePlaybackCursor: true });
      setIsResizing(false);

      return true;
    } else {
      return false;
    }
  }, [isResizing, setIsResizing, dimensions, bookRef, renditionRef, refreshRenderedPlacement]);

  // Re-extract rendered text after a responsive reflow without changing the
  // canonical playback cursor or disabling active audio.
  useEffect(() => {
    if (checkResize()) return;
  }, [checkResize]);

  // Register the location change handler
  useEffect(() => {
    registerLocationChangeHandler(handleLocationChanged);
    return () => {
      registerLocationChangeHandler(null);
    };
  }, [
    registerLocationChangeHandler,
    handleLocationChanged,
  ]);

  // Handle highlighting
  useLayoutEffect(() => {
    if (!isPlaybackReady) return;
    if (currentSegment) {
      if (!highlightSegment(currentSegment) && followingNarration) {
        onError?.(new Error('The selected worker-plan segment did not map to the rendered EPUB.'));
        return;
      }
    } else {
      clearHighlights();
    }
    onReady?.();
  }, [
    currentSegment,
    followingNarration,
    renderedTextRevision,
    highlightSegment,
    clearHighlights,
    isPlaybackReady,
    onError,
    onReady,
  ]);

  useEffect(() => {
    if (placementLifecycle.error) onError?.(placementLifecycle.error);
  }, [onError, placementLifecycle.error]);

  // Word-level highlight layered on top of the block highlight. A layout effect
  // so a sentence change commits both layers before the browser paints.
  useLayoutEffect(() => {
    if (!epubWordHighlightEnabled) {
      clearWordHighlights();
      return;
    }

    if (currentWordIndex === null || currentWordIndex === undefined || currentWordIndex < 0) {
      clearWordHighlights();
      return;
    }

    if (!currentSentenceAlignment) {
      clearWordHighlights();
      return;
    }

    highlightWordIndex(
      currentSentenceAlignment,
      currentWordIndex,
      currentSegment
    );
  }, [
    currentWordIndex,
    currentSegment,
    currentSentenceAlignment,
    epubWordHighlightEnabled,
    renderedTextRevision,
    clearWordHighlights,
    highlightWordIndex
  ]);

  // A sentence that runs onto the next page turns it on the first word spoken
  // there, using word timings when the segment has them.
  useEffect(() => {
    if (!isPlaybackReady || !followingNarration) return;
    followSpokenWord(currentSegment, currentSentenceAlignment, currentWordIndex);
  }, [
    currentSegment,
    currentSentenceAlignment,
    currentWordIndex,
    followingNarration,
    followSpokenWord,
    isPlaybackReady,
    renderedTextRevision,
  ]);

  if (!currDocData) return null;

  return (
    <div
      className={`h-full flex flex-col relative z-0 ${className}`}
      data-placement-status={placementLifecycle.status}
      ref={containerRef}
      style={bottomInset ? { paddingBottom: bottomInset, background: pageColor ?? undefined } : undefined}
    >
      <div className="flex-1 min-h-0">
        <EpubRenditionHost
          data={currDocData}
          onError={onError}
          onRendition={handleRendition}
          onToc={setToc}
        />
      </div>
    </div>
  );
}
