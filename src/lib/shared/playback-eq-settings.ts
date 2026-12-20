/** Preferences are for listening only. Zero dB is transparent, not a preset. */
export type PlaybackEqSettings = Readonly<{
  enabled: boolean;
  deess: boolean;
  lowDb: number;
  midDb: number;
  highDb: number;
}>;

export const DEFAULT_PLAYBACK_EQ: PlaybackEqSettings = {
  enabled: false, deess: false, lowDb: 0, midDb: 0, highDb: 0,
};

export const PLAYBACK_EQ_GAIN_LIMIT_DB = 9;

export function normalizePlaybackEq(value: unknown): PlaybackEqSettings {
  const settings = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const band = (key: string) => {
    const v = settings[key];
    return typeof v === 'number' && Number.isFinite(v)
      ? Math.max(-PLAYBACK_EQ_GAIN_LIMIT_DB, Math.min(PLAYBACK_EQ_GAIN_LIMIT_DB, v)) : 0;
  };
  return {
    enabled: settings.enabled === true,
    deess: settings.deess === true,
    lowDb: band('lowDb'),
    midDb: band('midDb'),
    highDb: band('highDb'),
  };
}
