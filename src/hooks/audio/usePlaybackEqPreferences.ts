'use client';

import { useEffect, useRef, useState } from 'react';
import { normalizePlaybackEq, type PlaybackEqSettings } from '@/lib/shared/playback-eq-settings';

const SAVE_DELAY_MS = 180;
type Draft = { accountId: string; value: PlaybackEqSettings };

/** Preview immediately across all controls and coalesce rapid slider changes. */
export function usePlaybackEqPreferences(
  accountId: string,
  saved: PlaybackEqSettings,
  persist: (value: PlaybackEqSettings) => Promise<void>,
) {
  const [owner, setOwner] = useState(accountId);
  const [draft, setDraft] = useState<Draft>();
  const [failedAccount, setFailedAccount] = useState<string>();
  const latest = useRef<Draft>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Also discard unsaved preview state if the same account is opened again.
  // The effect cleanup only cancels work; React resets the rendered draft here.
  if (owner !== accountId) {
    setOwner(accountId);
    setDraft(undefined);
    setFailedAccount(undefined);
  }

  useEffect(() => () => {
    clearTimeout(timer.current);
    latest.current = undefined;
  }, [accountId]);

  const update = (patch: Partial<PlaybackEqSettings>) => {
    const pending = latest.current;
    const value = normalizePlaybackEq({ ...(pending?.accountId === accountId ? pending.value : saved), ...patch });
    const next = { accountId, value };
    latest.current = next;
    setDraft(next);
    setFailedAccount(undefined);
    clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      try {
        await persist(value);
      } catch {
        if (latest.current === next) setFailedAccount(accountId);
      } finally {
        if (latest.current === next) {
          latest.current = undefined;
          setDraft(undefined);
        }
      }
    }, SAVE_DELAY_MS);
  };

  return {
    playbackEq: draft?.accountId === accountId ? draft.value : saved,
    updatePlaybackEq: update,
    playbackEqSaveFailed: failedAccount === accountId,
  };
}
