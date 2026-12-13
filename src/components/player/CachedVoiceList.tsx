'use client';

import { resolveProviderDefaults } from '@openreader/tts/provider-policy';
import { cn, focusRing } from '@openreader/ui';
import { CheckIcon } from '@openreader/ui/icons';
import { useSharedProviders } from '@/hooks/useSharedProviders';
import { formatModelSpeed } from '@/lib/client/tts/voice-draft';
import type { BookVoiceChange } from '@/hooks/audio/useTtsPlaybackSettings';
import type { CachedVoiceResource } from '@/types/voice-api';

function formatLength(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return '<1 min';
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** The book voice change that reuses a cached voice, switching provider and model when it needs to. */
export function cachedVoiceChange(
  entry: CachedVoiceResource,
  sharedProviders: Parameters<typeof resolveProviderDefaults>[0]['sharedProviders'],
): Required<Pick<BookVoiceChange, 'voice' | 'nativeSpeed'>> & BookVoiceChange {
  const { providerType } = resolveProviderDefaults({ providerRef: entry.provider, sharedProviders });
  return {
    voice: entry.voice,
    nativeSpeed: entry.modelSpeed,
    target: { providerRef: entry.provider, providerType, ttsModel: entry.model },
  };
}

/**
 * Voices this book already has audio for, as one row of pills: picking one
 * reuses that audio instead of generating it again. A pill on another provider
 * or model is marked, and one line under the row says that using it switches
 * the provider for every book.
 */
export function CachedVoiceList({
  voices,
  current,
  onPick,
  disabled = false,
}: {
  voices: CachedVoiceResource[];
  current: { providerRef: string; ttsModel: string; voice: string; nativeSpeed: number };
  onPick: (entry: CachedVoiceResource) => void;
  disabled?: boolean;
}) {
  const { providers } = useSharedProviders();
  if (voices.length === 0) return null;
  const providerName = (ref: string) => providers.find((entry) => entry.slug === ref)?.displayName || ref;
  const isElsewhere = (entry: CachedVoiceResource) => entry.provider !== current.providerRef || entry.model !== current.ttsModel;
  const anyElsewhere = voices.some(isElsewhere);
  return (
    <div className="space-y-1.5 px-1">
      <ul aria-label="Cached voices" className="flex flex-wrap items-center gap-1.5">
        <li aria-hidden="true" className="mr-0.5 text-[11px] font-semibold uppercase tracking-wide text-faint">Cached</li>
        {voices.map((entry) => {
          const elsewhere = isElsewhere(entry);
          const selected = !elsewhere && entry.voice === current.voice && entry.modelSpeed === current.nativeSpeed;
          const detail = [
            ...(entry.modelSpeed !== 1 ? [formatModelSpeed(entry.modelSpeed)] : []),
            formatLength(entry.durationMs),
          ].join(' · ');
          const where = elsewhere ? `${providerName(entry.provider)} · ${entry.model}` : null;
          return (
            <li key={`${entry.provider}/${entry.model}/${entry.voice}/${entry.modelSpeed}`}>
              <button
                type="button"
                aria-pressed={selected}
                disabled={disabled}
                onClick={() => onPick(entry)}
                title={where ?? undefined}
                aria-label={`${entry.name}, ${[where, detail].filter(Boolean).join(', ')}`}
                className={cn(
                  'inline-flex h-7 max-w-full items-center gap-1.5 rounded-pill border px-2.5 text-xs glass-fill',
                  'transition-[color,background-color,border-color,scale] duration-fast ease-spring enabled:active:scale-98 disabled:opacity-60',
                  focusRing,
                  selected ? 'border-accent-line bg-accent-wash text-accent' : 'border-transparent text-foreground hover:border-accent-line',
                )}
              >
                {selected && <CheckIcon className="size-3 shrink-0" aria-hidden="true" />}
                <span className="truncate font-medium">{entry.name}</span>
                {where && <span className="truncate text-soft">{where}</span>}
                <span className="shrink-0 tabular-nums text-faint">{detail}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {anyElsewhere && <p className="text-[11px] text-faint">A voice on another provider switches your provider for all books.</p>}
    </div>
  );
}
