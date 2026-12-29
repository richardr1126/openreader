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

/** Absent book fields inherit. False and 0 are explicit, not missing. */
export type PlaybackEqOverride = Partial<PlaybackEqSettings>;
export const EMPTY_PLAYBACK_EQ_OVERRIDE: PlaybackEqOverride = {};

export function normalizePlaybackEqOverride(value: unknown): PlaybackEqOverride {
  const settings = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const out: { -readonly [K in keyof PlaybackEqSettings]?: PlaybackEqSettings[K] } = {};
  for (const key of ['enabled', 'deess'] as const) {
    if (typeof settings[key] === 'boolean') out[key] = settings[key];
  }
  for (const key of ['lowDb', 'midDb', 'highDb'] as const) {
    const v = settings[key];
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[key] = Math.max(-PLAYBACK_EQ_GAIN_LIMIT_DB, Math.min(PLAYBACK_EQ_GAIN_LIMIT_DB, v));
    }
  }
  return out;
}

export function normalizePlaybackEq(value: unknown): PlaybackEqSettings {
  return { ...DEFAULT_PLAYBACK_EQ, ...normalizePlaybackEqOverride(value) };
}

export function resolvePlaybackEq(defaults: PlaybackEqSettings, overrides: PlaybackEqOverride): PlaybackEqSettings {
  return { ...defaults, ...normalizePlaybackEqOverride(overrides) };
}
