'use client';

import Link from 'next/link';
import { BrowserIcon, ExternalLinkIcon, XIcon } from '@/components/icons/Icons';
import { IconButton } from '@/components/ui';

export function BrowserExtensionBetaBanner({ onDismiss }: { onDismiss: () => void }) {
  return (
    <aside aria-label="OpenReader Browser Extension beta"
      className="flex shrink-0 items-center gap-2.5 border-b border-line-soft bg-accent-wash px-3 py-1.5 sm:gap-3">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-accent-line bg-surface text-accent" aria-hidden="true">
        <BrowserIcon className="size-4" />
      </span>
      <p className="min-w-0 flex-1 truncate text-[13px] leading-tight text-foreground">
        <strong>Browser Extension Beta</strong>
        <span className="hidden text-soft md:inline">{' · '}Save what you’re reading straight to OpenReader.</span>
      </p>
      <Link href="/extension" className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-accent-line bg-surface px-2.5 text-xs font-semibold text-accent hover:bg-accent hover:text-background focus-visible:ring-2 focus-visible:ring-accent">
        Get the extension <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
      </Link>
      <IconButton onClick={onDismiss} size="sm" aria-label="Dismiss browser extension banner">
        <XIcon className="size-4" />
      </IconButton>
    </aside>
  );
}
