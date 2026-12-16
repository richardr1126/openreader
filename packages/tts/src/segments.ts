import { createHash } from 'crypto';
import { normalizeOpenRouterOptions } from './openrouter';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { preprocessSentenceForAudio } from './nlp';
import { normalizeSpeechText, speechTextEnabled } from './speech-text';
import { effectiveVoiceCustomization, voiceCustomizationCacheKey } from './voice-customization';
import { locatorIdentityKey, normalizeLocator } from './locator';
import { ffprobeAudio } from './probe';
import { isTtsStandaloneAudioFormat } from './types';
import type {
  TTSSegmentLocator,
  TTSSegmentSettings,
  TtsStoredAudioFormat,
} from './types';

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

function settingsCanonical(settings: TTSSegmentSettings): string {
  const modelOptions = settings.providerType === 'openrouter' ? normalizeOpenRouterOptions(settings.ttsModelOptions, settings.ttsModel) : '';
  const speechText = normalizeSpeechText(settings.speechText);
  const customization = voiceCustomizationCacheKey(settings.voiceCustomization, settings.providerType);
  return stableStringify({
    providerRef: settings.providerRef,
    providerType: settings.providerType,
    model: settings.ttsModel,
    voice: settings.voice,
    speed: Number.isFinite(Number(settings.nativeSpeed)) ? Number(settings.nativeSpeed) : 1,
    instructions: settings.ttsInstructions || '',
    ...(modelOptions ? { modelOptions } : {}),
    language: settings.language || 'en',
    // Keep the exact pre-FLAC hash for both omitted and explicit MP3.
    format: isTtsStandaloneAudioFormat(settings.audioStorageFormat) ? settings.audioStorageFormat : 'mp3',
    ...(speechTextEnabled(speechText) ? { speechText: { version: 1, ...speechText } } : {}),
    ...(customization ? { voiceCustomization: customization } : {}),
  });
}

export function buildTtsSegmentSettingsHash(settings: TTSSegmentSettings): string {
  return createHash('sha256').update(settingsCanonical(settings)).digest('hex');
}

/**
 * Inputs that change how a document is segmented (and therefore which text lands
 * at each ordinal). These are independent of voice/speed: two playback sessions
 * with identical voices but different `skipBlockKinds` produce different segment
 * text at the same ordinal, so anything keyed by audio content must vary with
 * this signature.
 */
export interface SegmentationSignatureInput {
  maxBlockLength: number | null;
  language: string | null;
  enforceSourceBoundaries: boolean;
  skipBlockKinds: readonly string[];
  isPlainText: boolean;
  namespace: string | null;
}

/**
 * Canonical, stable string form of the segmentation knobs. Key order is load-
 * bearing: it must stay in sync with both producers (the worker's plan signature
 * and the app's playback settings hash) so a given segmentation always hashes to
 * the same value on both sides.
 */
export function segmentationSignatureCanonical(input: SegmentationSignatureInput): string {
  return JSON.stringify({
    maxBlockLength: input.maxBlockLength ?? null,
    language: input.language ?? null,
    enforceSourceBoundaries: Boolean(input.enforceSourceBoundaries),
    skipBlockKinds: [...input.skipBlockKinds].map((kind) => kind.trim()).filter(Boolean).sort(),
    isPlainText: Boolean(input.isPlainText),
    namespace: input.namespace ?? null,
  });
}

export function computeSegmentationSignature(input: SegmentationSignatureInput): string {
  return createHash('sha256').update(segmentationSignatureCanonical(input)).digest('hex').slice(0, 32);
}

/**
 * Hash that keys generated playback audio variants. Combines the voice/format
 * settings with the segmentation signature: the audio content depends on BOTH
 * (the voice that spoke it and the segmentation that decided the sentence
 * boundaries), so a change to either must produce a distinct hash. Without the
 * segmentation half, two segmentations sharing a voice would collide at the same
 * ordinal and one's audio could be served against the other's grid.
 */
export function buildTtsPlaybackSettingsHash(
  settings: TTSSegmentSettings,
  segmentation: SegmentationSignatureInput,
  /**
   * A reparsed PDF's layout revision. Audio is recorded per plan ordinal, so a
   * new layout must not find the earlier layout's audio. It joins only when
   * present, so a PDF on its first layout keeps its existing audio.
   */
  layoutRevision: string | null = null,
): string {
  const separator = String.fromCharCode(0);
  const hash = createHash('sha256')
    .update(settingsCanonical(settings))
    .update(separator)
    .update(segmentationSignatureCanonical(segmentation));
  if (layoutRevision) hash.update(separator).update(layoutRevision);
  return hash.digest('hex');
}

export function buildTtsSegmentSettingsJson(settings: TTSSegmentSettings): TTSSegmentSettings | string {
  const modelOptions = settings.providerType === 'openrouter' ? normalizeOpenRouterOptions(settings.ttsModelOptions, settings.ttsModel) : '';
  const speechText = normalizeSpeechText(settings.speechText);
  const customization = voiceCustomizationCacheKey(settings.voiceCustomization, settings.providerType);
  const canonical: TTSSegmentSettings = {
    providerRef: settings.providerRef,
    providerType: settings.providerType,
    ttsModel: settings.ttsModel,
    voice: settings.voice,
    nativeSpeed: Number.isFinite(Number(settings.nativeSpeed)) ? Number(settings.nativeSpeed) : 1,
    ttsInstructions: settings.ttsInstructions || '',
    ...(modelOptions ? { ttsModelOptions: modelOptions } : {}),
    language: settings.language || 'en',
    ...(isTtsStandaloneAudioFormat(settings.audioStorageFormat) ? { audioStorageFormat: settings.audioStorageFormat } : {}),
    ...(speechTextEnabled(speechText) ? { speechText } : {}),
    ...(customization ? { voiceCustomization: effectiveVoiceCustomization(settings.voiceCustomization, settings.providerType) } : {}),
  };
  // Postgres jsonb accepts the object directly; SQLite text needs a canonical JSON string.
  return process.env.POSTGRES_URL ? canonical : stableStringify(canonical);
}

export function normalizeSegmentText(text: string): string {
  return preprocessSentenceForAudio(text || '').trim();
}

export type TTSSegmentLocatorProjection = {
  locatorReaderRank: number;
  locatorReaderType: string;
  locatorPage: number;
  locatorSpineIndex: number;
  locatorSpineHref: string;
  locatorCharOffset: number;
  locatorLocation: string;
  locatorIdentityKey: string;
};

// `normalizeLocator` now lives in the pure `./locator` module so client bundles
// can use it without dragging in this file's server-only deps. Re-exported here
// for back-compat with existing `@openreader/tts/segments` importers.
export { normalizeLocator };

export function projectSegmentLocator(locator: TTSSegmentLocator): TTSSegmentLocatorProjection {
  if (locator.readerType === 'epub') {
    return {
      locatorReaderRank: 0,
      locatorReaderType: 'epub',
      locatorPage: -1,
      locatorSpineIndex: typeof locator.spineIndex === 'number' ? locator.spineIndex : -1,
      locatorSpineHref: typeof locator.spineHref === 'string' ? locator.spineHref : '',
      locatorCharOffset: typeof locator.charOffset === 'number' ? locator.charOffset : -1,
      locatorLocation: '',
      locatorIdentityKey: locatorIdentityKey(locator),
    };
  }
  if (locator.readerType === 'pdf') {
    return {
      locatorReaderRank: 1,
      locatorReaderType: 'pdf',
      locatorPage: typeof locator.page === 'number' ? Math.floor(locator.page) : -1,
      locatorSpineIndex: -1,
      locatorSpineHref: '',
      locatorCharOffset: -1,
      locatorLocation: '',
      locatorIdentityKey: locatorIdentityKey(locator),
    };
  }
  if (locator.readerType === 'html') {
    return {
      locatorReaderRank: 2,
      locatorReaderType: 'html',
      locatorPage: -1,
      locatorSpineIndex: -1,
      locatorSpineHref: '',
      locatorCharOffset: -1,
      locatorLocation: typeof locator.location === 'string' ? locator.location : '',
      locatorIdentityKey: locatorIdentityKey(locator),
    };
  }
  throw new Error(`Unsupported segment locator readerType for projection: ${String(locator.readerType)}`);
}

export function locatorFingerprint(locator: TTSSegmentLocator | null): string {
  if (!locator) return '';
  return createHash('sha256').update(stableStringify(locator)).digest('hex');
}

export function buildTtsPlaybackAudioContentHash(input: {
  documentId: string;
  documentVersion: number;
  settingsHash: string;
  ordinal: number;
  segmentKey?: string | null;
  normalizedText: string;
  locatorFingerprint: string;
}): string {
  const canonical = stableStringify({
    d: input.documentId,
    v: input.documentVersion,
    s: input.settingsHash,
    k: input.segmentKey || null,
    i: input.segmentKey ? null : input.ordinal,
    t: input.normalizedText,
    l: input.segmentKey ? null : input.locatorFingerprint,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function buildTtsPlaybackSegmentAudioKey(input: {
  storagePrefix: string;
  namespace: string | null;
  userId: string;
  documentId: string;
  documentVersion: number;
  settingsHash: string;
  audioContentHash: string;
  audioFormat?: TtsStoredAudioFormat;
}): string {
  const nsSegment = input.namespace ? `ns/${input.namespace}/` : '';
  const extension = isTtsStandaloneAudioFormat(input.audioFormat) ? input.audioFormat : 'mp3';
  return `${input.storagePrefix}/tts_playback_segments_audio_v1/${nsSegment}users/${encodeURIComponent(input.userId)}/docs/${input.documentId}/${input.documentVersion}/${input.settingsHash}/${input.audioContentHash}.${extension}`;
}

export async function probeAudioDurationMsFromBuffer(buffer: Buffer, signal?: AbortSignal): Promise<number> {
  let workDir: string | null = null;
  try {
    workDir = await mkdtemp(join(tmpdir(), 'openreader-tts-segment-'));
    const audioPath = join(workDir, 'segment.mp3');
    await writeFile(audioPath, buffer);
    const probe = await ffprobeAudio(audioPath, signal);
    const sec = Number(probe.durationSec ?? 0);
    if (!Number.isFinite(sec) || sec <= 0) {
      return 0;
    }
    return Math.max(0, Math.floor(sec * 1000));
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
