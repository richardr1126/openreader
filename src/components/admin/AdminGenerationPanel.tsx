'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { WorkerSettingsSnapshot } from '@openreader/runtime-config/compute-limit-broker';
import {
  AudioWaveIcon, ClockIcon, CubeIcon, DatabaseIcon, HourglassIcon, MicrophoneIcon, RefreshIcon,
} from '@openreader/ui/icons';
import { InlineButton, Section, Select, SelectOptionDetail, SettingRow } from '@openreader/ui';
import { useAuthSession } from '@/hooks/useAuthSession';
import { queryKeys } from '@/lib/client/query-keys';
import { AdminSettingsSkeleton, useAdminSettingsDraft } from './admin-settings-draft';

type PlaybackBackgroundExtent = 'section' | 'document';

const BACKGROUND_EXTENT_OPTIONS: Array<{ value: PlaybackBackgroundExtent; label: string; description: string }> = [
  {
    value: 'section',
    label: 'Current section',
    description: 'Continue through the current PDF page or EPUB chapter after the client stops heartbeating.',
  },
  {
    value: 'document',
    label: 'Full document',
    description: 'Continue generating from the current position through the rest of the document.',
  },
];

/** Below the provider list: what readers may choose, and how the worker calls providers. */
export function AdminGenerationPanel() {
  const { loaded, draft, update, source, toggle, number, saveBar } = useAdminSettingsDraft('Generation settings saved');
  const { data: session } = useAuthSession();
  const [advanced, setAdvanced] = useState(false);
  const readback = useQuery({
    queryKey: queryKeys.admin(session?.user?.id ?? 'no-session', 'worker-settings'),
    enabled: advanced && Boolean(session?.user?.id),
    retry: false,
    queryFn: async ({ signal }): Promise<WorkerSettingsSnapshot> => {
      const response = await fetch('/api/admin/worker-settings', { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const report: WorkerSettingsSnapshot | null = await response.json();
      // A refetch error retains the last applied set of overrides for comparison.
      if (!report) throw new Error('Worker settings unavailable');
      return report;
    },
  });
  const worker = { snapshot: readback.data, current: readback.isSuccess };

  if (!loaded) return <AdminSettingsSkeleton titles={['Reader choices', 'Generation']} label="Loading generation settings" />;

  const extent = BACKGROUND_EXTENT_OPTIONS.find((option) => option.value === draft.ttsPlaybackBackgroundExtent)
    ?? BACKGROUND_EXTENT_OPTIONS[0];

  return (
    <div className="space-y-5">
      <Section title="Reader choices" variant="group" footer="New users start with the default provider, set from its menu above.">
        {toggle({
          key: 'enableTtsProvidersTab',
          label: 'Show Model & Voice settings',
          icon: <MicrophoneIcon />,
          info: 'Let users choose their own provider, model and voice.',
        })}
        {toggle({
          key: 'showAllProviderModels',
          label: 'Show all provider models',
          icon: <CubeIcon />,
          info: 'Let users choose any model a provider offers. When off, each provider uses its default model.',
        })}
        {toggle({
          key: 'showNarrationStoragePicker',
          label: 'Show narration storage picker',
          icon: <DatabaseIcon />,
          info: 'Let users choose how new narration is stored. Turning this off hides the picker without changing saved choices or existing audio.',
        })}
      </Section>

      <Section title="Generation" variant="group">
        <SettingRow
          label="Background generation"
          icon={<AudioWaveIcon />}
          info="How far the worker keeps generating after the reader stops sending its position."
          meta={source('ttsPlaybackBackgroundExtent')}
          controlClassName="w-52"
        >
          <Select
            aria-label="Background generation"
            value={extent}
            onChange={(option) => update('ttsPlaybackBackgroundExtent', option.value)}
            options={BACKGROUND_EXTENT_OPTIONS}
            getOptionKey={(option) => option.value}
            renderValue={(option) => option.label}
            renderOption={(option, { selected }) => (
              <span className="block">
                <span className={`block truncate ${selected ? 'font-medium' : 'font-normal'}`}>{option.label}</span>
                <SelectOptionDetail>{option.description}</SelectOptionDetail>
              </span>
            )}
            chevronClassName="h-4 w-4 text-muted"
          />
        </SettingRow>
      </Section>

      <details onToggle={event => setAdvanced(event.currentTarget.open)} className="group rounded-lg border border-line-soft bg-surface-solid">
        <summary className="cursor-pointer select-none rounded-lg px-3 py-2 text-sm font-medium text-muted hover:text-foreground focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent">
          Advanced
        </summary>
        <div className="space-y-4 border-t border-line-soft px-3 py-3">
          <div className="flex items-center justify-between gap-3 text-xs text-muted">
            <span role="status">{readback.isFetching ? 'Checking worker…' : worker.current ? 'Current values from the connected worker.' : 'Live worker values unavailable.'}</span>
            <InlineButton disabled={readback.isFetching} onClick={() => { void readback.refetch(); }}>
              Refresh values
            </InlineButton>
          </div>
          <Section title="Synthesis" variant="group">
            {number({ key: 'ttsUpstreamMaxRetries', worker, label: 'Retry attempts', icon: <RefreshIcon />, info: 'Times a failed provider request is retried before the segment fails.' })}
            {number({ key: 'ttsUpstreamTimeoutMs', worker, label: 'Upstream timeout', icon: <ClockIcon />, unit: 's', divisor: 1000, info: 'Synthesis timeout for live playback. Exports and previews can have different limits.' })}
          </Section>
          <Section title="Audio cache" variant="group">
            {number({ key: 'ttsCacheMaxSizeBytes', worker, label: 'Audio cache size', icon: <DatabaseIcon />, info: 'In-memory cache of recently generated audio on the worker.', unit: 'MiB', divisor: 1024 ** 2 })}
            {number({ key: 'ttsCacheTtlMs', worker, label: 'Audio cache TTL', icon: <HourglassIcon />, unit: 's', divisor: 1000 })}
          </Section>
          <Section title="Worker jobs" variant="group" footer="Saved changes apply after a successful policy refresh.">
            {number({ key: 'computeWhisperTimeoutMs', worker, label: 'Whisper alignment timeout', icon: <ClockIcon />, unit: 's', divisor: 1000 })}
            {number({ key: 'computePdfTimeoutMs', worker, label: 'PDF idle timeout', icon: <ClockIcon />, unit: 's', divisor: 1000, info: 'Time a PDF layout can go without progress before timing out.' })}
            {number({ key: 'computePdfJobAttempts', worker, label: 'PDF layout attempts', icon: <RefreshIcon />, info: 'Total delivery attempts for a PDF layout job, including its first attempt.' })}
            {number({ key: 'computeOpStaleMs', worker, label: 'Stale operation age', icon: <HourglassIcon />, unit: 's', divisor: 1000 })}
          </Section>
        </div>
      </details>

      {saveBar}
    </div>
  );
}
