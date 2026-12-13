'use client';

import { useRef, type ReactNode } from 'react';
import { usePublishedHeight } from '@/hooks/usePublishedHeight';

/**
 * The top bar of the library, Settings and the reader. It lies over the
 * screen, positioned against the screen's frame, and the screen's content
 * scrolls under it: its height is published as `--header-inset` for that
 * content to start below. Floating or docked sets its shape (phones are always
 * flush). It is solid, like the sidebar, except in a reader while text or a
 * page is under it (`useRunsUnderBars`): then the Glass setting decides
 * whether the page shows through. It also
 * holds the desktop app's title bar.
 */
export function TopBar({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  usePublishedHeight(ref, '--header-inset');
  return (
    <div ref={ref} className="pointer-events-none absolute inset-x-0 top-0 z-40 sm:px-(--top-bar-gap) sm:pt-(--top-bar-gap) sm:docked-header:p-0" data-app-header>
      <div data-bar="top" className="titlebar pointer-events-auto border-b border-line-soft glass-bar glass-dense sm:glass-pane sm:rounded-(--top-bar-radius) sm:border-b-0 sm:docked-header:glass-bar sm:docked-header:rounded-none sm:docked-header:border-b">
        {children}
      </div>
    </div>
  );
}
