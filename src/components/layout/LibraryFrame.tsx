'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { cn, DrawerFrame } from '@openreader/ui';
import { TopBar } from './TopBar';

const NARROW_QUERY = '(max-width: 767px)';

export function useIsNarrow(): boolean {
  const [isNarrow, setIsNarrow] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia(NARROW_QUERY);
    const update = () => setIsNarrow(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return isNarrow;
}

export function LibraryFrame({
  toolbar,
  banner,
  sidebar,
  children,
  sidebarOpen,
  onRequestSidebarClose,
  className,
}: {
  toolbar: ReactNode;
  /** Strip above the content, beside the sidebar. */
  banner?: ReactNode;
  sidebar: ReactNode;
  children: ReactNode;
  sidebarOpen: boolean;
  onRequestSidebarClose?: () => void;
  className?: string;
}) {
  const isNarrow = useIsNarrow();

  return (
    <div className={cn('relative flex h-full w-full flex-col overflow-hidden bg-surface-sunken', className)}>
      <TopBar>{toolbar}</TopBar>
      <div className="flex flex-1 min-h-0">
        {/* On wide screens the sidebar floats inset from the window, or docks to
            its edge; on narrow ones it opens as a drawer instead. */}
        {!isNarrow && sidebarOpen && <div className="h-full p-2 pr-0 pt-[calc(var(--header-inset,0px)+0.5rem)] docked:p-0 docked:pt-(--header-inset)">{sidebar}</div>}
        {/* The views scroll under the top bar and start below it, unless a
            banner already does. */}
        <div id="main-content" tabIndex={-1} className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden [--library-top:var(--header-inset,0px)] has-data-library-banner:[--library-top:0px]">
          {banner}
          {children}
        </div>
      </div>
      {isNarrow && (
        <LibrarySidebarDrawer open={sidebarOpen} onClose={onRequestSidebarClose}>
          {sidebar}
        </LibrarySidebarDrawer>
      )}
    </div>
  );
}

function LibrarySidebarDrawer({
  open,
  onClose,
  children,
}: {
  open: boolean;
  onClose?: () => void;
  children: ReactNode;
}) {
  return (
    <div className="md:hidden">
      <DrawerFrame open={open} onClose={onClose ?? (() => undefined)} side="left" label="Library" className="w-[80vw] max-w-[280px]">
        {children}
      </DrawerFrame>
    </div>
  );
}
