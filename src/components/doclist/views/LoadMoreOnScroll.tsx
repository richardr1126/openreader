'use client';

import { useEffect, useEffectEvent, useRef } from 'react';
import { Button, LoadingSpinner } from '@openreader/ui';

/** The documents after the ones shown. Null when every document is shown. */
export type LibraryPaging = {
  /** A page is loading, or the pages shown are being refreshed. */
  busy: boolean;
  failed: boolean;
  load: () => void;
} | null;

/**
 * The end of a library view that has more documents. It must be the last child
 * of the view's scroller: it loads the next page when that scroller comes
 * within a screen or so of its end. After a failure it waits for Retry.
 */
export function LoadMoreOnScroll({ paging, className }: { paging: LibraryPaging; className: string }) {
  const end = useRef<HTMLDivElement>(null);
  const load = useEffectEvent(() => paging?.load());
  const ready = paging !== null && !paging.busy && !paging.failed;

  // A new observer reports at once, so a page too short to fill the view is followed by the next.
  useEffect(() => {
    const element = end.current;
    if (!ready || !element) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) load();
    }, { root: element.parentElement, rootMargin: '800px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ready]);

  if (!paging) return null;
  return (
    <div
      ref={end}
      role="status"
      // A click here is not one on the view's background, which clears the selection.
      onClick={(event) => event.stopPropagation()}
      className={`flex shrink-0 items-center justify-center gap-2 text-xs text-soft ${className}`}
    >
      {paging.failed ? (
        <>
          <span>Couldn’t load more documents.</span>
          <Button size="sm" variant="secondary" onClick={paging.load}>Retry</Button>
        </>
      ) : (
        <>
          <LoadingSpinner className="h-4 w-4 text-accent" />
          <span className="sr-only">Loading more documents</span>
        </>
      )}
    </div>
  );
}
