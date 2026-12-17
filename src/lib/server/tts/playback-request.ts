import { buildTtsPlaybackSettingsHash, buildTtsSegmentSettingsJson } from '@openreader/tts/segments';
import { normalizeVoiceCustomization } from '@openreader/tts/voice-customization';
import { isTtsStandaloneAudioFormat } from '@openreader/tts/types';
import { normalizeOpenRouterOptions } from '@openreader/tts/openrouter';
import { isTtsProviderType } from '@openreader/tts/provider-catalog';
import { normalizeLanguageTag } from '@openreader/tts/language';
import { normalizeTtsCredentialProviderRef } from '@openreader/tts/credential-broker';
import { resolveTtsModelForProvider } from '@openreader/tts/provider-policy';
import { resolveTtsProvider } from '@/lib/server/admin/resolve-credentials';
import { resolvePinnedPdfLayout } from '@/lib/server/pdf-parse/layout-pin';
import { getDocumentSkipBlockKinds } from '@/lib/server/tts/document-skip-kinds';
import { normalizeSpeechText, BRACKETED_TEXT_MODES } from '@openreader/tts/speech-text';
import { PARSED_PDF_BLOCK_KINDS, type ParsedPdfBlockKind } from '@/types/parsed-pdf';
import type { TtsPlaybackPlanRequest, TtsPlaybackRequest } from '@/lib/server/compute-worker/protocol';
import type { ResolvedSegmentDocumentScope } from '@/lib/server/tts/segments-auth';
import type { TTSSegmentSettings } from '@/types/client';

type PlaybackStartLocation = {
  page?: number;
  spineIndex?: number;
  charOffset?: number;
};

export type ParsedTtsPlaybackRequestBody = {
  documentId: string;
  settings: TTSSegmentSettings;
  startLocation: PlaybackStartLocation;
  startIntent?: {
    selectedOrdinal?: number;
  };
  generationExtent?: 'window' | 'document';
  maxBlockLength?: number;
  language?: string;
  skipBlockKinds?: ParsedPdfBlockKind[];
  planObjectKey?: string;
  planSignature?: string;
  planId?: string;
};

function readOptionalInt(
  record: Record<string, unknown>,
  key: string,
  min: number,
): number | undefined | null {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const normalized = Math.floor(value);
  return normalized < min ? min : normalized;
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined | null {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function readOptionalSkipBlockKinds(record: Record<string, unknown>): ParsedPdfBlockKind[] | undefined | null {
  if (!('skipBlockKinds' in record)) return undefined;
  const value = record.skipBlockKinds;
  if (!Array.isArray(value)) return null;
  const allowed = new Set(PARSED_PDF_BLOCK_KINDS);
  const out: ParsedPdfBlockKind[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const kind = item.trim();
    if (!allowed.has(kind as ParsedPdfBlockKind)) return null;
    out.push(kind as ParsedPdfBlockKind);
  }
  return Array.from(new Set(out));
}

export function parseTtsSegmentSettings(value: unknown): TTSSegmentSettings | null {
  if (!value || typeof value !== 'object') return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.providerRef !== 'string') return null;
  if (!isTtsProviderType(rec.providerType)) return null;
  if (typeof rec.ttsModel !== 'string') return null;
  if (typeof rec.voice !== 'string') return null;
  if (rec.audioStorageFormat !== undefined && rec.audioStorageFormat !== 'mp3'
    && !isTtsStandaloneAudioFormat(rec.audioStorageFormat)) return null;
  if (typeof rec.nativeSpeed !== 'number' || !Number.isFinite(rec.nativeSpeed)) return null;
  if (rec.ttsInstructions !== undefined && (typeof rec.ttsInstructions !== 'string' || rec.ttsInstructions.length > 16384)) return null;
  if (rec.ttsModelOptions !== undefined && (typeof rec.ttsModelOptions !== 'string' || rec.ttsModelOptions.length > 16384)) return null;
  let modelOptions = '';
  try { if (rec.providerType === 'openrouter') modelOptions = normalizeOpenRouterOptions(rec.ttsModelOptions as string | undefined, rec.ttsModel); }
  catch { return null; }
  if (rec.language !== undefined && typeof rec.language !== 'string') return null;
  if (rec.speechText !== undefined) {
    if (!rec.speechText || typeof rec.speechText !== 'object') return null;
    const speech = rec.speechText as Record<string, unknown>;
    if (typeof speech.citations !== 'boolean' || !BRACKETED_TEXT_MODES.includes(speech.brackets as never)) return null;
  }
  return {
    providerRef: rec.providerRef,
    providerType: rec.providerType,
    ttsModel: rec.ttsModel,
    voice: rec.voice,
    ...(isTtsStandaloneAudioFormat(rec.audioStorageFormat) ? { audioStorageFormat: rec.audioStorageFormat } : {}),
    nativeSpeed: rec.nativeSpeed,
    ...(typeof rec.ttsInstructions === 'string' ? { ttsInstructions: rec.ttsInstructions } : {}),
    ...(modelOptions ? { ttsModelOptions: modelOptions } : {}),
    ...(typeof rec.language === 'string' ? { language: normalizeLanguageTag(rec.language) } : {}),
    ...(rec.speechText ? { speechText: normalizeSpeechText(rec.speechText) } : {}),
    ...(rec.voiceCustomization ? { voiceCustomization: normalizeVoiceCustomization(rec.voiceCustomization) } : {}),
  };
}

export function parseTtsPlaybackRequestBody(value: unknown): ParsedTtsPlaybackRequestBody | null {
  if (!value || typeof value !== 'object') return null;
  const rec = value as Record<string, unknown>;
  const documentId = typeof rec.documentId === 'string' ? rec.documentId.trim().toLowerCase() : '';
  const settings = parseTtsSegmentSettings(rec.settings);
  if (!documentId || !settings) return null;

  const startRec = rec.startLocation === undefined
    ? {}
    : rec.startLocation && typeof rec.startLocation === 'object'
      ? rec.startLocation as Record<string, unknown>
      : null;
  if (!startRec) return null;
  const page = readOptionalInt(startRec, 'page', 1);
  const spineIndex = readOptionalInt(startRec, 'spineIndex', 0);
  const charOffset = readOptionalInt(startRec, 'charOffset', 0);
  if (page === null || spineIndex === null || charOffset === null) return null;

  const planningRec = rec.planning === undefined
    ? {}
    : rec.planning && typeof rec.planning === 'object'
      ? rec.planning as Record<string, unknown>
      : null;
  if (!planningRec) return null;
  const maxBlockLength = readOptionalInt(planningRec, 'maxBlockLength', 1);
  if (maxBlockLength === null) return null;
  const planningLanguage = readOptionalString(planningRec, 'language');
  if (planningLanguage === null) return null;
  const skipBlockKinds = readOptionalSkipBlockKinds(planningRec);
  if (skipBlockKinds === null) return null;

  const startIntentRec = rec.startIntent === undefined
    ? {}
    : rec.startIntent && typeof rec.startIntent === 'object'
      ? rec.startIntent as Record<string, unknown>
      : null;
  if (!startIntentRec) return null;
  const selectedOrdinal = readOptionalInt(startIntentRec, 'selectedOrdinal', 0);
  if (selectedOrdinal === null) return null;

  const generationExtent = (() => {
    if (!('generationExtent' in rec)) return undefined;
    return rec.generationExtent === 'window' || rec.generationExtent === 'document'
      ? rec.generationExtent
      : null;
  })();
  if (generationExtent === null) return null;

  const planObjectKey = readOptionalString(rec, 'planObjectKey');
  const planSignature = readOptionalString(rec, 'planSignature');
  const planId = readOptionalString(rec, 'planId');
  if (
    planObjectKey === null
    || planSignature === null
    || planId === null
  ) {
    return null;
  }

  return {
    documentId,
    settings,
    startLocation: {
      ...(page !== undefined ? { page } : {}),
      ...(spineIndex !== undefined ? { spineIndex } : {}),
      ...(charOffset !== undefined ? { charOffset } : {}),
    },
    ...(selectedOrdinal !== undefined ? { startIntent: { selectedOrdinal } } : {}),
    ...(generationExtent ? { generationExtent } : {}),
    ...(maxBlockLength !== undefined ? { maxBlockLength } : {}),
    ...(planningLanguage ? { language: normalizeLanguageTag(planningLanguage) } : {}),
    ...(skipBlockKinds !== undefined ? { skipBlockKinds } : {}),
    ...(planObjectKey ? { planObjectKey } : {}),
    ...(planSignature ? { planSignature } : {}),
    ...(planId ? { planId } : {}),
  };
}

/**
 * Freeze the worker's effective model before a new request is keyed or saved.
 * Do not reinterpret stored legacy requests or re-key explicit selections.
 */
export async function resolveBlankPlaybackModel(parsed: ParsedTtsPlaybackRequestBody): Promise<ParsedTtsPlaybackRequestBody> {
  if (parsed.settings.ttsModel.trim()) return parsed;
  const providerRef = normalizeTtsCredentialProviderRef(parsed.settings.providerRef);
  if (!providerRef) return parsed;
  const provider = await resolveTtsProvider({ providerHeader: providerRef });
  if (!provider) return parsed;
  const ttsModel = resolveTtsModelForProvider({
    providerRef: provider.slug,
    providerType: provider.providerType,
    model: parsed.settings.ttsModel,
    sharedProviders: [{ slug: provider.slug, providerType: provider.providerType, defaultModel: provider.defaultModel }],
  });
  return { ...parsed, settings: { ...parsed.settings, ttsModel } };
}

export function validateTtsPlaybackSessionStartOrdinal(
  parsed: ParsedTtsPlaybackRequestBody,
): string | null {
  return typeof parsed.startIntent?.selectedOrdinal === 'number'
    ? null
    : 'TTS playback session requires a worker-plan ordinal';
}

export async function buildTtsPlaybackPlanningInput(
  parsed: ParsedTtsPlaybackRequestBody,
  scope: ResolvedSegmentDocumentScope,
): Promise<{
  settingsHash: string;
  settingsJson: string;
  planning: TtsPlaybackRequest['planning'];
}> {
  const rawSettingsJson = buildTtsSegmentSettingsJson(parsed.settings);
  const settingsJson = typeof rawSettingsJson === 'string'
    ? rawSettingsJson
    : JSON.stringify(rawSettingsJson);
  const planExtent = 'document';
  const skipBlockKinds = scope.readerType === 'pdf'
    ? parsed.skipBlockKinds ?? await getDocumentSkipBlockKinds(parsed.documentId, scope.storageUserId, scope.userId)
    : [];
  const isPlainText = scope.readerType === 'html'
    ? scope.documentName.toLowerCase().endsWith('.txt')
    : false;
  const enforceSourceBoundaries = scope.readerType === 'pdf'
    || scope.readerType === 'epub'
    || scope.readerType === 'html';

  // The audio settings hash must vary with segmentation, not just voice: changing
  // skipBlockKinds (etc.) changes which text lands at each ordinal, so reusing a
  // voice-only hash would let the prior segmentation's audio be served against
  // the new grid. Mirrors the worker's plan signature inputs (handlers.ts).
  const layout = scope.readerType === 'pdf'
    ? (await resolvePinnedPdfLayout({ documentId: parsed.documentId, storageUserId: scope.storageUserId })).artifact
    : null;
  const layoutRevision = layout?.layoutRevision ?? null;
  const settingsHash = buildTtsPlaybackSettingsHash(parsed.settings, {
    maxBlockLength: parsed.maxBlockLength ?? null,
    language: parsed.language ?? parsed.settings.language ?? null,
    enforceSourceBoundaries,
    skipBlockKinds,
    isPlainText,
    namespace: null,
  }, layoutRevision);

  return {
    settingsHash,
    settingsJson,
    planning: {
      ...(parsed.startIntent?.selectedOrdinal !== undefined ? { selectedOrdinal: parsed.startIntent.selectedOrdinal } : {}),
      ...(parsed.maxBlockLength !== undefined ? { maxBlockLength: parsed.maxBlockLength } : {}),
      ...(parsed.language ? { language: parsed.language } : {}),
      enforceSourceBoundaries,
      documentSource: {
        namespace: null,
        skipBlockKinds,
        extent: planExtent,
        isPlainText,
        // The worker plans from this same revision, so the plan and the audio
        // recorded under this settings hash always come from one layout.
        layoutRevision,
        ...(layout ? { parserVersion: layout.parserVersion } : {}),
      },
    },
  };
}

export function toTtsPlaybackPlanRequest(input: {
  parsed: ParsedTtsPlaybackRequestBody;
  scope: ResolvedSegmentDocumentScope;
  settingsHash: string;
  settingsJson: string;
  planning: TtsPlaybackPlanRequest['planning'];
}): TtsPlaybackPlanRequest {
  return {
    userId: input.scope.userId,
    storageUserId: input.scope.storageUserId,
    documentId: input.parsed.documentId,
    documentVersion: input.scope.documentVersion,
    readerType: input.scope.readerType,
    settingsHash: input.settingsHash,
    settingsJson: input.settingsJson,
    planning: input.planning,
  };
}
