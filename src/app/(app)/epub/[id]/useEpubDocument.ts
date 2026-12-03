'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';

import type { Book, Contents, NavItem, Rendition } from 'epubjs';

import { useTTS } from '@/contexts/TTSContext';
import { useEPUBHighlighting } from '@/hooks/epub/useEPUBHighlighting';
import { useReaderAppearance } from '@/contexts/ReaderAppearanceContext';
import { useEPUBLocationController } from '@/hooks/epub/useEPUBLocationController';
import {
  createEpubSettlingDisplay,
  shouldPreserveEpubPlaybackCursor,
  type EpubLocationChangeIntent,
  type EpubPlacementIntent,
  type EpubSettlingDisplay,
} from '@/lib/client/epub/location-controller';
import {
  buildRenderedTextMaps,
  isRectPastViewport,
  rangeViewportRect,
  resolveRenderedPageStart,
  type EpubRenderedTextMap,
} from '@/lib/client/epub/epub-rendered-text-maps';
import {
  clearEpubWindowIndex,
  resolveEpubLocatorToCfi,
} from '@/lib/client/epub/location-index';
import {
  IDLE_EPUB_PLACEMENT,
  readEpubCommittedLocation,
  type EpubCommittedLocation,
  type EpubPlacementLifecycle,
} from '@/lib/client/epub/plan-backed-placement';
import { normalizeOptionalLanguageTag } from '@openreader/tts/language';
import type { CanonicalTtsSegment } from '@openreader/tts/segment-plan';
import type { EPUBDocument } from '@/types/documents';
import { isStableEpubLocator, type TTSSegmentLocator } from '@/types/client';
import type { TTSSentenceAlignment } from '@/types/tts';
import {
  readingPositionAt,
  resolveReadingPositionOrdinal,
  type ReadingPosition,
} from '@/lib/shared/reading-position';
import { useEpubTapToSeek } from '@/hooks/epub/useEpubTapToSeek';

type EpubPlacementOptions = {
  preservePlaybackCursor?: boolean;
};

type RefreshRenderedPlacement = (options?: EpubPlacementOptions) => Promise<void>;

type RequestCommittedPlacement = (
  book: Book,
  rendition: Rendition,
  location: EpubCommittedLocation,
  options?: EpubPlacementOptions,
) => Promise<void>;

export interface EpubDocumentState {
  currDocData: ArrayBuffer | undefined;
  currDocName: string | undefined;
  currDocPages: number | undefined;
  currDocPage: number | string;
  metadataLanguage: string | null;
  isPlaybackReady: boolean;
  placementLifecycle: EpubPlacementLifecycle;
  renderedTextRevision: number;
  /** The committed text maps of the rendered sections; `renderedTextRevision` changes with them. */
  renderedTextMapsRef: RefObject<EpubRenderedTextMap[]>;
  refreshRenderedPlacement: RefreshRenderedPlacement;
  failPlacement: (error: Error) => void;
  bookRef: RefObject<Book | null>;
  renditionRef: RefObject<Rendition | undefined>;
  toc: NavItem[];
  setToc: (toc: NavItem[]) => void;
  handleLocationChanged: (
    location: string | number | TTSSegmentLocator,
    intent?: EpubLocationChangeIntent,
  ) => void;
  setRendition: (rendition: Rendition) => void;
  highlightSegment: (segment: CanonicalTtsSegment | null | undefined) => boolean;
  clearHighlights: () => void;
  highlightWordIndex: (
    alignment: TTSSentenceAlignment | undefined,
    wordIndex: number | null | undefined,
    segment: CanonicalTtsSegment | null | undefined
  ) => void;
  clearWordHighlights: () => void;
  followSpokenWord: (
    segment: CanonicalTtsSegment | null | undefined,
    alignment: TTSSentenceAlignment | undefined,
    wordIndex: number | null | undefined,
  ) => void;
}

/**
 * Route-local EPUB reader state. EPUB.js owns rendering; the worker plan owns
 * every playback row. A rendered location becomes ready only after its stable
 * spine anchor resolves to an ordinal from that already-applied plan.
 */
export function useEpubDocument(
  document: EPUBDocument,
  initialPosition: ReadingPosition | null,
): EpubDocumentState {
  const {
    currDocPage,
    currDocPages,
    playbackPlanReady,
    playbackPlanSegmentCount,
    reconcileEpubRenderedAnchor,
    resolveEpubPlanLocator,
    setIsEPUB,
    currentSentenceOrdinal,
    playbackSegments,
    skipToOrdinal,
    setFollowingNarration,
    followingNarrationRef,
  } = useTTS();
  const { presentation: { highlightSegment: epubHighlightEnabled, highlightWords: epubWordHighlightEnabled, showsLayout: readerShowsLayout } } = useReaderAppearance();

  const currDocData = document.data;
  const currDocName = document.name;
  const [metadataLanguage, setMetadataLanguage] = useState<string | null>(null);
  const [placementLifecycle, setPlacementLifecycle] = useState<EpubPlacementLifecycle>(IDLE_EPUB_PLACEMENT);
  const [renderedTextRevision, setRenderedTextRevision] = useState(0);
  // Advances for every new rendition so a replacement book re-runs startup display.
  const [renditionGeneration, setRenditionGeneration] = useState(0);

  const bookRef = useRef<Book | null>(null);
  const renditionRef = useRef<Rendition | undefined>(undefined);
  const settlingDisplayRef = useRef<EpubSettlingDisplay | null>(null);
  const [toc, setToc] = useState<NavItem[]>([]);
  const isEPUBSetOnce = useRef(false);
  const renditionEventsCleanupRef = useRef<(() => void) | null>(null);
  const placementIntentRef = useRef<EpubPlacementIntent>('initial');
  const renderedTextMapsRef = useRef<EpubRenderedTextMap[]>([]);
  const placementOwnerRef = useRef(0);
  const completedPlacementCfiRef = useRef<string | null>(null);
  const committedLocationRef = useRef<EpubCommittedLocation | null>(null);
  // Once the first placement commits, playback stays ready through later re-placements.
  const [initialPlacementCommitted, setInitialPlacementCommitted] = useState(false);
  const playbackPlanReadyRef = useRef(playbackPlanReady);
  const requestPlacementRef = useRef<RequestCommittedPlacement | null>(null);
  // The saved playback cursor a new rendition opens at, and the resolved
  // ordinal the first placement still has to select.
  const initialPositionRef = useRef<ReadingPosition | null>(initialPosition);
  const pendingInitialOrdinalRef = useRef<number | null>(null);
  const playbackSegmentsRef = useRef<CanonicalTtsSegment[]>(playbackSegments);
  // Navigation callbacks change identity whenever playback state does (each
  // SSE seek-layout update during generation). Placement reads the latest ones
  // through refs: as dependencies they re-ran a full placement every few
  // seconds, which rebuilt the text maps and blanked the highlights.
  const reconcileEpubRenderedAnchorRef = useRef(reconcileEpubRenderedAnchor);
  const skipToOrdinalRef = useRef(skipToOrdinal);
  useLayoutEffect(() => {
    reconcileEpubRenderedAnchorRef.current = reconcileEpubRenderedAnchor;
    skipToOrdinalRef.current = skipToOrdinal;
    playbackSegmentsRef.current = playbackSegments;
    playbackPlanReadyRef.current = playbackPlanReady;
  }, [playbackPlanReady, playbackSegments, reconcileEpubRenderedAnchor, skipToOrdinal]);
  const startupDisplayStartedRef = useRef(false);
  const startupDisplayOwnerRef = useRef(0);

  const {
    clearHighlights,
    highlightSegment,
    clearWordHighlights,
    highlightWordIndex,
    resolveWordRange,
    setRenderedTextMaps,
  } = useEPUBHighlighting({
    appearance: useReaderAppearance().highlights,
    epubHighlightEnabled,
    epubWordHighlightEnabled,
    renderedTextMapsRef,
  });

  useEpubTapToSeek({ renditionRef, renditionGeneration, renderedTextMapsRef });

  useEffect(() => () => {
    // Imperative teardown only. The route-local provider and keyed renderer own
    // React state lifetime; Strict Mode cleanup must not write startup state.
    placementOwnerRef.current += 1;
    startupDisplayOwnerRef.current += 1;
    renditionEventsCleanupRef.current?.();
    renditionEventsCleanupRef.current = null;
    clearEpubWindowIndex(bookRef.current);
    bookRef.current = null;
    renditionRef.current = undefined;
  }, []);

  const runRenderedPlacement = useCallback(async (
    owner: number,
    book: Book,
    rendition: Rendition,
    location: EpubCommittedLocation,
    options: EpubPlacementOptions,
  ): Promise<void> => {
    const preservePlaybackCursor = options.preservePlaybackCursor === true;
    const ownsPlacement = () => (
      placementOwnerRef.current === owner
      && bookRef.current === book
      && renditionRef.current === rendition
    );
    try {
      if (!book.isOpen) throw new Error('The EPUB renderer closed before placement completed.');

      const { startCfi, endCfi } = location;

      // An authoritative empty plan needs rendition readiness, but there is no
      // ordinal to map. Complete it before DOM range extraction so an empty book
      // or non-text cover page cannot deadlock the reader gate.
      if (playbackPlanReady && playbackPlanSegmentCount === 0) {
        const emptyResult = reconcileEpubRenderedAnchorRef.current({
          locator: null,
          hasReadableText: false,
          shouldPause: false,
          preservePlaybackCursor,
        });
        if (!ownsPlacement()) return;
        if (emptyResult.status !== 'empty-plan') {
          throw new Error('The authoritative empty EPUB plan could not complete placement.');
        }
        setRenderedTextMaps([]);
        completedPlacementCfiRef.current = startCfi;
        setInitialPlacementCommitted(true);
        placementIntentRef.current = 'renderer';
        setPlacementLifecycle({ status: 'empty-plan', error: null });
        return;
      }

      const previousMaps = renderedTextMapsRef.current;
      const maps = buildRenderedTextMaps(rendition, previousMaps);
      const pageStart = resolveRenderedPageStart(maps, startCfi, endCfi);
      if (!pageStart) {
        throw new Error('The rendered EPUB position could not be mapped to a stable spine anchor.');
      }

      const locator: TTSSegmentLocator = {
        readerType: 'epub',
        spineHref: pageStart.spineHref,
        spineIndex: pageStart.spineIndex,
        charOffset: pageStart.charOffset,
      };
      const mapsChanged = maps.length !== previousMaps.length
        || maps.some((map, index) => map !== previousMaps[index]);
      if (mapsChanged) {
        setRenderedTextMaps(maps);
        // Rendered maps are part of the surface commit. They live in refs for
        // range lookup, so publish an explicit revision that makes an unchanged
        // selected ordinal repaint against the newly committed rendition.
        setRenderedTextRevision((revision) => revision + 1);
      }

      const result = reconcileEpubRenderedAnchorRef.current({
        locator,
        hasReadableText: pageStart.hasReadableText,
        shouldPause: false,
        preservePlaybackCursor,
      });
      if (!ownsPlacement()) return;

      if (result.status === 'waiting-plan') {
        setPlacementLifecycle({ status: 'waiting-plan', error: null });
        return;
      }
      if (result.status === 'invalid-anchor') {
        throw new Error('The rendered EPUB anchor was not a stable spine coordinate.');
      }
      if (result.status === 'unmapped-anchor') {
        throw new Error('The rendered EPUB position did not map to the authoritative playback plan.');
      }
      // The page showing the saved segment selects its first sentence; the
      // first placement then moves the cursor onto the saved sentence itself.
      const savedOrdinal = pendingInitialOrdinalRef.current;
      pendingInitialOrdinalRef.current = null;

      completedPlacementCfiRef.current = startCfi;
      setInitialPlacementCommitted(true);
      placementIntentRef.current = 'renderer';
      if (!ownsPlacement()) return;
      setPlacementLifecycle({
        status: result.status === 'empty-plan' ? 'empty-plan' : 'ready',
        error: null,
      });
      if (result.status === 'selected' && savedOrdinal !== null && savedOrdinal !== result.ordinal) {
        skipToOrdinalRef.current(savedOrdinal);
      }
    } catch (error) {
      const resolved = error instanceof Error ? error : new Error('Failed to place the EPUB reader');
      if (!ownsPlacement()) return;
      placementIntentRef.current = 'renderer';
      console.error('Failed to reconcile rendered EPUB position:', resolved);
      setPlacementLifecycle({ status: 'failed', error: resolved });
    }
  }, [
    playbackPlanReady,
    playbackPlanSegmentCount,
    setPlacementLifecycle,
    setRenderedTextMaps,
  ]);

  const requestCommittedPlacement = useCallback<RequestCommittedPlacement>(async (
    book,
    rendition,
    location,
    options = {},
  ) => {
    if (!playbackPlanReadyRef.current) {
      setPlacementLifecycle({ status: 'waiting-plan', error: null });
      return;
    }
    if (
      completedPlacementCfiRef.current === location.startCfi
    ) return;

    const owner = placementOwnerRef.current + 1;
    placementOwnerRef.current = owner;
    setPlacementLifecycle({ status: 'placing', error: null });
    await runRenderedPlacement(owner, book, rendition, location, options);
  }, [runRenderedPlacement]);
  useLayoutEffect(() => {
    requestPlacementRef.current = requestCommittedPlacement;
  }, [requestCommittedPlacement]);

  const refreshRenderedPlacement = useCallback<RefreshRenderedPlacement>(async (
    options = {},
  ) => {
    const book = bookRef.current;
    const rendition = renditionRef.current;
    if (!book?.isOpen || !rendition) return;
    const location = committedLocationRef.current ?? readEpubCommittedLocation(rendition.location);
    if (!location) return;
    committedLocationRef.current = location;
    completedPlacementCfiRef.current = null;
    await requestCommittedPlacement(book, rendition, location, options);
  }, [requestCommittedPlacement]);

  /** The plan segment holding the saved cursor, or null to open at the start. */
  const resolveSavedSegment = useCallback((): CanonicalTtsSegment | null => {
    const plan = playbackSegmentsRef.current;
    const ordinal = resolveReadingPositionOrdinal(plan, initialPositionRef.current);
    return ordinal === null ? null : plan.find((segment) => segment.ordinal === ordinal) ?? null;
  }, []);

  const issueInitialDisplay = useCallback(async (): Promise<void> => {
    const book = bookRef.current;
    const rendition = renditionRef.current;
    if (
      !book?.isOpen
      || !rendition
      || !playbackPlanReadyRef.current
      || startupDisplayStartedRef.current
    ) return;

    const owner = startupDisplayOwnerRef.current + 1;
    startupDisplayOwnerRef.current = owner;
    startupDisplayStartedRef.current = true;
    setPlacementLifecycle({ status: 'placing', error: null });
    const ownsDisplay = () => (
      startupDisplayOwnerRef.current === owner
      && bookRef.current === book
      && renditionRef.current === rendition
      && book.isOpen
    );

    try {
      const saved = resolveSavedSegment();
      const resolution = resolveEpubPlanLocator(
        isStableEpubLocator(saved?.ownerLocator) ? saved.ownerLocator : null,
      );
      if (resolution.status === 'waiting-plan') {
        throw new Error('The authoritative EPUB plan was not available for initial placement.');
      }
      if (resolution.status === 'invalid-locator') {
        throw new Error('The authoritative EPUB plan does not contain a stable initial locator.');
      }
      if (resolution.status === 'unmapped-locator') {
        throw new Error('The saved EPUB position does not map to the authoritative playback plan.');
      }

      let displayTarget: string | undefined;
      if (resolution.status === 'selected') {
        const resolved = await resolveEpubLocatorToCfi(book, resolution.displayLocator);
        if (!ownsDisplay()) return;
        if (!resolved) {
          throw new Error('The stable EPUB position could not be resolved by the rendition.');
        }
        displayTarget = resolved;
      }
      pendingInitialOrdinalRef.current = saved?.ordinal ?? null;

      await Promise.resolve(displayTarget ? settlingDisplayRef.current?.display(displayTarget) : rendition.display());
      if (!ownsDisplay()) return;
    } catch (error) {
      if (!ownsDisplay()) return;
      const resolved = error instanceof Error ? error : new Error('Failed to place the EPUB reader');
      console.error('Failed to issue the EPUB startup display:', resolved);
      setPlacementLifecycle({ status: 'failed', error: resolved });
    }
  }, [resolveEpubPlanLocator, resolveSavedSegment]);

  useEffect(() => {
    const book = bookRef.current;
    const rendition = renditionRef.current;
    if (!book?.isOpen || !rendition) return;
    completedPlacementCfiRef.current = null;
    placementOwnerRef.current += 1;
    if (!playbackPlanReady) {
      // Records that the open rendition is now waiting on the replaced plan.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPlacementLifecycle({ status: 'waiting-plan', error: null });
      return;
    }
    if (!committedLocationRef.current) {
      void issueInitialDisplay();
      return;
    }
    void refreshRenderedPlacement({
      preservePlaybackCursor: shouldPreserveEpubPlaybackCursor(placementIntentRef.current),
    });
  }, [renditionGeneration, issueInitialDisplay, playbackPlanReady, refreshRenderedPlacement]);

  const failPlacement = useCallback((error: Error) => {
    placementOwnerRef.current += 1;
    startupDisplayOwnerRef.current += 1;
    completedPlacementCfiRef.current = null;
    setPlacementLifecycle({ status: 'failed', error });
  }, []);

  const setRendition = useCallback((rendition: Rendition) => {
    renditionEventsCleanupRef.current?.();
    const book = rendition.book;
    bookRef.current = book;
    renditionRef.current = rendition;
    const settlingDisplay = createEpubSettlingDisplay(rendition);
    settlingDisplayRef.current = settlingDisplay;
    setRenditionGeneration((generation) => generation + 1);
    committedLocationRef.current = null;
    completedPlacementCfiRef.current = null;
    placementOwnerRef.current += 1;
    startupDisplayOwnerRef.current += 1;
    startupDisplayStartedRef.current = false;
    placementIntentRef.current = 'initial';
    setPlacementLifecycle({
      status: playbackPlanReadyRef.current ? 'placing' : 'waiting-plan',
      error: null,
    });

    const commitLocation = (candidate: unknown) => {
      if (renditionRef.current !== rendition || !book.isOpen) return;
      const location = readEpubCommittedLocation(candidate);
      if (!location) return;
      committedLocationRef.current = location;
      if (!isEPUBSetOnce.current) {
        setIsEPUB(true);
        isEPUBSetOnce.current = true;
      }
      void requestPlacementRef.current?.(
        book,
        rendition,
        location,
        {
          preservePlaybackCursor: shouldPreserveEpubPlaybackCursor(placementIntentRef.current),
        },
      );
    };
    const requestFromRendered = () => commitLocation(rendition.location);
    const requestFromRelocated = (location: unknown) => commitLocation(location ?? rendition.location);

    // EPUB.js follows in-book links (a contents page, footnotes) itself, so the
    // jump is marked as manual navigation before its relocation commits.
    const markLinkNavigation = () => {
      if (renditionRef.current === rendition) {
        setFollowingNarration(false);
        settlingDisplay.clear();
        placementIntentRef.current = 'manual';
      }
    };
    const watchLinks = (contents: Contents) => contents?.on('linkClicked', markLinkNavigation);
    const current = rendition.getContents() as unknown as Contents | Contents[];
    (Array.isArray(current) ? current : [current]).forEach(watchLinks);
    rendition.hooks.content.register(watchLinks);
    rendition.on('rendered', requestFromRendered);
    rendition.on('relocated', requestFromRelocated);
    renditionEventsCleanupRef.current = () => {
      rendition.hooks.content.deregister(watchLinks);
      rendition.off('rendered', requestFromRendered);
      rendition.off('relocated', requestFromRelocated);
      settlingDisplay.dispose();
    };

    void book.loaded.metadata
      .then((metadata) => {
        if (bookRef.current !== book) return;
        setMetadataLanguage(normalizeOptionalLanguageTag(metadata.language));
      })
      .catch((error) => {
        if (bookRef.current !== book) return;
        setMetadataLanguage(null);
        console.warn('Failed to read EPUB language metadata:', error);
      });
  }, [setIsEPUB, setFollowingNarration]);

  const resolveLocatorToCfi = useCallback((locator: TTSSegmentLocator) => (
    resolveEpubLocatorToCfi(bookRef.current, locator)
  ), []);

  const navigateRendition = useEPUBLocationController({
    isEpubSetOnceRef: isEPUBSetOnce,
    placementIntentRef,
    setIsEpub: setIsEPUB,
    bookRef,
    renditionRef,
    settlingDisplayRef,
    resolveLocatorToCfi,
    followingNarrationRef,
  });
  const handleLocationChanged = useCallback<typeof navigateRendition>((location, intent = 'manual') => {
    if (intent === 'manual') setFollowingNarration(false);
    return navigateRendition(location, intent);
  }, [navigateRendition, setFollowingNarration]);

  // One turn at a time: a word spoken while a turn is still relocating must
  // not queue a second one past the page being read. Once the page has moved,
  // the spoken word lies inside it again, so no page marker is needed. The
  // guard names the rendition that turned: a replaced rendition's navigation
  // may never settle, and must neither block nor release a newer turn.
  const followTurnRenditionRef = useRef<unknown>(null);
  const followSpokenWord = useCallback<EpubDocumentState['followSpokenWord']>((segment, alignment, wordIndex) => {
    const current = renditionRef.current;
    if (!followingNarrationRef.current || !current || followTurnRenditionRef.current === current) return;
    const rendition = current as unknown as {
      manager?: { container?: HTMLElement };
      settings?: { direction?: string };
    } | undefined;
    const viewport = rendition?.manager?.container;
    if (!viewport) return;
    const word = resolveWordRange(alignment, wordIndex, segment);
    const rect = word ? rangeViewportRect(word.range) : null;
    if (!rect || !isRectPastViewport(rect, viewport.getBoundingClientRect(), rendition?.settings?.direction)) return;
    const turn = navigateRendition('next', 'playback-follow');
    if (!turn) return;
    followTurnRenditionRef.current = current;
    void turn.finally(() => {
      if (followTurnRenditionRef.current === current) followTurnRenditionRef.current = null;
    });
  }, [followingNarrationRef, navigateRendition, resolveWordRange]);

  // Plain-text reading mode has no rendition to commit a placement, so the
  // saved cursor anchors playback directly against the plan.
  const [planTextAnchored, setPlanTextAnchored] = useState(false);
  useEffect(() => {
    if (readerShowsLayout || planTextAnchored || !playbackPlanReady) return;
    if (currentSentenceOrdinal === null) {
      const saved = resolveSavedSegment();
      const resolution = resolveEpubPlanLocator(
        isStableEpubLocator(saved?.ownerLocator) ? saved.ownerLocator : null,
      );
      if (resolution.status === 'waiting-plan') return;
      if (resolution.status === 'selected') {
        reconcileEpubRenderedAnchor({
          locator: resolution.displayLocator,
          hasReadableText: true,
          shouldPause: false,
        });
        if (saved && saved.ordinal !== resolution.ordinal) skipToOrdinal(saved.ordinal);
      }
    }
    // Records that the one-time anchoring command above has run.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPlanTextAnchored(true);
  }, [
    currentSentenceOrdinal,
    planTextAnchored,
    playbackPlanReady,
    readerShowsLayout,
    reconcileEpubRenderedAnchor,
    resolveEpubPlanLocator,
    resolveSavedSegment,
    skipToOrdinal,
  ]);

  // Without a rendition the cursor is the only position, so showing the book
  // again opens the rendition where plain-text reading left off.
  useEffect(() => {
    if (readerShowsLayout || !planTextAnchored || currentSentenceOrdinal === null) return;
    const position = readingPositionAt(playbackSegments, currentSentenceOrdinal);
    if (position) initialPositionRef.current = position;
  }, [currentSentenceOrdinal, planTextAnchored, playbackSegments, readerShowsLayout]);

  const isPlaybackReady = readerShowsLayout
    ? initialPlacementCommitted
      || placementLifecycle.status === 'ready'
      || placementLifecycle.status === 'empty-plan'
    : planTextAnchored;

  return useMemo(() => ({
    currDocData,
    currDocName,
    currDocPages,
    currDocPage,
    metadataLanguage,
    isPlaybackReady,
    placementLifecycle,
    renderedTextRevision,
    renderedTextMapsRef,
    refreshRenderedPlacement,
    failPlacement,
    bookRef,
    renditionRef,
    toc,
    setToc,
    handleLocationChanged,
    setRendition,
    highlightSegment,
    clearHighlights,
    highlightWordIndex,
    clearWordHighlights,
    followSpokenWord,
  }), [
    currDocData,
    currDocName,
    currDocPages,
    currDocPage,
    metadataLanguage,
    isPlaybackReady,
    placementLifecycle,
    renderedTextRevision,
    refreshRenderedPlacement,
    failPlacement,
    toc,
    handleLocationChanged,
    setRendition,
    highlightSegment,
    clearHighlights,
    highlightWordIndex,
    clearWordHighlights,
    followSpokenWord,
  ]);
}
