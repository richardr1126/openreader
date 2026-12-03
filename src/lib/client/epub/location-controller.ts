import type { Rendition } from 'epubjs';

export type EpubLocation = string | number;
export type EpubLocationChangeIntent = 'manual' | 'playback-follow';
export type EpubPlacementIntent = 'initial' | 'renderer' | 'manual' | 'playback-follow';

export type LatestNavigationState<T> = {
  pending: T | null;
  running: boolean;
};

/**
 * Serialize renderer navigation while coalescing unresolved intermediate
 * targets. A target queued during the current display is always applied after
 * that display, so the newest cursor owns the final rendered location.
 */
export async function drainLatestNavigation<T, U>(
  state: LatestNavigationState<T>,
  resolve: (target: T) => Promise<U | null>,
  navigate: (resolved: U, target: T) => Promise<void>,
): Promise<void> {
  if (state.running) return;
  state.running = true;
  try {
    while (state.pending !== null) {
      const target = state.pending;
      state.pending = null;
      const resolved = await resolve(target);
      if (state.pending) continue;
      if (resolved !== null) await navigate(resolved, target);
    }
  } finally {
    state.running = false;
  }
}

export type EpubSettlingDisplay = {
  display: (target: string) => Promise<void>;
  clear: () => void;
  dispose: () => void;
};

/**
 * Owns a display target until its location commits. EPUB.js shows the target a
 * few frames before it updates `rendition.location`, and restores that older
 * location when a resize lands in between, so the resize is sent on to the
 * target instead.
 */
export function createEpubSettlingDisplay(
  rendition: Pick<Rendition, 'display' | 'on' | 'off'>,
): EpubSettlingDisplay {
  let settling: { target: string; displayed: boolean } | null = null;

  const display = async (target: string): Promise<void> => {
    const entry = { target, displayed: false };
    settling = entry;
    try {
      await rendition.display(target);
      entry.displayed = true;
    } catch (error) {
      if (settling === entry) settling = null;
      throw error;
    }
  };
  const onRelocated = () => {
    // Before its display finishes, a relocation reports an earlier position.
    if (settling?.displayed) settling = null;
  };
  const onResized = () => {
    const entry = settling;
    if (!entry) return;
    // EPUB.js queues its own restore right after this event; follow it.
    queueMicrotask(() => {
      if (settling !== entry) return;
      display(entry.target).catch((error: unknown) => {
        console.warn('EPUB display after resize failed:', error);
      });
    });
  };
  rendition.on('relocated', onRelocated);
  rendition.on('resized', onResized);

  return {
    display,
    clear: () => { settling = null; },
    dispose: () => {
      settling = null;
      rendition.off('relocated', onRelocated);
      rendition.off('resized', onResized);
    },
  };
}

export function shouldPreserveEpubPlaybackCursor(intent: EpubPlacementIntent): boolean {
  return intent !== 'initial';
}

export function isCfiWithinRenderedRange(
  targetCfi: string,
  startCfi: string | undefined,
  endCfi: string | undefined,
  compare: (left: string, right: string) => number,
): boolean {
  if (!startCfi || !endCfi) return false;
  try {
    return compare(targetCfi, startCfi) >= 0
      && compare(targetCfi, endCfi) <= 0;
  } catch {
    return false;
  }
}

export function isDirectionalEpubLocation(location: EpubLocation): location is 'next' | 'prev' {
  return location === 'next' || location === 'prev';
}

export function shouldNavigateToDifferentCfi(
  location: EpubLocation,
  currentStartCfi: string | undefined,
): location is string {
  return typeof location === 'string'
    && !isDirectionalEpubLocation(location)
    && !!currentStartCfi
    && location !== currentStartCfi;
}
