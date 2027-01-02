import type { WorkerGenerationSettings } from '@openreader/runtime-config/compute-limit-broker';
import { assembleStandalonePlaybackAudio, MP3_ENCODER_DELAY_SEC, MP3_FRAME_SAMPLES, STREAM_AUDIO_PROFILE, normalizeToMp3, getCbrSilenceSecond, parseMp3FrameLengths, readFlacDurationMs, readOggOpusSpeechAudio, readWaveSpeechAudio } from '@openreader/tts/audio-format';
import { pcmToWav } from '@openreader/tts/openrouter';
import { mapSpeechTextSegments, normalizeSpeechText, speechTextSection, remapSpeechAlignment } from '@openreader/tts/speech-text';
import { voiceCustomizationCacheKey } from '@openreader/tts/voice-customization';
import { stripId3Tag } from './ffmpeg-export';
import { generateTimedStandalonePlayback, generateTimedTTS } from '@openreader/tts/generate';
import type { TtsStoredAudioFormat } from '@openreader/tts/types';
import {
  buildTtsPlaybackAudioContentHash,
  buildTtsPlaybackSegmentAudioKey,
  locatorFingerprint,
  normalizeLocator,
  normalizeSegmentText,
  probeAudioDurationMsFromBuffer,
} from '@openreader/tts/segments';
import { getUpstreamRetryAfterSeconds, getUpstreamStatus } from '@openreader/tts/upstream-response';
import { prepareKokoro, synthesizeKokoro } from '../../inference/kokoro/engine';
import { runWhisperAlignmentFromAudioBuffer } from '../../inference/runtime';
import { mapWordsToSentenceOffsets, type WhisperWord } from '../../inference/whisper/timestamps';
import { DOCUMENT_SEGMENT_TIMEOUT_FLOOR_MS, getComputeTimeoutConfig, withTimeout } from '../../infrastructure/config';
import { isPreconditionFailed } from '../../infrastructure/storage';
import type { TtsPlaybackSegmentMetadata, TtsPlaybackStorage } from '../../playback/storage';
import type { JobAttempt } from '../../operations/types';
import { resolveTtsCredentialsFromBroker } from '../tts-credential-broker';
import { parseTtsSettings, type TtsPlaybackSegmentInput } from './plan';
import { resolveEffectiveTtsSettings } from './provider-settings';
import { resolveClonedVoice } from './cloned-voice';
import { assertSpeechProviderAvailable, isRetiredOpenAiSpeech } from '@openreader/tts/provider-policy';
import type { TtsPlaybackRequest } from './schemas';
import type { ModelDownloadProgressHandler } from '../../inference/model-download';
import { ProviderCapacityWaitTimeoutError } from '../provider-capacity';
import { TtsProviderFailedError } from './provider-failure';

const SEGMENT_MAX_ATTEMPTS = 3;
// A 429 already cools down shared provider capacity, so later attempts wait
// for the provider window instead of hammering it.
const SEGMENT_RATE_LIMIT_MAX_ATTEMPTS = 6;
const SEGMENT_RETRY_BACKOFF_MS = 1_000;
// Each failed segment has already been retried, so this many in a row means the
// provider itself is failing: the run stops instead of failing every segment.
const PROVIDER_FAILURE_SEGMENT_LIMIT = 3;
// Keep a small ordered pipeline full so a provider configured for parallel
// requests can build playback runway. Provider capacity remains the actual,
// admin-controlled concurrency limit; this is only bounded local look-ahead.
const TTS_SYNTHESIS_PIPELINE_DEPTH = 3;
const GENERATION_LEASE_MIN_MS = 60_000;
const GENERATION_LEASE_GRACE_MS = 30_000;

function generationLeaseDurationMs(synthesisTimeoutMs: number): number {
  return Math.max(GENERATION_LEASE_MIN_MS, synthesisTimeoutMs + GENERATION_LEASE_GRACE_MS);
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class SegmentPublicationError extends Error {
  constructor(cause: unknown) {
    super('Unable to publish playback segment metadata', { cause });
  }
}

export class TtsPlaybackSegmentTimeoutError extends Error {
  readonly code = 'UPSTREAM_TIMEOUT';

  constructor(timeoutMs: number) {
    super(`TTS playback segment synthesis timed out after ${timeoutMs}ms`);
    this.name = 'TtsPlaybackSegmentTimeoutError';
  }
}

type SegmentErrorInfo = {
  message: string;
  code?: 'UPSTREAM_RATE_LIMIT' | 'UPSTREAM_ERROR' | 'UPSTREAM_TIMEOUT';
  upstreamStatus?: number;
  retryAfterSeconds?: number;
};

function bufferToArrayBuffer(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

export async function withAbortableTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
  externalSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const abortFromExternalSignal = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) abortFromExternalSignal();
  else externalSignal?.addEventListener('abort', abortFromExternalSignal, { once: true });
  if (controller.signal.aborted) {
    throw controller.signal.reason instanceof Error
      ? controller.signal.reason
      : new DOMException('Aborted', 'AbortError');
  }
  const operation = run(controller.signal);
  try {
    return await withTimeout(operation, timeoutMs, label);
  } catch (error) {
    if (error instanceof Error && error.message === `${label} timed out after ${timeoutMs}ms`) {
      controller.abort();
      throw new TtsPlaybackSegmentTimeoutError(timeoutMs);
    }
    throw error;
  } finally {
    externalSignal?.removeEventListener('abort', abortFromExternalSignal);
    controller.abort();
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function classifySegmentError(error: unknown): { info: SegmentErrorInfo; retryable: boolean } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof TtsPlaybackSegmentTimeoutError) {
    // A local provider serves pipelined requests one at a time, so a request
    // can time out while queued behind its siblings and succeed on retry.
    return { info: { message, code: error.code }, retryable: true };
  }
  const upstreamStatus = getUpstreamStatus(error);
  if (upstreamStatus === undefined) return { info: { message }, retryable: true };
  if (upstreamStatus === 429) {
    const retryAfterSeconds = getUpstreamRetryAfterSeconds(error);
    return {
      info: { message, code: 'UPSTREAM_RATE_LIMIT', upstreamStatus, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) },
      retryable: true,
    };
  }
  if (upstreamStatus >= 500) {
    return { info: { message, code: 'UPSTREAM_ERROR', upstreamStatus }, retryable: true };
  }
  return { info: { message, code: 'UPSTREAM_ERROR', upstreamStatus }, retryable: false };
}

/**
 * Whether the current run of a playback session may take over a segment lease
 * without waiting for it to go stale. Its own incarnation's earlier runs are
 * superseded, and so is any other run of the same session: only the session's
 * current run passes the run-id check before each write, so a replaced run (a
 * resume after a worker restart included) can no longer settle the segment.
 * Two incarnations that share a run id cannot be told apart, so a replacement
 * incarnation still respects that lease until it expires.
 */
export function leaseReclaimableByRun(
  ownerId: string,
  run: { sessionId: string; sessionInstanceId: string; generationRunId: string; attempt?: number },
): boolean {
  try {
    const parsed = JSON.parse(ownerId) as {
      sessionId?: unknown;
      sessionInstanceId?: unknown;
      generationRunId?: unknown;
      attempt?: number;
    };
    if (parsed.sessionId !== run.sessionId) return false;
    return (parsed.sessionInstanceId === run.sessionInstanceId
      && (parsed.generationRunId !== run.generationRunId || (parsed.attempt ?? 0) <= (run.attempt ?? 0)))
      || (typeof parsed.generationRunId === 'string' && parsed.generationRunId !== run.generationRunId);
  } catch {
    // Legacy owner ids cannot prove which incarnation wrote them. Treat them
    // as foreign until their bounded lease expires rather than overlapping
    // synthesis with a replaced session.
    return false;
  }
}

export async function generateExplicitTtsPlaybackSegments(input: {
  request: TtsPlaybackRequest;
  sessionInstanceId: string;
  s3Prefix: string;
  segments: TtsPlaybackSegmentInput[];
  sourceSegments?: TtsPlaybackSegmentInput[];
  putAudioObject: (key: string, body: Buffer, format: TtsStoredAudioFormat) => Promise<void>;
  deleteAudioObject?: (key: string) => Promise<void>;
  audioObjectExists: (key: string) => Promise<boolean>;
  playbackStorage?: TtsPlaybackStorage;
  readAudioObject?: (key: string) => Promise<Buffer>;
  cacheEpoch?: number;
  getCurrentCacheEpoch?: () => Promise<number>;
  synthesisTimeoutMs: number;
  generationSettings?: WorkerGenerationSettings;
  whisperTimeoutMs?: number;
  signal?: AbortSignal;
  attempt?: JobAttempt;
  /** Regenerate terminal error sidecars instead of keeping their silence. */
  retryErroredSegments?: boolean;
  /** Whether this run should let other listeners go first before this segment. */
  shouldYieldSlot?: (planOrdinal: number) => Promise<boolean>;
  /** Gives the slot up and resolves once this run may continue. */
  yieldSlot?: () => Promise<void>;
  onBeforeSegment?: (planOrdinal: number) => Promise<'continue' | 'stop'>;
  onSynthesisSettled?: () => Promise<void>;
  onSegmentCompleted?: (planOrdinal: number) => Promise<void>;
  /** Exact word timing was persisted for an already completed segment. */
  onSegmentAligned?: (planOrdinal: number) => Promise<void>;
  onSegmentErrored?: (planOrdinal: number) => Promise<void>;
  onUsageDenied?: (storageLimit?: string) => Promise<void>;
  onRetiredProviderGap?: () => void;
  onModelDownloadProgress?: ModelDownloadProgressHandler;
  /** Alignment failed; it degrades to no word timing, ending any model download it awaited. */
  onAlignmentFailed?: () => Promise<void>;
  consumeUsage?: (input: {
    action: 'tts_synthesis';
    sessionId: string;
    userId: string;
    eventKey: string;
    characters: number;
  }, signal?: AbortSignal) => Promise<{ allowed: boolean; storageLimit?: string }>;
  acquireProviderCapacity?: (input: {
    providerRef: string;
    characters: number;
    signal?: AbortSignal;
    onLost?: () => void;
  }) => Promise<() => Promise<void>>;
  getProviderMaxConcurrent?: (providerRef: string) => number | null;
  coolDownProviderCapacity?: (providerRef: string, retryAfterSeconds: number) => Promise<void>;
}): Promise<void> {
  if (input.segments.length === 0 || input.signal?.aborted) return;

  const settings = parseTtsSettings(input.request.settingsJson);
  let requestCreds: Awaited<ReturnType<typeof resolveTtsCredentialsFromBroker>>;
  try {
    requestCreds = await resolveTtsCredentialsFromBroker(
      settings.providerRef,
      input.signal ? { signal: input.signal } : undefined,
    );
  } catch (error) {
    if (input.signal?.aborted) return;
    throw error;
  }
  const effectiveProviderRef = requestCreds.providerRef;
  const configuredProviderConcurrency = input.getProviderMaxConcurrent?.(effectiveProviderRef);
  const providerDepth = configuredProviderConcurrency == null
    ? TTS_SYNTHESIS_PIPELINE_DEPTH
    : Math.min(TTS_SYNTHESIS_PIPELINE_DEPTH, Math.max(1, configuredProviderConcurrency));
  // Whole-document exports leave one provider request free so a reader
  // starting live playback is not queued behind the entire export pipeline.
  const synthesisPipelineDepth = input.request.generationExtent === 'document'
    ? Math.max(1, providerDepth - 1)
    : providerDepth;
  const effectiveSettings = resolveEffectiveTtsSettings(settings, requestCreds);
  const audioFormat = effectiveSettings.audioStorageFormat ?? 'mp3';
  const durationOf = async (bytes: Buffer) => {
    if (audioFormat === 'mp3') return probeAudioDurationMsFromBuffer(bytes).catch(() => 0);
    if (audioFormat === 'flac') return readFlacDurationMs(bytes);
    const info = audioFormat === 'opus' ? readOggOpusSpeechAudio(bytes) : readWaveSpeechAudio(bytes);
    if (!info) throw new Error('Invalid stored narration sample count');
    return Math.max(1, Math.round(info.samples * 1000 / info.sampleRateHz));
  };
  // Cached segments remain playable after the saved choice is removed. Only
  // an actual synthesis needs the private reference, shared by this pipeline.
  let resolvedVoice: ReturnType<typeof resolveClonedVoice> | undefined;
  const speech = mapSpeechTextSegments(input.sourceSegments ?? input.segments,
    normalizeSpeechText(settings.speechText), (segment) => speechTextSection(normalizeLocator(segment.locator as never)));
  // Fish never speaks square-bracketed text, directly or through OpenRouter.
  const fishSpeech = requestCreds.providerType === 'fish-audio'
    || (requestCreds.providerType === 'openrouter' && effectiveSettings.ttsModel.startsWith('fish-audio/'));

  const normalized = input.segments.map((segment) => {
    const sourceText = normalizeSegmentText(segment.text);
    const mapping = speech.get(segment.ordinal) ?? { text: sourceText };
    // Spaces keep Fish speaking the words and keep every offset. Saved audio
    // stays named by the passage as written.
    const text = fishSpeech ? mapping.text.replace(/[\[\]]/g, ' ') : mapping.text;
    const locator = normalizeLocator(segment.locator as never);
    if (!sourceText || !locator) return null;
    const segmentKey = typeof segment.segmentKey === 'string' && segment.segmentKey.trim()
      ? segment.segmentKey.trim()
      : null;
    return {
      original: segment,
      text,
      mapping,
      sourceText,
      audioContentHash: buildTtsPlaybackAudioContentHash({
        documentId: input.request.documentId,
        documentVersion: input.request.documentVersion,
        settingsHash: input.request.settingsHash,
        ordinal: segment.ordinal,
        segmentKey,
        normalizedText: mapping.text,
        locatorFingerprint: locatorFingerprint(locator),
      }),
      segmentKey,
    };
  }).filter((segment): segment is NonNullable<typeof segment> => Boolean(segment));
  if (normalized.length === 0) return;
  if (!input.playbackStorage) {
    throw new Error('TTS playback storage is required for segment generation');
  }
  const playbackStorage = input.playbackStorage;
  if (requestCreds.providerType === 'kokoro-local' && normalized.some((segment) => segment.text.trim())) {
    // The first local request downloads and verifies ~336 MB. Do that here,
    // reporting progress, rather than inside a segment's synthesis timeout.
    // The shared download keeps going if this run is cancelled.
    try {
      await abortable(prepareKokoro(input.onModelDownloadProgress, effectiveSettings.voice), input.signal);
    } catch (error) {
      if (input.signal?.aborted) return;
      throw error;
    }
  }
  let stopScheduling = false;
  // Failures are judged by their position in this run, not by when they
  // settle: segments synthesize concurrently, and a cached or generated
  // segment between two failures breaks the streak.
  const runPosition = new Map(normalized.map((segment, index) => [segment, index]));
  const failedPositions = new Set<number>();
  const failureStreakReached = (position: number) => {
    for (let start = position - PROVIDER_FAILURE_SEGMENT_LIMIT + 1; start <= position; start += 1) {
      let failed = 0;
      while (failed < PROVIDER_FAILURE_SEGMENT_LIMIT && failedPositions.has(start + failed)) failed += 1;
      if (failed === PROVIDER_FAILURE_SEGMENT_LIMIT) return true;
    }
    return false;
  };

  const readSidecar = (segment: (typeof normalized)[number], strict = false) =>
    playbackStorage.artifacts.readSegmentMetadata({
      storageUserId: input.request.storageUserId,
      documentId: input.request.documentId,
      documentVersion: input.request.documentVersion,
      settingsHash: input.request.settingsHash,
      ordinal: segment.original.ordinal,
    }, { strict });

  const computeAlignment = async (
    audio: Buffer,
    segment: (typeof normalized)[number],
    audioKey: string,
  ) => runWhisperAlignmentFromAudioBuffer({
    audioBuffer: bufferToArrayBuffer(audio),
    text: segment.text,
    lang: effectiveSettings.language,
    cacheKey: audioKey,
    timeoutMs: input.whisperTimeoutMs,
    onModelDownloadProgress: input.onModelDownloadProgress,
    shouldStart: () => shouldContinueWrites(segment.original.ordinal),
  }).then((result) => {
    const first = result.alignments[0];
    return first ? remapSpeechAlignment(segment.sourceText, segment.mapping, { ...first, sentenceIndex: segment.original.ordinal }) : null;
  }).catch(async () => {
    await input.onAlignmentFailed?.().catch(() => undefined);
    return null;
  });

  type SegmentAlignment = NonNullable<Awaited<ReturnType<typeof computeAlignment>>>;
  const spokenAlignment = (segment: (typeof normalized)[number], words: WhisperWord[] = []) =>
    words.length > 0
      ? remapSpeechAlignment(segment.sourceText, segment.mapping,
        { ...mapWordsToSentenceOffsets(segment.text, words), sentenceIndex: segment.original.ordinal })
      : null;
  /**
   * Local Kokoro and providers such as Fish can supply word timings with
   * the audio. When timings are unavailable, Whisper aligns the audio in
   * the ordered lane below.
   */
  const synthesize = async (
    segment: (typeof normalized)[number],
    signal: AbortSignal,
  ): Promise<{ audioBuffer: Buffer; alignment: SegmentAlignment | null }> => {
    if (!segment.text.trim()) {
      const alignment = { sentenceIndex: segment.original.ordinal, sentence: segment.sourceText, words: [] };
      if (audioFormat !== 'mp3') {
        // Use the same short pause as two MP3 frames, but encode samples
        // directly. Intentionally omitted text is not a failed TTS request.
        const wav = pcmToWav(new Uint8Array(2 * MP3_FRAME_SAMPLES * 2), STREAM_AUDIO_PROFILE.sampleRateHz);
        return { audioBuffer: await assembleStandalonePlaybackAudio([Buffer.from(wav)], 0, audioFormat, signal), alignment };
      }
      const silence = stripId3Tag(await getCbrSilenceSecond(signal));
      const frames = parseMp3FrameLengths(silence);
      const size = frames.slice(0, 2).reduce((sum, length) => sum + length, 0);
      return { audioBuffer: silence.subarray(0, size), alignment };
    }
    if (requestCreds.providerType === 'kokoro-local') {
      const startedAt = Date.now();
      const { wav, words } = await synthesizeKokoro({
        text: segment.text,
        voice: effectiveSettings.voice,
        speed: effectiveSettings.nativeSpeed,
        ...(voiceCustomizationCacheKey(effectiveSettings.voiceCustomization, requestCreds.providerType)
          ? { customization: effectiveSettings.voiceCustomization } : {}),
      }, signal, input.onModelDownloadProgress);
      const audioBuffer = audioFormat !== 'mp3' ? await assembleStandalonePlaybackAudio([wav], 0, audioFormat, signal) : await normalizeToMp3(wav, signal, {
        provider: requestCreds.providerType,
        model: effectiveSettings.ttsModel,
        textLength: segment.text.length,
        providerMs: Date.now() - startedAt,
      });
      const delay = audioFormat === 'mp3' ? MP3_ENCODER_DELAY_SEC : 0;
      const heard = words.map((word) => ({
        word: word.word,
        start: word.start + delay,
        end: word.end + delay,
      }));
      return { audioBuffer, alignment: spokenAlignment(segment, heard) };
    }
    const speechRequest = {
      text: segment.text,
      ...await (resolvedVoice ??= resolveClonedVoice({ settings: effectiveSettings, userId: input.request.userId,
        prefix: input.s3Prefix, readObject: async key => {
          if (!input.readAudioObject) throw new Error('Cloned voice storage is unavailable');
          return input.readAudioObject(key);
        } }).catch((error: unknown) => {
        // A transient storage failure must not poison every later segment.
        resolvedVoice = undefined;
        throw error;
      })),
      speed: effectiveSettings.nativeSpeed,
      format: audioFormat === 'opus' ? 'opus' : audioFormat === 'mp3' ? 'mp3' : 'wav',
      model: effectiveSettings.ttsModel,
      instructions: effectiveSettings.ttsInstructions,
      modelOptions: effectiveSettings.ttsModelOptions,
      language: effectiveSettings.language,
      provider: requestCreds.providerType,
      ...(effectiveSettings.voiceCustomization ? { voiceCustomization: effectiveSettings.voiceCustomization } : {}),
      apiKey: requestCreds.apiKey,
      baseUrl: requestCreds.baseUrl ?? undefined,
    };
    const runtime = { ...input.generationSettings, ttsUpstreamTimeoutMs: input.synthesisTimeoutMs };
    if (audioFormat !== 'mp3') {
      const { audio, words } = await generateTimedStandalonePlayback(speechRequest, audioFormat, signal, runtime);
      return { audioBuffer: audio, alignment: spokenAlignment(segment, words) };
    }
    const { audio, words } = await generateTimedTTS(speechRequest, signal, runtime);
    return { audioBuffer: audio, alignment: spokenAlignment(segment, words) };
  };

  type PendingAlignment = {
    segment: (typeof normalized)[number];
    audio: Buffer;
    audioKey: string;
    durationMs: number;
  };
  const persistSegmentMetadata = async (
    segment: (typeof normalized)[number],
    status: 'generating' | 'completed' | 'error',
    metadata: {
      audioKey: string;
      durationMs?: number | null;
      alignment?: Awaited<ReturnType<typeof computeAlignment>> | null;
      error?: unknown | null;
      leaseOwnerId?: string | null;
      updatedAt?: number;
    },
    guard: (current: TtsPlaybackSegmentMetadata | null) => boolean,
  ): Promise<boolean> => {
    if (input.cacheEpoch !== undefined && input.getCurrentCacheEpoch) {
      if (await input.getCurrentCacheEpoch() !== input.cacheEpoch) return false;
    }
    const updatedAt = metadata.updatedAt ?? Date.now();
    const write = playbackStorage.artifacts.putSegmentMetadata({
      schemaVersion: 1,
      ...(input.cacheEpoch === undefined ? {} : { cacheEpoch: input.cacheEpoch }),
      status,
      storageUserId: input.request.storageUserId,
      documentId: input.request.documentId,
      documentVersion: input.request.documentVersion,
      readerType: input.request.readerType,
      settingsHash: input.request.settingsHash,
      settingsJson: input.request.settingsJson,
      ordinal: segment.original.ordinal,
      segmentKey: segment.segmentKey,
      textLength: segment.text.length,
      audioKey: metadata.audioKey,
      audioFormat,
      durationMs: metadata.durationMs ?? null,
      alignment: metadata.alignment ?? null,
      error: metadata.error ?? null,
      leaseOwnerId: metadata.leaseOwnerId ?? null,
      leaseUpdatedAt: status === 'generating' ? updatedAt : null,
      leaseExpiresAt: status === 'generating' && metadata.leaseOwnerId
        ? updatedAt + generationLeaseDurationMs(input.synthesisTimeoutMs) : null,
      updatedAt,
    }, input.attempt, guard);
    return (await write) !== null;
  };

  const shouldContinueWrites = async (planOrdinal: number): Promise<boolean> => {
    if (input.signal?.aborted) return false;
    if (input.onBeforeSegment && await input.onBeforeSegment(planOrdinal) === 'stop') return false;
    if (input.cacheEpoch !== undefined && input.getCurrentCacheEpoch) {
      if (await input.getCurrentCacheEpoch() !== input.cacheEpoch) return false;
    }
    return true;
  };

  const leaseRun = {
    sessionId: input.request.sessionId,
    sessionInstanceId: input.sessionInstanceId,
    generationRunId: input.request.generationRunId ?? 'initial',
    attempt: input.attempt?.attempt,
  };
  const leaseOwnerId = JSON.stringify({
    sessionId: leaseRun.sessionId,
    sessionInstanceId: leaseRun.sessionInstanceId,
    generationExtent: input.request.generationExtent ?? 'window',
    generationRunId: leaseRun.generationRunId,
    attempt: leaseRun.attempt,
  });
  const minCacheEpoch = Math.max(0, Math.floor(Number(input.cacheEpoch ?? 0)));
  const freshSidecar = async (segment: (typeof normalized)[number]) => {
    const raw = await readSidecar(segment).catch(() => null);
    return raw && Math.max(0, Math.floor(Number(raw.cacheEpoch ?? 0))) >= minCacheEpoch ? raw : null;
  };
  const isFreshForeignLease = (
    sidecar: Awaited<ReturnType<typeof freshSidecar>>,
    audioKey: string,
    now = Date.now(),
  ): boolean => {
    if (!sidecar || sidecar.status !== 'generating' || sidecar.audioKey !== audioKey) return false;
    if (!sidecar.leaseOwnerId || sidecar.leaseOwnerId === leaseOwnerId) return false;
    // A seek, resume, or restart replaces the session's generation run; the
    // new run takes over its predecessor's in-flight segments immediately.
    if (leaseReclaimableByRun(sidecar.leaseOwnerId, leaseRun)) return false;
    if (typeof sidecar.leaseExpiresAt === 'number' && Number.isFinite(sidecar.leaseExpiresAt)) {
      return now < sidecar.leaseExpiresAt;
    }
    // A sidecar from before the worker could refresh its timeout has only a
    // timestamp. Give old writers their deployment timeout (and document floor).
    const leaseUpdatedAt = Number(sidecar.leaseUpdatedAt ?? sidecar.updatedAt ?? 0);
    const legacyTimeoutMs = Math.max(
      getComputeTimeoutConfig().ttsPlaybackSegmentTimeoutMs, DOCUMENT_SEGMENT_TIMEOUT_FLOOR_MS,
    );
    return Number.isFinite(leaseUpdatedAt) && now - leaseUpdatedAt < generationLeaseDurationMs(legacyTimeoutMs);
  };

  const matchesEpoch = (current: TtsPlaybackSegmentMetadata | null) =>
    Math.max(0, Math.floor(Number(current?.cacheEpoch ?? 0))) === minCacheEpoch;
  const ownsLease = (current: TtsPlaybackSegmentMetadata | null): boolean =>
    current?.status === 'generating' && current.leaseOwnerId === leaseOwnerId && matchesEpoch(current);

  // Keep synthesis audio-first, but do not postpone the first exact word
  // timing until the entire ahead window has been generated. A single ordered
  // alignment lane runs beside synthesis: the current segment becomes
  // playable immediately, its Whisper timing starts while the next segment is
  // synthesized, and only one alignment model invocation runs at a time.
  let alignmentQueue = Promise.resolve();
  let alignmentQueueStopped = false;
  const enqueueAlignment = (pendingResult: Promise<PendingAlignment | null>): void => {
    alignmentQueue = alignmentQueue.then(async () => {
      const pending = await pendingResult;
      if (!pending) return;
      if (alignmentQueueStopped) return;
      const planOrdinal = pending.segment.original.ordinal;
      if (!await shouldContinueWrites(planOrdinal)) {
        alignmentQueueStopped = true;
        return;
      }
      const existing = await freshSidecar(pending.segment);
      if (existing?.status !== 'completed' || existing.alignment) return;
      const alignment = await computeAlignment(pending.audio, pending.segment, pending.audioKey);
      if (!alignment) return;
      // Pausing or superseding the run stops alignment that has not started,
      // but finished timing describes audio that is already cached. Keep it, or
      // a reader who pauses right after the audio arrives would resume with no
      // word highlight until a new run aligns the same audio again. The
      // metadata write itself still refuses a cleared cache.
      const current = await freshSidecar(pending.segment);
      if (current?.status !== 'completed' || current.alignment || current.audioKey !== pending.audioKey) return;
      const written = await persistSegmentMetadata(pending.segment, 'completed', {
        audioKey: pending.audioKey,
        durationMs: pending.durationMs,
        alignment,
        updatedAt: Date.now(),
      }, (latest) => latest?.status === 'completed' && !latest.alignment
        && latest.audioKey === pending.audioKey && latest.updatedAt === current.updatedAt
        && matchesEpoch(latest)).catch(() => false);
      if (!written) return;
      // Emit another snapshot so a live client replaces provisional timing
      // without waiting for a new playback session.
      await input.onSegmentAligned?.(planOrdinal);
    });
  };

  const generateSegment = async (
    segment: (typeof normalized)[number],
  ): Promise<PendingAlignment | null> => {
    if (stopScheduling || input.signal?.aborted) return null;
    const planOrdinal = segment.original.ordinal;
    // Speech-only filtering can turn a nonempty source segment into intentional
    // silence. Existing silence errors keep the ordinary terminal behavior.
    const retiredSpeech = Boolean(segment.text.trim())
      && isRetiredOpenAiSpeech(requestCreds.providerType, requestCreds.baseUrl);
    if (input.onBeforeSegment && await input.onBeforeSegment(planOrdinal) === 'stop') {
      stopScheduling = true;
      return null;
    }
    const audioKey = buildTtsPlaybackSegmentAudioKey({
      storagePrefix: input.s3Prefix,
      namespace: null,
      userId: input.request.storageUserId,
      documentId: input.request.documentId,
      documentVersion: input.request.documentVersion,
      settingsHash: input.request.settingsHash,
      audioContentHash: segment.audioContentHash,
      audioFormat,
    });

    const waitForForeignOwner = async (
      initial: TtsPlaybackSegmentMetadata | null,
      reread = () => freshSidecar(segment),
    ) => {
      let current = initial;
      while (isFreshForeignLease(current, audioKey)) {
        if (!await shouldContinueWrites(planOrdinal)) {
          stopScheduling = true;
          return { stopped: true, current: null } as const;
        }
        await sleep(1_000);
        current = await reread();
      }
      return { stopped: false, current } as const;
    };
    let existing = await freshSidecar(segment);
    const audioExists = await input.audioObjectExists(audioKey).catch(() => false);
    if (audioExists) {
      // The owner uploads audio before publishing its sidecar. While its lease
      // is still live, wait for that publication rather than spending a job retry.
      const pending = await waitForForeignOwner(existing);
      if (pending.stopped) return null;
      existing = pending.current;
      if (!await shouldContinueWrites(planOrdinal)) {
        stopScheduling = true;
        return null;
      }
      let durationMs = existing?.status === 'completed' ? existing.durationMs : null;
      const alignment = existing?.alignment ?? null;
      const needsRebuild = existing?.status !== 'completed' || durationMs == null
        || (input.request.generationExtent !== 'document' && !alignment);
      let storedAudio: Buffer | null = null;
      if (needsRebuild && input.readAudioObject) {
        try {
          storedAudio = await input.readAudioObject(audioKey);
          if (durationMs == null) durationMs = await durationOf(storedAudio);
        } catch {
          // A future generation pass retries this best-effort sidecar self-heal.
        }
      }
      if (needsRebuild && await shouldContinueWrites(planOrdinal)) {
        const repaired = await persistSegmentMetadata(segment, 'completed', {
          audioKey,
          durationMs: Math.max(1, Number(durationMs ?? 1000)),
          alignment,
          updatedAt: Date.now(),
        }, (current) => Number(current?.cacheEpoch ?? 0) < minCacheEpoch
          || (matchesEpoch(current) && !isFreshForeignLease(current, audioKey)
            && current?.updatedAt === existing?.updatedAt && current?.status === existing?.status)).catch(() => false);
        if (!repaired) {
          const winner = await waitForForeignOwner(await freshSidecar(segment));
          if (winner.stopped) return null;
          const { current } = winner;
          if (current?.status !== 'completed' || current.audioKey !== audioKey) {
            if (!await shouldContinueWrites(planOrdinal)) return null;
            throw new SegmentPublicationError(new Error('Cached audio is missing its playback metadata'));
          }
        }
      }
      await input.onSegmentCompleted?.(planOrdinal);
      if (!alignment && storedAudio) {
        return {
          segment,
          audio: storedAudio,
          audioKey,
          durationMs: Math.max(1, Number(durationMs ?? 1000)),
        };
      }
      return null;
    }

    if (existing?.status === 'error' && !input.retryErroredSegments && !retiredSpeech) {
      await input.onSegmentErrored?.(planOrdinal);
      return null;
    }

    if (isFreshForeignLease(existing, audioKey)) {
      const pending = await waitForForeignOwner(existing);
      if (pending.stopped) return null;
      existing = pending.current;
      if (existing?.status === 'completed') {
        await input.onSegmentCompleted?.(planOrdinal);
        return null;
      }
      if (existing?.status === 'error' && !retiredSpeech) {
        await input.onSegmentErrored?.(planOrdinal);
        return null;
      }
    }

    if (!await shouldContinueWrites(planOrdinal)) {
      stopScheduling = true;
      return null;
    }
    // Existing audio above remains playable/exportable, including its
    // metadata repair. An unavailable provider must not consume quota,
    // acquire a lease or persist silence at a missing narration segment.
    if (retiredSpeech) {
      // Live readers can still play the cached islands (including a seek past
      // an earlier gap). Document generation must fail if any audio is absent.
      if (input.request.generationExtent === 'document' || !input.onRetiredProviderGap) {
        assertSpeechProviderAvailable(requestCreds.providerType, requestCreds.baseUrl);
      }
      input.onRetiredProviderGap?.();
      return null;
    }
    const usage: { allowed: boolean; storageLimit?: string } = segment.text.trim() ? await (input.consumeUsage ?? (async () => ({ allowed: true })))({
      action: 'tts_synthesis',
      sessionId: input.request.sessionId,
      userId: input.request.userId,
      eventKey: [
        'tts_synthesis:v1',
        input.request.storageUserId,
        String(minCacheEpoch),
        segment.audioContentHash,
      ].join(':'),
      characters: segment.text.length,
    }, input.signal) : { allowed: true };
    if (!usage.allowed) {
      await input.onUsageDenied?.(usage.storageLimit);
      stopScheduling = true;
      return null;
    }
    const completedWithoutAudio = existing?.status === 'completed' ? existing : null;
    const isMissingAudioRecord = (current: TtsPlaybackSegmentMetadata) =>
      completedWithoutAudio != null && current.updatedAt === completedWithoutAudio.updatedAt
        && current.audioKey === completedWithoutAudio.audioKey;
    const mayClaim = (current: TtsPlaybackSegmentMetadata | null) => {
      const epoch = Number(current?.cacheEpoch ?? 0);
      if (epoch !== minCacheEpoch) return epoch < minCacheEpoch;
      return !isFreshForeignLease(current, audioKey)
        && (current?.status !== 'completed' || isMissingAudioRecord(current))
        && (current?.status !== 'error' || !!input.retryErroredSegments);
    };
    while (!await persistSegmentMetadata(segment, 'generating', { audioKey, leaseOwnerId }, mayClaim)) {
      if (!await shouldContinueWrites(planOrdinal)) return null;
      existing = await freshSidecar(segment);
      if (Number(existing?.cacheEpoch ?? 0) > minCacheEpoch) return null;
      if (existing?.status === 'completed' && !isMissingAudioRecord(existing)) {
        await input.onSegmentCompleted?.(planOrdinal);
        return null;
      }
      if (existing?.status === 'error' && !input.retryErroredSegments && !retiredSpeech) {
        await input.onSegmentErrored?.(planOrdinal);
        return null;
      }
      await sleep(1_000);
    }

    // Capacity waits and retries can outlive one attempt. Keep the lease alive
    // while work is pending, and stop the heartbeat before any terminal write.
    const leaseLost = new AbortController();
    const workSignal = input.signal ? AbortSignal.any([input.signal, leaseLost.signal]) : leaseLost.signal;
    let renewing: Promise<void> | null = null;
    const heartbeat = setInterval(() => {
      if (renewing || workSignal.aborted) return;
      renewing = persistSegmentMetadata(segment, 'generating', { audioKey, leaseOwnerId }, ownsLease)
        .then((written) => { if (!written) leaseLost.abort(); })
        .catch(() => undefined)
        .finally(() => { renewing = null; });
    }, Math.floor(GENERATION_LEASE_MIN_MS / 3));
    heartbeat.unref?.();
    const stopHeartbeat = async () => {
      clearInterval(heartbeat);
      await renewing;
    };
    const readOwnership = () => readSidecar(segment, true)
      .catch((error) => { throw new SegmentPublicationError(error); });
    const adoptWinnerOrRetry = async (): Promise<null> => {
      if (!await shouldContinueWrites(planOrdinal)) return null;
      const pending = await waitForForeignOwner(await readOwnership(), readOwnership);
      if (pending.stopped) return null;
      const winner = pending.current;
      if (winner?.status === 'completed' && matchesEpoch(winner) && winner.audioKey === audioKey) {
        await input.onSegmentCompleted?.(planOrdinal);
        return null;
      }
      // Do not let a job with an unsettled segment report success. A retry
      // will adopt the winner's audio or reclaim the lease once it expires.
      throw new SegmentPublicationError(new Error('Playback segment lease changed before publication'));
    };
    let leaseSettled = false;
    try {
      let lastError: unknown = null;
      let lastErrorInfo: SegmentErrorInfo | null = null;
      let completed = false;
      let completedAlignment: PendingAlignment | null = null;
      let attempt = 0;
      while (true) {
        attempt += 1;
        // Aborts this request if its provider slot lease is lost to another
        // worker; the segment then waits for a slot again.
        const slotLost = new AbortController();
        try {
          const releaseProvider = input.acquireProviderCapacity && segment.text.trim()
            ? await input.acquireProviderCapacity({
              providerRef: effectiveProviderRef,
              characters: segment.text.length,
              signal: workSignal,
              onLost: () => slotLost.abort(new Error('TTS provider capacity lease was lost')),
            })
            : async () => undefined;
          let audioBuffer: Buffer;
          let alignment: SegmentAlignment | null = null;
          try {
            ({ audioBuffer, alignment } = await withAbortableTimeout(
              (signal) => synthesize(segment, signal),
              input.synthesisTimeoutMs,
              'tts playback segment synthesis',
              AbortSignal.any([workSignal, slotLost.signal]),
            ));
          } finally {
            await releaseProvider().catch(() => undefined);
          }
          if (!await shouldContinueWrites(planOrdinal)) return null;
          if (leaseLost.signal.aborted || !ownsLease(await readOwnership())) return await adoptWinnerOrRetry();
          let uploaded = false;
          try {
            await input.putAudioObject(audioKey, audioBuffer, audioFormat);
            uploaded = true;
          } catch (error) {
            if (!input.attempt || !input.readAudioObject || !isPreconditionFailed(error)) throw error;
            if (!await shouldContinueWrites(planOrdinal)) return null;
            audioBuffer = await input.readAudioObject(audioKey).catch((cause) => { throw new SegmentPublicationError(cause); });
            alignment = null;
          }
          if (!await shouldContinueWrites(planOrdinal)) {
            // The key is content-addressed, so a successor run writes and
            // adopts this same key; deleting it could remove audio the
            // successor already published. Only a cleared cache discards it.
            if (uploaded && input.cacheEpoch !== undefined && input.getCurrentCacheEpoch
              && await input.getCurrentCacheEpoch().catch(() => input.cacheEpoch) !== input.cacheEpoch) {
              await input.deleteAudioObject?.(audioKey).catch(() => undefined);
            }
            return null;
          }
          const durationMs = await durationOf(audioBuffer);
          if (!await shouldContinueWrites(planOrdinal)) return null;
          await stopHeartbeat();
          leaseSettled = await persistSegmentMetadata(segment, 'completed', {
            audioKey,
            durationMs,
            alignment,
            updatedAt: Date.now(),
          }, ownsLease).catch((error) => { throw new SegmentPublicationError(error); });
          if (!leaseSettled) return await adoptWinnerOrRetry();
          // Audio that came with its timings needs no Whisper pass.
          completedAlignment = alignment ? null : {
            segment,
            audio: audioBuffer,
            audioKey,
            durationMs: Math.max(1, durationMs),
          };
          completed = true;
          break;
        } catch (error) {
          if (input.signal?.aborted) return null;
          if (error instanceof SegmentPublicationError || (input.attempt && isPreconditionFailed(error))) throw error;
          if (leaseLost.signal.aborted) return await adoptWinnerOrRetry();
          if (error instanceof ProviderCapacityWaitTimeoutError || slotLost.signal.aborted) {
            // Saturated shared capacity is back-pressure, not a failed segment.
            // Keep waiting while this run still owns the segment.
            attempt -= 1;
            if (!await shouldContinueWrites(planOrdinal)) {
              stopScheduling = true;
              return null;
            }
            continue;
          }
          lastError = error;
          const classified = classifySegmentError(error);
          lastErrorInfo = classified.info;
          const rateLimited = classified.info.code === 'UPSTREAM_RATE_LIMIT';
          if (rateLimited) {
            await input.coolDownProviderCapacity?.(
              effectiveProviderRef,
              classified.info.retryAfterSeconds ?? 60,
            ).catch(() => undefined);
          }
          const maxAttempts = rateLimited ? SEGMENT_RATE_LIMIT_MAX_ATTEMPTS : SEGMENT_MAX_ATTEMPTS;
          if (!classified.retryable || attempt >= maxAttempts) break;
          if (!await shouldContinueWrites(planOrdinal)) {
            stopScheduling = true;
            return null;
          }
          // Enabled provider limits also hold the next attempt until a 429
          // cooldown expires; this backoff covers disabled limits and transient
          // failures such as a restarting local TTS server.
          await sleep(SEGMENT_RETRY_BACKOFF_MS * attempt);
        }
      }

      if (completed) {
        await input.onSegmentCompleted?.(planOrdinal);
        return completedAlignment;
      }
      if (!await shouldContinueWrites(planOrdinal)) {
        stopScheduling = true;
        return null;
      }
      await stopHeartbeat();
      leaseSettled = await persistSegmentMetadata(segment, 'error', {
        audioKey,
        error: lastErrorInfo ?? { message: lastError instanceof Error ? lastError.message : String(lastError) },
        updatedAt: Date.now(),
      }, ownsLease);
      if (!leaseSettled) return await adoptWinnerOrRetry();
      await input.onSegmentErrored?.(planOrdinal);
      const position = runPosition.get(segment)!;
      failedPositions.add(position);
      if (failureStreakReached(position)) {
        const status = lastErrorInfo?.upstreamStatus;
        throw new TtsProviderFailedError(
          status !== undefined && status < 500 ? 'PROVIDER_REJECTED' : 'PROVIDER_UNAVAILABLE',
          lastErrorInfo?.message ?? (lastError instanceof Error ? lastError.message : String(lastError)),
        );
      }
      return null;
    } finally {
      await stopHeartbeat();
      if (!leaseSettled) await persistSegmentMetadata(segment, 'generating', {
        audioKey, leaseOwnerId: null, updatedAt: 0,
      }, ownsLease).catch(() => undefined);
    }
  };

  const inFlight = new Set<Promise<void>>();
  let generationError: unknown;
  let hasGenerationError = false;
  for (const segment of normalized) {
    if (stopScheduling || input.signal?.aborted) break;
    while (inFlight.size >= synthesisPipelineDepth) {
      await Promise.race(inFlight);
      if (stopScheduling || input.signal?.aborted) break;
    }
    if (stopScheduling || input.signal?.aborted) break;
    if (await input.shouldYieldSlot?.(segment.original.ordinal)) {
      // No provider request may run while another job holds the slot.
      await Promise.all(inFlight);
      if (stopScheduling || input.signal?.aborted) break;
      try {
        // The listener may have caught up while those requests finished.
        if (await input.shouldYieldSlot?.(segment.original.ordinal)) await input.yieldSlot?.();
      } catch (error) {
        generationError = error;
        hasGenerationError = true;
        break;
      }
      if (input.signal?.aborted) break;
    }
    const generation = generateSegment(segment);
    // Register alignment in plan order immediately. The lane waits for each
    // segment's result, so a faster later request cannot steal word-timing
    // priority from the segment the listener reaches first.
    // Audiobook construction consumes audio, not word timing. Live playback
    // owns alignment and backfills it when these cached segments are played.
    if (input.request.generationExtent !== 'document') enqueueAlignment(generation.catch(() => null));
    let tracked: Promise<void>;
    tracked = generation
      .then(() => undefined)
      .catch((error) => {
        stopScheduling = true;
        if (!hasGenerationError) generationError = error;
        hasGenerationError = true;
      })
      .finally(() => inFlight.delete(tracked));
    inFlight.add(tracked);
  }
  await Promise.all(inFlight);
  if (hasGenerationError) {
    alignmentQueueStopped = true;
    await alignmentQueue.catch(() => undefined);
    throw generationError;
  }

  // Audio production and best-effort exact alignment have different urgency.
  // Tell the session controller that synthesis has reached its current boundary
  // before waiting for the ordered alignment lane to drain, so an active reader
  // can refill without being blocked by cold or CPU-constrained Whisper work.
  await input.onSynthesisSettled?.();

  // Keep the job alive until queued best-effort timing has either completed or
  // observed that this playback run was paused/superseded.
  await alignmentQueue;
}
