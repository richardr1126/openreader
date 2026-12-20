'use client';

import Link from 'next/link';
import { createContext, useContext, type ReactNode } from 'react';
import { EyeIcon } from '@openreader/ui/icons';
import { Section, ToggleRow } from '@openreader/ui';
import type { ReaderSharingApp } from '@/contexts/ReaderAppsContext';

interface ReaderSharing {
  apps: ReaderSharingApp[];
  sharing: boolean;
  onSharingChange: (sharing: boolean) => void;
}

/** Present only while connected apps can ask about this reader. */
const ReaderSharingContext = createContext<ReaderSharing | null>(null);

export function ReaderSharingProvider({ value, children }: { value: ReaderSharing | null; children: ReactNode }) {
  return <ReaderSharingContext.Provider value={value}>{children}</ReaderSharingContext.Provider>;
}

/** Reader settings' Connected apps section: which apps can see this reader, and a switch that keeps this document from them. */
export function ReaderSharingSection() {
  const value = useContext(ReaderSharingContext);
  if (!value) return null;
  const { apps, sharing, onSharingChange } = value;
  return (
    <Section title="Connected apps" variant="group">
      <ToggleRow label="Share this document" icon={<EyeIcon />} checked={sharing} onChange={onSharingChange} variant="plain" />
      <ul className="space-y-1 text-xs text-soft">
        {apps.map(app => (
          <li key={app.id} className="truncate">
            {app.name}
            {app.scopes.includes('reader:control') ? ' · can move and play' : ' · can see'}
          </li>
        ))}
      </ul>
      <p className="text-xs text-soft">
        Change which apps have access in <Link href="/app/settings?section=connected-apps" className="text-accent underline-offset-2 hover:underline">Connected apps</Link>.
      </p>
    </Section>
  );
}
