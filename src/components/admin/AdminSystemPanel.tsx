'use client';

import { useEffect, type ReactNode } from 'react';
import toast from 'react-hot-toast';
import {
  CpuChipIcon, DatabaseIcon, GlobeIcon, HeadphonesIcon, LockIcon, ServerStackIcon, WrenchIcon,
} from '@/components/icons/Icons';
import { Badge, Button, InfoTip, RowIcon, Section, type BadgeTone } from '@/components/ui';
import { useDesktopBridge } from '@/hooks/useDesktopBridge';
import type { SystemCheckItem, SystemCheckStatus } from '@/lib/shared/system-check';
import { useSystemCheck } from './useSystemCheck';

const STATUS_BADGE: Record<SystemCheckStatus, { tone: BadgeTone; label: string }> = {
  ok: { tone: 'accent', label: 'OK' },
  warn: { tone: 'foreground', label: 'Check' },
  error: { tone: 'danger', label: 'Fix' },
};

const CHECK_ICONS: Record<string, ReactNode> = {
  worker: <CpuChipIcon />,
  storage: <DatabaseIcon />,
  's3-endpoint': <DatabaseIcon />,
  'playback-secret': <LockIcon />,
  providers: <ServerStackIcon />,
  'base-url': <GlobeIcon />,
  'worker-public-url': <HeadphonesIcon />,
};

/** One check result. A passing check keeps its detail in a tip; others show it with the fix. */
export function SystemCheckRow({ item }: { item: SystemCheckItem }) {
  const badge = STATUS_BADGE[item.status];
  return (
    <li className="px-3 py-2.5" data-status={item.status}>
      <div className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 items-center gap-3">
          <RowIcon>{CHECK_ICONS[item.id] ?? <WrenchIcon />}</RowIcon>
          <span className="text-sm font-medium text-foreground">{item.label}</span>
          {item.status === 'ok' ? <InfoTip label={item.label}>{item.detail}</InfoTip> : null}
        </span>
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </div>
      {item.status === 'ok' ? null : (
        <div className="ml-10 mt-1.5 space-y-1 text-xs">
          <p className="text-soft">{item.detail}</p>
          {item.fix ? <p className="text-faint">{item.fix}</p> : null}
        </div>
      )}
    </li>
  );
}

export function AdminSystemPanel() {
  const { data, error, isFetching, refetch } = useSystemCheck({ enabled: true });

  useEffect(() => {
    if (!error) return;
    console.error('[AdminSystemPanel] load failed:', error);
    toast.error('Failed to run system check');
  }, [error]);

  const openLogsFolder = useDesktopBridge()?.openLogsFolder;
  const problems = data?.filter((item) => item.status !== 'ok').length ?? 0;

  return (
    <Section
      variant="group"
      title="System check"
      footer={data && problems > 0 ? `${problems} item${problems === 1 ? ' needs' : 's need'} attention.` : undefined}
      action={(
        <div className="flex items-center gap-2">
          {openLogsFolder ? (
            <Button variant="outline" size="sm" onClick={() => void openLogsFolder()}>
              Open logs folder
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={() => void refetch()} disabled={isFetching}>
            {isFetching ? 'Checking…' : 'Run again'}
          </Button>
        </div>
      )}
    >
      {data ? (
        <ul className="divide-y divide-line-soft p-0!" aria-label="System check results">
          {data.map((item) => <SystemCheckRow key={item.id} item={item} />)}
        </ul>
      ) : (
        <p className="text-sm text-soft" aria-busy={isFetching}>{error ? 'The check could not run.' : 'Running checks…'}</p>
      )}
    </Section>
  );
}
