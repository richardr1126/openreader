'use client';

import { Button, ModalFrame, ModalTitle } from '@/components/ui';
import type { SystemCheckItem } from '@/lib/shared/system-check';
import { SystemCheckRow } from './AdminSystemPanel';

/**
 * Admin onboarding step: the system check found something to fix. Shown once per
 * app version; the same check runs any time from Maintenance.
 */
export function SetupCheckModal({
  isOpen,
  problems,
  onClose,
  onOpenMaintenance,
}: {
  isOpen: boolean;
  problems: SystemCheckItem[];
  onClose: () => void;
  onOpenMaintenance: () => void;
}) {
  return (
    <ModalFrame open={isOpen} onClose={onClose} panelTestId="setup-check-modal">
      <ModalTitle>Your setup needs attention</ModalTitle>
      <ul className="mt-4 divide-y divide-line-soft rounded-lg border border-line" aria-label="Setup problems">
        {problems.map((item) => <SystemCheckRow key={item.id} item={item} />)}
      </ul>
      <p className="mt-3 text-xs text-faint">You can run this check again any time from Maintenance in Settings.</p>
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={onClose}>Later</Button>
        <Button variant="primary" onClick={onOpenMaintenance}>Open Maintenance</Button>
      </div>
    </ModalFrame>
  );
}
