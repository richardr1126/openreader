import { SYNCED_PREFERENCE_KEYS, type SyncedPreferencesPatch } from '@/types/user-state';
import { isBuiltInTtsProviderId, isTtsProviderType, type TtsProviderId } from '@openreader/tts/provider-catalog';
import { resolveProviderDefaults } from '@openreader/tts/provider-policy';
import { normalizeFavoriteVoices } from '@/lib/shared/voice-favorites';
import { normalizeTypography, normalizeHighlightAppearance } from '@/lib/shared/reader-appearance';
import { normalizeSpeechText } from '@openreader/tts/speech-text';
import { normalizeVoiceCustomization } from '@openreader/tts/voice-customization';
import { normalizeSkipKinds } from '@/lib/shared/document-settings';
import { isReaderSharingDefault } from '@/lib/shared/reader-sharing';
import { normalizeOpenRouterOptions } from '@openreader/tts/openrouter';
import { normalizePlaybackEq } from '@/lib/shared/playback-eq-settings';
import { isTtsStandaloneAudioFormat } from '@openreader/tts/types';

// Dropped on write. `iosBetaBannerDismissed` belonged to the first iOS banner;
// retiring it shows the current banner again to users who dismissed the old one.
const OBSOLETE_DOCUMENT_LIST_FIELDS = new Set([
  'folders',
  'collapsedFolders',
  'showHint',
  'iosBetaBannerDismissed',
]);

export interface PreferenceNormalizationContext {
  showAllProviderModels: boolean;
  sharedProviders: Array<{
    slug: string;
    providerType: TtsProviderId;
    defaultModel: string | null;
    defaultInstructions: string | null;
    defaultModelOptions?: string | null;
  }>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sanitizeSavedVoices(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof key !== 'string' || key.length === 0) continue;
    if (typeof val !== 'string') continue;
    out[key] = val;
  }
  return out;
}

/**
 * Normalize a stored/incoming preferences blob into a clean synced-preferences
 * patch.
 *
 * Provider handling follows an "inherit the admin default" model: an empty
 * `providerRef` means the user has made no explicit choice and should follow the
 * instance default. We deliberately preserve empty rather than collapsing it to
 * a concrete provider, so inheriting users track whatever the admin configures.
 * Built-in provider ids and the legacy `default-openai` sentinel that isn't a
 * real shared provider are mapped back to inherit.
 */
export function sanitizePreferencesPatch(
  input: unknown,
  context: PreferenceNormalizationContext,
  options: { fillMissingProvider: boolean },
): { patch: SyncedPreferencesPatch; migrated: boolean } {
  if (!isRecord(input)) return { patch: {}, migrated: false };

  const rec = input as Record<string, unknown>;
  const out: SyncedPreferencesPatch = {};
  let migrated = false;
  // The former shared display switch becomes two format-specific defaults.
  // Existing users keep the same display on both formats until they edit one.
  if (typeof rec.readerShowsLayout === 'boolean') {
    if (typeof rec.pdfShowsLayout !== 'boolean') out.pdfShowsLayout = rec.readerShowsLayout;
    if (typeof rec.epubShowsLayout !== 'boolean') out.epubShowsLayout = rec.readerShowsLayout;
    migrated = true;
  }

  const legacyProviderRef = typeof rec.ttsProvider === 'string'
    ? rec.ttsProvider
    : typeof rec.provider === 'string'
      ? rec.provider
      : '';
  const hasLegacyProviderKey = typeof rec.ttsProvider === 'string' || typeof rec.provider === 'string';
  const hasProviderRefKey = typeof rec.providerRef === 'string';
  const rawProviderRef = hasProviderRefKey ? (rec.providerRef as string) : legacyProviderRef;

  const sharedSlugs = new Set(context.sharedProviders.map((entry) => entry.slug));
  let providerRefIntent = typeof rawProviderRef === 'string' ? rawProviderRef.trim() : '';
  // Legacy 'default-openai' sentinel: only honored when it's a real configured
  // shared provider; otherwise it historically meant "use the default" → inherit.
  if (providerRefIntent === 'default-openai' && !sharedSlugs.has('default-openai')) {
    providerRefIntent = '';
  }
  // Built-in providers are no longer selectable by users. This also migrates
  // the old baked-in 'custom-openai' default off existing rows.
  if (isBuiltInTtsProviderId(providerRefIntent)) {
    providerRefIntent = '';
  }
  const providerRefIsExplicit = providerRefIntent.length > 0;
  const providerDefaults = providerRefIsExplicit
    ? resolveProviderDefaults({
      providerRef: providerRefIntent,
      providerType: isTtsProviderType(rec.providerType) ? rec.providerType : 'unknown',
      sharedProviders: context.sharedProviders,
    })
    : null;

  if (hasLegacyProviderKey || (hasProviderRefKey && (rec.providerRef as string) !== providerRefIntent)) {
    migrated = true;
  }

  for (const key of SYNCED_PREFERENCE_KEYS) {
    if (!(key in rec)) continue;
    const value = rec[key];

    switch (key) {
      case 'viewType':
        if (value === 'single' || value === 'dual' || value === 'scroll') out[key] = value;
        break;
      case 'voice':
      case 'ttsInstructions':
        if (typeof value === 'string') out[key] = value;
        break;
      case 'ttsModelOptions':
        if (typeof value === 'string') {
          try {
            const model = value.trim() ? (JSON.parse(value).model ?? rec.ttsModel ?? '') : '';
            out.ttsModelOptions = normalizeOpenRouterOptions(value, String(model));
          } catch { out.ttsModelOptions = ''; }
        }
        break;
      // providerRef / providerType / ttsModel are resolved together below.
      case 'providerRef':
      case 'providerType':
      case 'ttsModel':
        break;
      case 'voiceSpeed':
      case 'audioPlayerSpeed':
      case 'ttsSegmentMaxBlockLength':
      case 'headerMargin':
      case 'footerMargin':
      case 'leftMargin':
      case 'rightMargin':
        if (Number.isFinite(value)) out[key] = Number(value);
        break;
      case 'epubTheme':
      case 'playbackShortcuts':
      case 'loadRemoteImages':
      case 'pdfShowsLayout':
      case 'epubShowsLayout':
      case 'pdfHighlightEnabled':
      case 'pdfWordHighlightEnabled':
      case 'epubHighlightEnabled':
      case 'epubWordHighlightEnabled':
      case 'htmlHighlightEnabled':
      case 'htmlWordHighlightEnabled':
        if (typeof value === 'boolean') out[key] = value;
        break;
      case 'playbackEq':
        if (isRecord(value)) out[key] = normalizePlaybackEq(value);
        break;
      case 'audioStorageFormat':
        if (value === 'mp3' || isTtsStandaloneAudioFormat(value)) out[key] = value;
        break;
      case 'readerSharing':
        if (isReaderSharingDefault(value)) out[key] = value;
        break;
      case 'savedVoices':
        out[key] = sanitizeSavedVoices(value);
        break;
      case 'favoriteVoices':
        out[key] = normalizeFavoriteVoices(value);
        break;
      case 'readerTypography':
        out[key] = normalizeTypography(value);
        break;
      case 'highlightAppearance':
        out[key] = normalizeHighlightAppearance(value);
        break;
      case 'speechText':
        out[key] = normalizeSpeechText(value);
        break;
      case 'voiceCustomization':
        out[key] = normalizeVoiceCustomization(value);
        break;
      case 'pdfSkipBlockKinds':
        if (Array.isArray(value)) out[key] = normalizeSkipKinds(value);
        break;
      case 'documentListState':
        if (isRecord(value)) {
          out[key] = Object.fromEntries(
            Object.entries(value).filter(([field]) => !OBSOLETE_DOCUMENT_LIST_FIELDS.has(field)),
          ) as unknown as SyncedPreferencesPatch[typeof key];
        }
        break;
      default:
        break;
    }
  }

  // Persist concrete provider/type/model only for an explicit selection. An
  // inheriting user keeps these empty so resolution happens against the live
  // admin default at read/generation time.
  const shouldWriteProvider = hasProviderRefKey || hasLegacyProviderKey || options.fillMissingProvider;
  if (shouldWriteProvider) {
    out.providerRef = providerRefIntent;
    out.providerType = providerRefIsExplicit ? providerDefaults!.providerType : 'unknown';
  }

  if (providerRefIsExplicit) {
    const rawModel = typeof rec.ttsModel === 'string' ? rec.ttsModel.trim() : '';
    const lockedToDefault = !context.showAllProviderModels && !!providerDefaults!.defaultModel;
    const model = lockedToDefault
      ? providerDefaults!.defaultModel
      : (rawModel || providerDefaults!.defaultModel);
    if (model) {
      out.ttsModel = model;
      if (model !== rawModel) migrated = true;
    } else if (typeof rec.ttsModel === 'string') {
      out.ttsModel = rec.ttsModel;
    }
  } else if (shouldWriteProvider || 'ttsModel' in rec) {
    // Inheriting: the model inherits too.
    if (typeof rec.ttsModel === 'string' && rec.ttsModel !== '') migrated = true;
    out.ttsModel = '';
  }

  return { patch: out, migrated };
}
