import type { DocumentListState } from '@/types/documents';
import { DEFAULT_PDF_SKIP_BLOCK_KINDS } from '@/types/document-settings';
import type { ParsedPdfBlockKind } from '@/types/parsed-pdf';
import { AUTOMATIC_VOICE_CUSTOMIZATION, type VoiceCustomization } from '@openreader/tts/voice-customization';
import { DEFAULT_SPEECH_TEXT, type SpeechTextOptions } from '@openreader/tts/speech-text';
import type { TtsProviderType } from '@openreader/tts/provider-catalog';
import type { TtsStoredAudioFormat } from '@openreader/tts/types';
import type { FavoriteVoice } from '@/lib/shared/voice-favorites';
import type { ReaderSharingDefault } from '@/lib/shared/reader-sharing';
import { DEFAULT_TYPOGRAPHY, DEFAULT_HIGHLIGHT_APPEARANCE, type ReaderTypography, type HighlightAppearance } from '@/lib/shared/reader-appearance';

import { DEFAULT_PLAYBACK_EQ, type PlaybackEqSettings } from '@/lib/shared/playback-eq-settings';

export type ViewType = 'single' | 'dual' | 'scroll';

export type SavedVoices = Record<string, string>;

export const TTS_SEGMENT_MAX_BLOCK_LENGTH_MIN = 150;
export const TTS_SEGMENT_MAX_BLOCK_LENGTH_MAX = 1200;
export const TTS_SEGMENT_MAX_BLOCK_LENGTH_STEP = 25;

export function clampTtsSegmentMaxBlockLength(value: number | undefined | null): number {
  const candidate = Math.floor(Number(value) || TTS_SEGMENT_MAX_BLOCK_LENGTH_MIN);
  return Math.max(TTS_SEGMENT_MAX_BLOCK_LENGTH_MIN, Math.min(TTS_SEGMENT_MAX_BLOCK_LENGTH_MAX, candidate));
}

export interface AppConfigValues {
  viewType: ViewType;
  voiceSpeed: number;
  audioPlayerSpeed: number;
  playbackEq: PlaybackEqSettings;
  voice: string;
  epubTheme: boolean;
  /** Space, arrow and speed keys control playback in readers. */
  playbackShortcuts: boolean;
  /** Markdown shows images hosted online, which tells their host it was opened. */
  loadRemoteImages: boolean;
  /** Whether connected apps see books the user has not set one by one. */
  readerSharing: ReaderSharingDefault;
  /** PDF/EPUB show their laid-out pages; off reads the plan as flowing text. */
  pdfShowsLayout: boolean;
  epubShowsLayout: boolean;
  pdfSkipBlockKinds: ParsedPdfBlockKind[];
  headerMargin: number;
  footerMargin: number;
  leftMargin: number;
  rightMargin: number;
  providerRef: string;
  providerType: TtsProviderType;
  ttsModel: string;
  ttsInstructions: string;
  ttsModelOptions: string;
  savedVoices: SavedVoices;
  favoriteVoices: FavoriteVoice[];
  readerTypography: ReaderTypography;
  highlightAppearance: HighlightAppearance;
  speechText: SpeechTextOptions;
  voiceCustomization: VoiceCustomization;
  audioStorageFormat: TtsStoredAudioFormat;
  ttsSegmentMaxBlockLength: number;
  pdfHighlightEnabled: boolean;
  pdfWordHighlightEnabled: boolean;
  epubHighlightEnabled: boolean;
  epubWordHighlightEnabled: boolean;
  htmlHighlightEnabled: boolean;
  htmlWordHighlightEnabled: boolean;
  documentListState: DocumentListState;
}

/**
 * Build the static app-config defaults. These no longer read any SSR/admin
 * runtime config: the user's TTS provider defaults to empty ("inherit the
 * admin default"), which is resolved to a concrete provider where it is used
 * (ConfigContext on the client, credential resolution on the server).
 */
export function getAppConfigDefaults(): AppConfigValues {
  // The user's TTS provider is intentionally left empty by default. An empty
  // providerRef means "inherit the instance/admin default" and is resolved to a
  // concrete provider at read time (see ConfigContext) and at generation time
  // (server-side credential resolution). We no longer bake a placeholder
  // provider id (the old 'custom-openai') into every user's config, since that
  // value isn't actually selectable in shared-provider mode.
  return {
    viewType: 'single',
    voiceSpeed: 1,
    audioPlayerSpeed: 1,
    playbackEq: DEFAULT_PLAYBACK_EQ,
    voice: '',
    epubTheme: false,
    playbackShortcuts: true,
    loadRemoteImages: false,
    readerSharing: 'ask',
    pdfShowsLayout: true,
    epubShowsLayout: true,
    pdfSkipBlockKinds: [...DEFAULT_PDF_SKIP_BLOCK_KINDS],
    headerMargin: 0,
    footerMargin: 0,
    leftMargin: 0,
    rightMargin: 0,
    providerRef: '',
    providerType: 'unknown',
    ttsModel: '',
    ttsInstructions: '',
    ttsModelOptions: '',
    savedVoices: {},
    favoriteVoices: [],
    readerTypography: DEFAULT_TYPOGRAPHY,
    highlightAppearance: DEFAULT_HIGHLIGHT_APPEARANCE,
    speechText: DEFAULT_SPEECH_TEXT,
    voiceCustomization: AUTOMATIC_VOICE_CUSTOMIZATION,
    audioStorageFormat: 'mp3',
    ttsSegmentMaxBlockLength: 450,
    pdfHighlightEnabled: true,
    pdfWordHighlightEnabled: true,
    epubHighlightEnabled: true,
    epubWordHighlightEnabled: true,
    htmlHighlightEnabled: true,
    htmlWordHighlightEnabled: true,
    documentListState: {
      sortBy: 'name',
      sortDirection: 'asc',
      iosBannerDismissed: false,
      viewMode: 'grid',
    },
  };
}

/**
 * Static defaults snapshot, resolved once at first access. The values are
 * constant (no SSR/admin overrides are read here anymore), so the lazy Proxy
 * just avoids building the object until something first reads it.
 */
let cachedDefaults: AppConfigValues | null = null;
export const APP_CONFIG_DEFAULTS: AppConfigValues = (() => {
  // Getter-backed object that builds the defaults lazily on first access.
  const handler: ProxyHandler<AppConfigValues> = {
    get(_target, prop) {
      if (!cachedDefaults) cachedDefaults = getAppConfigDefaults();
      return (cachedDefaults as unknown as Record<string | symbol, unknown>)[prop as string];
    },
    has(_target, prop) {
      if (!cachedDefaults) cachedDefaults = getAppConfigDefaults();
      return prop in (cachedDefaults as object);
    },
    ownKeys() {
      if (!cachedDefaults) cachedDefaults = getAppConfigDefaults();
      return Reflect.ownKeys(cachedDefaults as object);
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (!cachedDefaults) cachedDefaults = getAppConfigDefaults();
      const value = (cachedDefaults as unknown as Record<string | symbol, unknown>)[prop as string];
      if (value === undefined && !(prop in (cachedDefaults as object))) return undefined;
      return {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      };
    },
  };
  return new Proxy({} as AppConfigValues, handler);
})();

export interface AppConfigRow extends AppConfigValues {
  id: string;
}
