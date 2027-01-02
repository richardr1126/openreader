import { DOCUMENT_SEGMENT_TIMEOUT_FLOOR_MS, livePlaybackSynthesisFallbackMs } from '../../infrastructure/config';
import type { TtsPlaybackJobRequest, TtsPlaybackJobResult, TtsPlaybackProgress } from '../../operations/contracts';
import type { JobExecution } from '../../operations/types';
import {
  DEFAULT_TTS_PLAYBACK_AHEAD_WINDOW,
  generationFloorForCursor,
} from '../../playback/generation-window';
import type { JobHandlerContext } from '../context';
import { createModelDownloadProgressReporter } from '../model-download-progress';
import { toErrorMessage } from '../../infrastructure/errors';
import { resolveAndPersistTtsPlaybackPlan } from './plan';
import { generateExplicitTtsPlaybackSegments } from './segment-generation';
import { ttsPlaybackRequestSchema } from './schemas';
import { consumeTtsSynthesisUsage } from '../compute-limit-broker';
import { createDocumentAudioReporter } from '../../storage/audio-usage';

// A live run this many segments past the playhead lets waiting listeners go
// first. It rejoins the queue: a stale cursor can be a suspended page that is
// still playing, so background generation must continue.
const YIELD_BUFFER_SEGMENTS = 12;
const CURSOR_STALE_MS = 15_000;
// Whole-document exports are throughput-bound, not latency-bound: a slow
// (for example CPU-only) provider must not turn long segments into silence
// just because live playback wants a tight per-segment timeout.

function playbackSectionKey(locator: unknown, readerType: 'pdf' | 'epub' | 'html'): string | null {
  if (!locator || typeof locator !== 'object') return null;
  const rec = locator as Record<string, unknown>;
  if (readerType === 'pdf' && Number.isFinite(Number(rec.page))) return `p${Math.floor(Number(rec.page))}`;
  if (readerType === 'epub' && Number.isFinite(Number(rec.spineIndex))) return `s${Math.floor(Number(rec.spineIndex))}`;
  return null;
}

export function requestedPlaybackSegmentFailed(input: {
  generationRunIsCurrent: boolean;
  requiredOrdinal: number;
  completedOrdinals: ReadonlySet<number>;
  erroredOrdinals: ReadonlySet<number>;
}): boolean {
  // A failed sentence plays as silence, so the run fails only when the
  // requested position produced no audio at all: nothing at or after it completed.
  if (!input.generationRunIsCurrent || !input.erroredOrdinals.has(input.requiredOrdinal)) return false;
  for (const ordinal of input.completedOrdinals) {
    if (ordinal >= input.requiredOrdinal) return false;
  }
  return true;
}

export function playbackGenerationCancellationExpected(input: {
  generationExtent: 'window' | 'document';
  generationRunId: string | null;
  session: {
    generationRunId?: string | null;
    playbackActive?: boolean;
  } | null;
}): boolean {
  return !input.session
    || (input.session.generationRunId ?? null) !== input.generationRunId
    || (input.generationExtent !== 'document' && input.session.playbackActive === false);
}

export function createTtsPlaybackHandler(input: JobHandlerContext) {
  return async function runTtsPlayback(
    payload: TtsPlaybackJobRequest,
    queueWaitMs: number,
    hooks?: Partial<JobExecution<TtsPlaybackProgress>>,
  ): Promise<TtsPlaybackJobResult> {
    const parsed = ttsPlaybackRequestSchema.parse(payload);
    const startedAt = Date.now();
    if (!input.playbackStorage) throw new Error('TTS playback storage is required');
    const playbackStorage = input.playbackStorage;
    const kvSession = await playbackStorage.sessions.getSession(parsed.sessionId);
    if (!kvSession) throw new Error('TTS playback session no longer exists');
    const generationRunId = parsed.generationRunId ?? null;
    const { sessionInstanceId } = kvSession;
    const delivery = hooks?.opId && hooks.attempt !== undefined ? { opId: hooks.opId, attempt: hooks.attempt } : undefined;
    if ((kvSession.generationRunId ?? null) !== generationRunId) {
      return {
        sessionId: parsed.sessionId,
        planObjectKey: parsed.planObjectKey,
        timing: { queueWaitMs, computeMs: Date.now() - startedAt },
      };
    }
    if (kvSession.status === 'succeeded' && delivery && delivery.opId === kvSession.generationDelivery?.opId) {
      return {
        sessionId: parsed.sessionId,
        planObjectKey: kvSession.planObjectKey ?? parsed.planObjectKey,
        timing: { queueWaitMs, computeMs: Date.now() - startedAt },
      };
    }
    if (kvSession.status === 'canceled') {
      return {
        sessionId: parsed.sessionId,
        planObjectKey: parsed.planObjectKey,
        timing: { queueWaitMs, computeMs: Date.now() - startedAt },
      };
    }
    if (kvSession.status !== 'queued' && kvSession.status !== 'running') {
      throw new Error(kvSession.lastError || `TTS playback session is ${kvSession.status}`);
    }
    if (parsed.generationExtent !== 'document' && kvSession.playbackActive === false) {
      return {
        sessionId: parsed.sessionId,
        planObjectKey: parsed.planObjectKey,
        timing: { queueWaitMs, computeMs: Date.now() - startedAt },
      };
    }
    const audioUsage = createDocumentAudioReporter({ ...input, storageUserId: parsed.storageUserId, documentId: parsed.documentId });
    const patchSession = async (patch: Parameters<typeof playbackStorage.sessions.patchSessionIfGenerationRun>[2], claim = false) => {
      if (!delivery) return playbackStorage.sessions.patchSessionIfGenerationRun(parsed.sessionId, generationRunId, patch);
      await hooks?.assertActive?.();
      return playbackStorage.sessions.patchSessionIfGenerationRun(
        parsed.sessionId, generationRunId, patch, sessionInstanceId, { ...delivery, claim },
      );
    };
    try {
      const attempt = delivery && hooks?.signal && hooks.assertActive && hooks.operationKey
        ? { ...delivery, signal: hooks.signal, assertActive: hooks.assertActive, operationKey: hooks.operationKey }
        : undefined;
      const { planObjectKey, plannedSegments, startOrdinal } = await resolveAndPersistTtsPlaybackPlan({
        request: parsed,
        storage: input.storage,
        s3Prefix: input.s3Prefix,
        requireStartOrdinal: true,
        attempt,
      });
      const currentSession = await playbackStorage.sessions.getSession(parsed.sessionId);
      if (
        !currentSession
        || (currentSession.generationRunId ?? null) !== generationRunId
        || (parsed.generationExtent !== 'document' && currentSession.playbackActive === false)
      ) {
        return {
          sessionId: parsed.sessionId,
          planObjectKey,
          timing: { queueWaitMs, computeMs: Date.now() - startedAt },
        };
      }
      const isContinuationRun = Boolean(parsed.generationRunId) || (delivery?.attempt ?? 1) > 1;
      const sessionCursorOrdinal = Math.max(0, Math.floor(Number(currentSession.cursorOrdinal ?? startOrdinal)));
      const sessionCursorUpdatedAt = currentSession.cursorUpdatedAt == null ? null : Number(currentSession.cursorUpdatedAt);
      const markedRunning = await patchSession(
        {
          ...(delivery ? { generationDelivery: delivery, workerOpId: delivery.opId } : {}),
          status: 'running',
          planObjectKey,
          generationStartOrdinal: isContinuationRun
            ? Math.max(0, Math.floor(Number(currentSession.generationStartOrdinal ?? startOrdinal)))
            : startOrdinal,
          cursorOrdinal: isContinuationRun ? sessionCursorOrdinal : startOrdinal,
          cursorUpdatedAt: isContinuationRun ? sessionCursorUpdatedAt : Date.now(),
          lastError: null,
        },
        true,
      );
      if (!markedRunning) {
        return {
          sessionId: parsed.sessionId,
          planObjectKey,
          timing: { queueWaitMs, computeMs: Date.now() - startedAt },
        };
      }

      const lastOrdinal = plannedSegments.reduce((max, segment) => Math.max(max, segment.ordinal), -1);
      const aheadWindow = parsed.aheadWindow ?? DEFAULT_TTS_PLAYBACK_AHEAD_WINDOW;
      const backgroundExtent = parsed.backgroundExtent ?? 'section';
      const forceDocumentExtent = parsed.generationExtent === 'document';
      const retryErroredSegments = forceDocumentExtent && parsed.retryErroredSegments === true;
      const readCurrentCacheEpoch = async () => playbackStorage.artifacts.getScopeEpoch({
        storageUserId: parsed.storageUserId,
        documentId: parsed.documentId,
        documentVersion: parsed.documentVersion,
        settingsHash: parsed.settingsHash,
      });
      const cacheEpoch = await readCurrentCacheEpoch();
      const completedOrdinals = new Set<number>();
      const alignedOrdinals = new Set<number>();
      const erroredOrdinals = new Set<number>();
      const plannedOrdinals = new Set(plannedSegments.map((segment) => segment.ordinal));
      const verificationStartedAt = Date.now();
      if (forceDocumentExtent) await hooks?.onProgress?.({
        completedThroughOrdinal: -1, completedCount: 0, skippedCount: 0,
        plannedCount: plannedSegments.length, phase: 'checking_cache',
      });
      // Export needs whole-document settlement. Interactive playback checks
      // each segment as the ordered generator reaches it; a catalogue scan of
      // unrelated cached chapters must not delay its first synthesis/alignment.
      const cachedOrdinals = forceDocumentExtent ? (await playbackStorage.artifacts.listSegmentOrdinals(parsed).catch((error) => {
        input.logger?.warn({
          sessionId: parsed.sessionId,
          error: toErrorMessage(error),
        }, 'tts.playback.cache_catalogue_read_failed');
        return [];
      }))
        .filter((ordinal) => plannedOrdinals.has(ordinal)) : [];
      for (let index = 0; index < cachedOrdinals.length; index += 32) {
        if (forceDocumentExtent) {
          const observed = await playbackStorage.sessions.getSession(parsed.sessionId);
          if (!observed || (observed.generationRunId ?? null) !== generationRunId
            || (observed.status !== 'queued' && observed.status !== 'running')) {
            return { sessionId: parsed.sessionId, planObjectKey,
              timing: { queueWaitMs, computeMs: Date.now() - startedAt } };
          }
        }
        const sidecars = await Promise.all(cachedOrdinals.slice(index, index + 32).map((ordinal) =>
          playbackStorage.artifacts.readSegmentMetadata({
            storageUserId: parsed.storageUserId,
            documentId: parsed.documentId,
            documentVersion: parsed.documentVersion,
            settingsHash: parsed.settingsHash,
            ordinal,
          }).catch(() => null)));
        await Promise.all(sidecars.map(async (sidecar) => {
          if (!sidecar) return;
          if (Math.max(0, Math.floor(Number(sidecar.cacheEpoch ?? 0))) < cacheEpoch) return;
          if (sidecar.status === 'completed' && sidecar.audioKey) {
            // An unverifiable source is left for generateSegment to recheck;
            // one transient HEAD failure must not fail the whole document run.
            if (forceDocumentExtent && (sidecar.durationMs == null
              || !await input.storage.objectExists(sidecar.audioKey).catch(() => false))) return;
            completedOrdinals.add(sidecar.ordinal);
          } else if (sidecar.status === 'error' && !retryErroredSegments) {
            erroredOrdinals.add(sidecar.ordinal);
          }
        }));
      }
      if (forceDocumentExtent) input.logger?.info?.({
        sessionId: parsed.sessionId, durationMs: Date.now() - verificationStartedAt,
        cachedSegments: completedOrdinals.size, plannedSegments: plannedSegments.length,
      }, 'tts.export.cache_verified');

      const sectionByOrdinal = new Map<number, string | null>();
      for (const segment of plannedSegments) {
        sectionByOrdinal.set(segment.ordinal, playbackSectionKey(segment.locator, parsed.readerType));
      }
      const orderedOrdinals = plannedSegments.map((segment) => segment.ordinal).sort((a, b) => a - b);
      const backgroundTargetFor = (cursorOrdinal: number): number => {
        if (backgroundExtent === 'document') return lastOrdinal;
        const section = sectionByOrdinal.get(cursorOrdinal) ?? null;
        if (section == null) return lastOrdinal;
        let target = cursorOrdinal;
        for (const ordinal of orderedOrdinals) {
          if (ordinal >= cursorOrdinal && (sectionByOrdinal.get(ordinal) ?? null) === section) target = ordinal;
        }
        return target;
      };

      let stoppedEarly = false;
      let usageLimited = false;
      let retiredProviderGap = false;
      let usageLimitCode = 'COMPUTE_USAGE_LIMIT_REACHED';
      const satisfaction: {
        value: { fromOrdinal: number; throughOrdinal: number } | null;
      } = { value: null };
      const persistSatisfiedWindowIfCurrent = async (): Promise<void> => {
        const satisfiedWindow = satisfaction.value;
        if (!satisfiedWindow) return;
        await patchSession({
          generationSatisfiedFromOrdinal: satisfiedWindow.fromOrdinal,
          generationSatisfiedThroughOrdinal: satisfiedWindow.throughOrdinal,
        });
      };
      let lastCompletedThrough = completedOrdinals.size > 0 ? Math.max(...completedOrdinals) : -1;
      // A model download (Kokoro before synthesis, Whisper while segments
      // align) runs alongside generation. The operation keeps one progress
      // record, so every snapshot carries the download until it completes;
      // otherwise segment progress would hide it between checkpoints.
      let modelDownload: Pick<TtsPlaybackProgress, 'downloadedBytes' | 'totalBytes' | 'modelComponents'> | null = null;
      const emitProgress = async (): Promise<void> => {
        await hooks?.onProgress?.({
          completedThroughOrdinal: lastCompletedThrough,
          completedCount: completedOrdinals.size,
          skippedCount: erroredOrdinals.size,
          plannedCount: plannedSegments.length,
          alignedCount: alignedOrdinals.size,
          phase: modelDownload ? 'downloading_model' : 'generating',
          ...modelDownload,
          ...(retiredProviderGap ? { stopReason: 'provider_retired' as const }
            : usageLimited ? { stopReason: 'usage_limit' as const } : {}),
        });
      };
      await emitProgress();

      const onBeforeSegment = async (planOrdinal: number): Promise<'continue' | 'stop'> => {
        hooks?.signal?.throwIfAborted();
        const kvCursor = await playbackStorage.sessions.getSession(parsed.sessionId).catch(() => null);
        const cursor = kvCursor ? {
          status: kvCursor.status,
          playbackActive: kvCursor.playbackActive,
          generationRunId: kvCursor.generationRunId ?? null,
          cursorOrdinal: Math.max(0, Math.floor(Number(kvCursor.cursorOrdinal ?? 0))),
          cursorUpdatedAt: kvCursor.cursorUpdatedAt == null ? null : Number(kvCursor.cursorUpdatedAt),
          expiresAt: Number(kvCursor.expiresAt),
        } : null;
        if (
          !cursor
          || (cursor.status !== 'queued' && cursor.status !== 'running')
          || cursor.generationRunId !== generationRunId
          || (delivery && (kvCursor?.generationDelivery?.opId !== delivery.opId
            || kvCursor.generationDelivery.attempt !== delivery.attempt))
        ) {
          stoppedEarly = true;
          return 'stop';
        }
        // Session expiry bounds live playback windows. A whole-document export
        // routinely runs longer than that TTL; it ends only when it finishes
        // or is stopped/superseded through its status or run id.
        if (forceDocumentExtent) return 'continue';
        if (Date.now() > cursor.expiresAt) {
          stoppedEarly = true;
          return 'stop';
        }
        if (cursor.playbackActive === false) {
          stoppedEarly = true;
          return 'stop';
        }
        if (planOrdinal < generationFloorForCursor(cursor.cursorOrdinal)) {
          stoppedEarly = true;
          return 'stop';
        }
        const fresh = cursor.cursorUpdatedAt != null && Date.now() - cursor.cursorUpdatedAt <= CURSOR_STALE_MS;
        if (fresh) {
          if (planOrdinal <= cursor.cursorOrdinal + aheadWindow) return 'continue';
          satisfaction.value = {
            fromOrdinal: generationFloorForCursor(cursor.cursorOrdinal),
            throughOrdinal: cursor.cursorOrdinal + aheadWindow,
          };
          stoppedEarly = true;
          return 'stop';
        }
        const backgroundTarget = backgroundTargetFor(cursor.cursorOrdinal);
        if (planOrdinal <= backgroundTarget) return 'continue';
        satisfaction.value = {
          fromOrdinal: generationFloorForCursor(cursor.cursorOrdinal),
          throughOrdinal: backgroundTarget,
        };
        stoppedEarly = true;
        return 'stop';
      };
      const onSegmentCompleted = async (planOrdinal: number): Promise<void> => {
        void audioUsage.measure();
        completedOrdinals.add(planOrdinal);
        if (planOrdinal > lastCompletedThrough) lastCompletedThrough = planOrdinal;
        await emitProgress();
      };
      const onSegmentAligned = async (planOrdinal: number): Promise<void> => {
        alignedOrdinals.add(planOrdinal);
        await emitProgress();
      };
      const generationFloor = generationFloorForCursor(isContinuationRun ? sessionCursorOrdinal : startOrdinal);
      const requiredPlaybackOrdinal = isContinuationRun ? sessionCursorOrdinal : startOrdinal;
      const generationSegments = forceDocumentExtent
        ? plannedSegments.filter((segment) => !completedOrdinals.has(segment.ordinal)
          && !erroredOrdinals.has(segment.ordinal))
        : plannedSegments.filter((segment) => segment.ordinal >= generationFloor);
      const generationController = new AbortController();
      const generationSignal = hooks?.signal ? AbortSignal.any([hooks.signal, generationController.signal]) : generationController.signal;
      const stopWatchingGeneration = forceDocumentExtent
        ? () => undefined
        : await playbackStorage.sessions.watchGenerationInvalidation(
          parsed.sessionId,
          generationRunId,
          () => generationController.abort(new Error('Playback generation was superseded or paused')),
        ).catch(() => () => undefined);
      try {
        const generation = input.getGenerationSettings?.();
        await generateExplicitTtsPlaybackSegments({
          request: parsed,
          sessionInstanceId,
          s3Prefix: input.s3Prefix,
          segments: generationSegments,
          sourceSegments: plannedSegments,
          putAudioObject: (key, body, format) => input.storage.putObject(key, body,
            format === 'flac' ? 'audio/flac' : format === 'wav' ? 'audio/wav'
              : format === 'opus' ? 'audio/ogg' : 'audio/mpeg', generationSignal, attempt ? null : undefined),
          deleteAudioObject: input.storage.deleteObject,
          audioObjectExists: input.storage.objectExists,
          playbackStorage,
          readAudioObject: async (key) => Buffer.from(await input.storage.readObject(key)),
          cacheEpoch,
          getCurrentCacheEpoch: readCurrentCacheEpoch,
          synthesisTimeoutMs: generation?.ttsUpstreamTimeoutMs ?? (forceDocumentExtent
            ? Math.max(input.ttsPlaybackSegmentTimeoutMs, DOCUMENT_SEGMENT_TIMEOUT_FLOOR_MS)
            : livePlaybackSynthesisFallbackMs(input.ttsPlaybackSegmentTimeoutMs)),
          generationSettings: generation,
          whisperTimeoutMs: input.whisperTimeoutMs,
          signal: generationSignal,
          attempt,
          retryErroredSegments,
          onBeforeSegment,
          shouldYieldSlot: forceDocumentExtent || !hooks?.slot ? undefined : async (planOrdinal) => {
            if (!hooks.slot?.isContended()) return false;
            const session = await playbackStorage.sessions.getSession(parsed.sessionId).catch(() => null);
            return Boolean(session) && planOrdinal >= Number(session?.cursorOrdinal ?? 0) + YIELD_BUFFER_SEGMENTS;
          },
          yieldSlot: async () => hooks?.slot?.yieldIfContended(generationSignal),
          onSynthesisSettled: async () => {
            await persistSatisfiedWindowIfCurrent();
            // Cache discovery has settled. Publish the stop boundary before a
            // cold alignment model can delay playback of the cached prefix.
            if (retiredProviderGap) {
              await patchSession({ lastError: 'OPENAI_SPEECH_RETIRED', stopReason: 'provider_retired' });
              await emitProgress();
            }
            // Alignment has its own lane; draining it must not hold up listeners.
            if (!forceDocumentExtent) hooks?.slot?.release();
          },
          onSegmentCompleted,
          onSegmentAligned,
          onSegmentErrored: async (planOrdinal) => {
            erroredOrdinals.add(planOrdinal);
            if (planOrdinal > lastCompletedThrough) lastCompletedThrough = planOrdinal;
            await emitProgress();
          },
          onRetiredProviderGap: () => { retiredProviderGap = true; },
          onUsageDenied: async (storageLimit) => {
            usageLimitCode = storageLimit ?? 'COMPUTE_USAGE_LIMIT_REACHED';
            usageLimited = true;
            stoppedEarly = true;
            await emitProgress();
          },
          consumeUsage: consumeTtsSynthesisUsage,
          acquireProviderCapacity: input.acquireProviderCapacity,
          getProviderMaxConcurrent: input.getProviderMaxConcurrent,
          coolDownProviderCapacity: input.coolDownProviderCapacity,
          onModelDownloadProgress: createModelDownloadProgressReporter({
            publish: async ({ downloadedBytes, totalBytes, components }) => {
              const complete = totalBytes > 0 && downloadedBytes >= totalBytes;
              modelDownload = complete ? null : {
                downloadedBytes,
                totalBytes,
                ...(components ? { modelComponents: components } : {}),
              };
              await emitProgress();
            },
          }),
          onAlignmentFailed: async () => {
            if (!modelDownload) return;
            modelDownload = null;
            await emitProgress();
          },
        });
      } finally {
        stopWatchingGeneration();
      }
      hooks?.signal?.throwIfAborted();
      if (generationController.signal.aborted) stoppedEarly = true;
      const finalSession = await playbackStorage.sessions.getSession(parsed.sessionId).catch(() => null);
      const cacheEpochStillCurrent = await readCurrentCacheEpoch() === cacheEpoch;
      const generationRunIsCurrent = Boolean(
        finalSession
        && (finalSession.status === 'queued' || finalSession.status === 'running')
        && (finalSession.generationRunId ?? null) === generationRunId
        && (forceDocumentExtent || finalSession.playbackActive !== false)
        && cacheEpochStillCurrent,
      );
      if (!generationRunIsCurrent) stoppedEarly = true;
      if (!forceDocumentExtent && requestedPlaybackSegmentFailed({
        generationRunIsCurrent,
        requiredOrdinal: requiredPlaybackOrdinal,
        completedOrdinals,
        erroredOrdinals,
      })) {
        throw new Error('TTS playback could not generate the requested segment');
      }
      const satisfiedWindow = satisfaction.value;
      if (
        stoppedEarly
        && satisfiedWindow
        && finalSession?.playbackActive !== false
        && (finalSession?.generationRunId ?? null) === generationRunId
      ) {
        await patchSession({
          generationSatisfiedFromOrdinal: satisfiedWindow.fromOrdinal,
          generationSatisfiedThroughOrdinal: satisfiedWindow.throughOrdinal,
        });
      }
      if (retiredProviderGap && generationRunIsCurrent) {
        await patchSession({
          status: 'succeeded',
          planObjectKey,
          lastError: 'OPENAI_SPEECH_RETIRED',
          stopReason: 'provider_retired',
        });
        await hooks?.onProgress?.({
          completedThroughOrdinal: lastCompletedThrough,
          completedCount: completedOrdinals.size,
          skippedCount: erroredOrdinals.size,
          plannedCount: plannedSegments.length,
          alignedCount: alignedOrdinals.size,
          stopReason: 'provider_retired',
        });
      } else if (usageLimited && generationRunIsCurrent) {
        await patchSession({
          status: 'succeeded',
          planObjectKey,
          lastError: usageLimitCode,
          stopReason: 'usage_limit',
        });
      } else if (!stoppedEarly) {
        await patchSession({
          status: 'succeeded',
          planObjectKey,
          lastError: null,
          stopReason: null,
        });
      }
      return { sessionId: parsed.sessionId, planObjectKey, timing: { queueWaitMs, computeMs: Date.now() - startedAt } };
    } catch (error) {
      hooks?.signal?.throwIfAborted();
      const latest = await playbackStorage.sessions.getSession(parsed.sessionId);
      if (playbackGenerationCancellationExpected({
        generationExtent: parsed.generationExtent ?? 'window',
        generationRunId,
        session: latest,
      })) {
        return {
          sessionId: parsed.sessionId,
          planObjectKey: parsed.planObjectKey,
          timing: { queueWaitMs, computeMs: Date.now() - startedAt },
        };
      }
      if (
        !delivery && (latest?.status === 'queued' || latest?.status === 'running')
        && (latest.generationRunId ?? null) === generationRunId
      ) {
        await playbackStorage.sessions.patchSessionIfGenerationRun(parsed.sessionId, generationRunId, {
          status: 'failed',
          lastError: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
      }
      throw error;
    } finally {
      await audioUsage.measure(true);
    }
  };
}
