'use client';

import { useCallback, useRef, type MutableRefObject, type RefObject } from 'react';
import type { Book, Rendition } from 'epubjs';

import type { TTSSegmentLocator } from '@/types/client';
import { isStableEpubLocator } from '@/types/client';

import {
  drainLatestNavigation,
  isCfiWithinRenderedRange,
  isDirectionalEpubLocation,
  shouldNavigateToDifferentCfi,
  type EpubLocationChangeIntent,
  type EpubLocation,
  type EpubPlacementIntent,
  type EpubSettlingDisplay,
} from '@/lib/client/epub/location-controller';

type UseEpubLocationControllerParams = {
  isEpubSetOnceRef: MutableRefObject<boolean>;
  placementIntentRef: MutableRefObject<EpubPlacementIntent>;
  setIsEpub: (isEpub: boolean) => void;
  bookRef: RefObject<Book | null>;
  renditionRef: RefObject<Rendition | undefined>;
  settlingDisplayRef: RefObject<EpubSettlingDisplay | null>;
  resolveLocatorToCfi: (locator: TTSSegmentLocator) => Promise<string | null>;
  followingNarrationRef: Readonly<MutableRefObject<boolean>>;
};

function isEpubLocatorTarget(value: EpubLocation | TTSSegmentLocator): value is TTSSegmentLocator {
  return !!value && typeof value === 'object' && isStableEpubLocator(value);
}

type PendingLocatorNavigation = {
  location: TTSSegmentLocator;
  intent: EpubLocationChangeIntent;
};

export function useEPUBLocationController({
  isEpubSetOnceRef,
  placementIntentRef,
  setIsEpub,
  bookRef,
  renditionRef,
  settlingDisplayRef,
  resolveLocatorToCfi,
  followingNarrationRef,
}: UseEpubLocationControllerParams): (
  location: EpubLocation | TTSSegmentLocator,
  intent?: EpubLocationChangeIntent,
) => Promise<boolean> | undefined {
  const locatorNavigationStateRef = useRef({
    pending: null as PendingLocatorNavigation | null,
    running: false,
  });

  // Resolves once the navigation settles: true when the rendition moved,
  // false when it could not.
  const safeRenditionNavigate = useCallback((
    navigation: 'next' | 'prev' | 'display',
    location?: string,
  ): Promise<boolean> => {
    const book = bookRef.current;
    const rendition = renditionRef.current;
    const settlingDisplay = settlingDisplayRef.current;
    if (!book?.isOpen || !rendition || !settlingDisplay || (navigation === 'display' && !location)) return Promise.resolve(false);

    try {
      if (navigation !== 'display') settlingDisplay.clear();
      const navigated = navigation === 'display'
        ? settlingDisplay.display(location!)
        : navigation === 'next' ? rendition.next() : rendition.prev();
      return Promise.resolve(navigated).then(() => true, (error: unknown) => {
        console.warn(`EPUB rendition ${navigation} failed:`, error);
        return false;
      });
    } catch (error) {
      console.warn(`EPUB rendition ${navigation} failed:`, error);
      return Promise.resolve(false);
    }
  }, [bookRef, renditionRef, settlingDisplayRef]);

  const drainLocatorNavigation = useCallback(async () => {
    await drainLatestNavigation(
      locatorNavigationStateRef.current,
      async (pending) => {
        // A failed resolve must not end the drain while a newer locator is queued.
        const cfi = await resolveLocatorToCfi(pending.location).catch((error: unknown) => {
          console.warn('EPUB locator resolution failed:', error);
          return null;
        });
        if (!cfi) console.warn('Unable to resolve EPUB locator to CFI:', pending.location);
        return cfi;
      },
      async (cfi, pending) => {
        if (pending.intent === 'playback-follow' && !followingNarrationRef.current) return;
        const book = bookRef.current;
        const rendition = renditionRef.current;
        const settlingDisplay = settlingDisplayRef.current;
        if (!book?.isOpen || !rendition || !settlingDisplay) return;
        if (
          pending.intent === 'playback-follow'
          && isCfiWithinRenderedRange(
            cfi,
            rendition.location?.start?.cfi,
            rendition.location?.end?.cfi,
            (left, right) => rendition.epubcfi.compare(left, right),
          )
        ) {
          return;
        }

        placementIntentRef.current = pending.intent;
        await settlingDisplay.display(cfi);
      },
    );
  }, [bookRef, followingNarrationRef, placementIntentRef, renditionRef, resolveLocatorToCfi, settlingDisplayRef]);

  const handleLocationChanged = useCallback((
    location: EpubLocation | TTSSegmentLocator,
    intent: EpubLocationChangeIntent = 'manual',
  ): Promise<boolean> | undefined => {
    if (isEpubLocatorTarget(location)) {
      if (!isEpubSetOnceRef.current) {
        setIsEpub(true);
        isEpubSetOnceRef.current = true;
      }
      locatorNavigationStateRef.current.pending = { location, intent };
      void drainLocatorNavigation().catch((error) => {
        placementIntentRef.current = 'renderer';
        console.warn('EPUB locator navigation failed:', error);
      });
      return;
    }

    // Handle directional navigation before first-location initialization so
    // "prev"/"next" are not treated as raw CFI strings.
    if (isDirectionalEpubLocation(location) && renditionRef.current) {
      if (!isEpubSetOnceRef.current) {
        setIsEpub(true);
        isEpubSetOnceRef.current = true;
      }
      placementIntentRef.current = intent;
      return safeRenditionNavigate(location === 'next' ? 'next' : 'prev');
    }

    if (!bookRef.current?.isOpen || !renditionRef.current) return;

    // If the location is a CFI string that doesn't match the current rendered position,
    // navigate there and let the subsequent locationChanged callback handle text extraction.
    if (renditionRef.current?.location) {
      const currentStartCfi = renditionRef.current.location?.start?.cfi;
      if (shouldNavigateToDifferentCfi(location, currentStartCfi)) {
        // Programmatic cross-location jumps (segments sidebar / TTS navigation)
        // should keep autoplay intent after the rendition finishes navigating.
        placementIntentRef.current = 'manual';
        safeRenditionNavigate('display', location);
        return;
      }
    }

    // Handle special 'next' and 'prev' cases
    if (location === 'next' && renditionRef.current) {
      placementIntentRef.current = 'manual';
      safeRenditionNavigate('next');
      return;
    }
    if (location === 'prev' && renditionRef.current) {
      placementIntentRef.current = 'manual';
      safeRenditionNavigate('prev');
      return;
    }

  }, [
    bookRef,
    drainLocatorNavigation,
    isEpubSetOnceRef,
    renditionRef,
    placementIntentRef,
    safeRenditionNavigate,
    setIsEpub,
  ]);

  return handleLocationChanged;
}
