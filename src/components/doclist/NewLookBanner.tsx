'use client';

import Link from 'next/link';
import { PaletteIcon, SparkleIcon, XIcon } from '@openreader/ui/icons';
import { IconButton } from '@openreader/ui';
import { useTheme } from '@/contexts/ThemeContext';

/**
 * Announces the redesigned interface, with a way back: "Switch back" docks the
 * sidebar and both bars, turns glass off and puts names under covers, the
 * look before the redesign, and closes the banner.
 */
export function NewLookBanner({ onDismiss }: { onDismiss: () => void }) {
  const { setSidebarStyle, setHeaderStyle, setPlayerStyle, setGlass, setTileNames } = useTheme();
  const switchBack = () => {
    setSidebarStyle('docked');
    setHeaderStyle('docked');
    setPlayerStyle('docked');
    setGlass(0);
    setTileNames('under');
    onDismiss();
  };
  return (
    <aside aria-label="New look" data-library-banner
      className="m-2 mb-0 mt-[calc(var(--header-inset,0px)+0.5rem)] flex shrink-0 items-center gap-2.5 rounded-md border border-line-soft bg-surface px-3 py-1.5 sm:gap-3">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-accent-wash text-accent" aria-hidden="true">
        <SparkleIcon className="size-4" />
      </span>
      <p className="min-w-0 flex-1 truncate text-[13px] leading-tight text-foreground">
        <strong className="sm:hidden">A new look</strong>
        <strong className="hidden sm:inline">OpenReader has a new look</strong>
        <span className="hidden text-soft md:inline">{' · '}Prefer the old one?</span>
      </p>
      <Link href="/app/settings?section=customize"
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-semibold text-soft hover:bg-accent-wash hover:text-accent focus-visible:ring-2 focus-visible:ring-accent">
        <PaletteIcon className="size-3.5" aria-hidden="true" />
        <span className="hidden sm:inline">Customize</span>
        <span className="sr-only sm:hidden">Customize</span>
      </Link>
      <button type="button" onClick={switchBack}
        className="inline-flex h-7 shrink-0 items-center rounded-md border border-accent-line px-2.5 text-xs font-semibold text-accent hover:bg-accent hover:text-background focus-visible:ring-2 focus-visible:ring-accent">
        Switch back
      </button>
      <IconButton onClick={onDismiss} size="sm" aria-label="Dismiss new look banner">
        <XIcon className="size-4" />
      </IconButton>
    </aside>
  );
}
