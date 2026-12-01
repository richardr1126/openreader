'use client';

import Link from 'next/link';
import { useId } from 'react';
import { EyeIcon } from '@/components/icons/Icons';
import { PopoverRoot, PopoverSurface, PopoverTrigger, Switch, Tooltip, toolbarButtonStyles } from '@/components/ui';
import type { ReaderSharingApp } from '@/contexts/ReaderAppsContext';

/** Which connected apps can see this reader, and a switch that keeps this document from them. */
export function ReaderSharingControl({ apps, sharing, onSharingChange }: {
  apps: ReaderSharingApp[];
  sharing: boolean;
  onSharingChange: (sharing: boolean) => void;
}) {
  const labelId = useId();
  const label = sharing ? 'Shared with connected apps' : 'Not shared with connected apps';
  return (
    <PopoverRoot className="relative">
      {({ open }) => (
        <>
          <Tooltip label={label}>
            <PopoverTrigger aria-label={label} className={toolbarButtonStyles({ active: open || sharing ? 'true' : 'false' })}>
              <EyeIcon aria-hidden="true" className="h-4 w-4" />
            </PopoverTrigger>
          </Tooltip>
          <PopoverSurface anchor={{ to: 'bottom end', gap: 6 }} className="w-64 space-y-3 text-sm">
            <div className="flex items-center justify-between gap-3">
              <span id={labelId} className="font-medium text-foreground">Share this document</span>
              <Switch checked={sharing} onChange={onSharingChange} ariaLabelledBy={labelId} size="sm" />
            </div>
            <ul className="space-y-1 text-muted">
              {apps.map(app => (
                <li key={app.id} className="truncate">
                  {app.name}
                  {app.scopes.includes('reader:control') ? ' · can move and play' : ' · can see'}
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted">
              Change which apps have access in <Link href="/app/settings?section=connected-apps" className="text-accent underline-offset-2 hover:underline">Connected apps</Link>.
            </p>
          </PopoverSurface>
        </>
      )}
    </PopoverRoot>
  );
}
