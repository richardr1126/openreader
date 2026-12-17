import { AUDIOBOOK_PCM, decodeAudiobookPcm, getCbrSilenceSecond, MP3_FRAME_DURATION_MS, parseMp3FrameLengths } from '@openreader/tts/audio-format';
import { isTtsStandaloneAudioFormat, type TtsStandaloneAudioFormat } from '@openreader/tts/types';
import { createDocumentAudioReporter } from '../../storage/audio-usage';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isNotFound, type ArtifactStorage } from '../../infrastructure/storage';

import type { TtsPlaybackExportArtifactMetadata, TtsPlaybackExportArtifactRequest, TtsPlaybackExportArtifactResult, TtsPlaybackExportProgress } from '../../operations/contracts';
import type { TtsPlaybackSegmentMetadata } from '../../playback/storage';
import { ttsPlaybackExportArtifactKey, ttsPlaybackExportMetadataArtifactKey } from '../../storage/artifact-addressing';
import type { JobHandlerContext } from '../context';
import type { JobExecution } from '../../operations/types';
import { prepareArtifactWrite, publishOrAdoptArtifact } from '../../storage/artifact-write';
import {
  buildExportChapters,
  buildExportFilename,
  contentTypeForExportFormat,
  runFfmpegExport,
  speedNeedsTranscode,
  stripId3Tag,
} from './ffmpeg-export';
import { groupExportChapters } from './export-chapters';
import { readPlaybackOutline } from './outline';
import { readPersistedTtsPlaybackPlanSegments } from './plan';
import { ttsPlaybackExportArtifactRequestSchema } from './schemas';

const SKIPPED_SEGMENT_PAUSE_MS = 1_000;
const SIDECAR_READ_BATCH = 32;
const AUDIO_PREFETCH_BATCH = 4;

export type TtsPlaybackExportSegmentSource =
  | { kind: 'audio'; audioKey: string; durationMs: number; audioFormat?: TtsStandaloneAudioFormat }
  | { kind: 'silence'; durationMs: number };

export function resolveTtsPlaybackExportSegmentSource(
  ordinal: number,
  sidecar: TtsPlaybackSegmentMetadata | null,
): TtsPlaybackExportSegmentSource {
  if (sidecar?.status === 'completed' && sidecar.audioKey) {
    return {
      kind: 'audio',
      audioKey: sidecar.audioKey,
      ...(isTtsStandaloneAudioFormat(sidecar.audioFormat) ? { audioFormat: sidecar.audioFormat } : {}),
      durationMs: Math.max(1, Number(sidecar.durationMs ?? 1_000)),
    };
  }
  if (sidecar?.status === 'error') {
    return { kind: 'silence', durationMs: SKIPPED_SEGMENT_PAUSE_MS };
  }
  throw new Error(`TTS playback export segment ${ordinal} is not durably settled`);
}

// A build that dies between upload and commit leaves its output beside the
// metadata. The next commit removes it with the previous output; the margin
// keeps a concurrent build's freshly uploaded file.
const SUPERSEDED_OUTPUT_MARGIN_MS = 10 * 60 * 1000;

export async function deleteSupersededExportOutputs(input: {
  storage: ArtifactStorage;
  objectKey: string;
  previousObjectKey: string | null;
  buildStartedAt: number;
}): Promise<number> {
  const directory = input.objectKey.slice(0, input.objectKey.lastIndexOf('/') + 1);
  const cutoff = input.buildStartedAt - SUPERSEDED_OUTPUT_MARGIN_MS;
  const stale = new Set<string>();
  if (input.previousObjectKey && input.previousObjectKey !== input.objectKey) stale.add(input.previousObjectKey);
  for await (const page of input.storage.listPrefixPages(directory)) {
    for (const object of page) {
      if (object.key === input.objectKey || object.lastModifiedMs >= cutoff) continue;
      if (object.key.slice(directory.length).startsWith('artifact')) stale.add(object.key);
    }
  }
  await Promise.all([...stale].map((key) => input.storage.deleteObject(key)));
  return stale.size;
}

export function createTtsPlaybackExportHandler(input: JobHandlerContext) {
  return async function runTtsPlaybackExportArtifact(
    payload: TtsPlaybackExportArtifactRequest,
    queueWaitMs: number,
    hooks?: JobExecution<TtsPlaybackExportProgress>,
  ): Promise<TtsPlaybackExportArtifactResult> {
    const parsed = ttsPlaybackExportArtifactRequestSchema.parse(payload);
    const startedAt = Date.now();
    if (!input.playbackStorage) throw new Error('TTS playback storage is required');
    const playbackStorage = input.playbackStorage;
    const phaseStartedAt = new Map<string, number>();
    let lastProgressAt = 0;
    let previousPhase: string | null = null;
    const reportProgress = async (progress: TtsPlaybackExportProgress) => {
      const now = Date.now();
      if (progress.phase !== previousPhase) {
        if (previousPhase) input.logger?.info?.({ phase: previousPhase,
          durationMs: now - phaseStartedAt.get(previousPhase)!, plannedSegments: progress.plannedSegments,
        }, 'tts.export.phase_completed');
        phaseStartedAt.set(progress.phase, now);
      } else if (now - lastProgressAt < 500 && progress.completedSegments !== progress.plannedSegments) return;
      previousPhase = progress.phase;
      lastProgressAt = now;
      await hooks?.onProgress?.(progress);
    };
    const metadataKey = ttsPlaybackExportMetadataArtifactKey({
      artifactId: parsed.artifactId,
      storageUserId: parsed.storageUserId,
      documentId: parsed.documentId,
      prefix: input.s3Prefix,
    });
    const writeMetadata = await prepareArtifactWrite(input.storage, metadataKey, hooks);
    const session = await playbackStorage.sessions.getSession(parsed.sessionId);
    if (session && (session.storageUserId !== parsed.storageUserId || session.documentId !== parsed.documentId)) {
      throw new Error('TTS playback export session scope mismatch');
    }
    if (session && session.planObjectKey !== parsed.planObjectKey) throw new Error('TTS playback export session plan key mismatch');
    // A whole-book artifact needs a finished run. One chapter only needs its
    // own segments settled, so it can be downloaded while later chapters are
    // still generating or after a stopped/limited run.
    if (session && parsed.chapterIndex === undefined && (session.status !== 'succeeded' || session.stopReason)) {
      throw new Error(`TTS playback export session is not complete: ${session.stopReason ?? session.status}`);
    }
    const cacheEpoch = await playbackStorage.artifacts.getScopeEpoch(parsed);
    const assertCurrentSource = async (afterPublication = false) => {
      if (!afterPublication) await hooks?.assertActive();
      const [current, epoch] = await Promise.all([
        playbackStorage.sessions.getSession(parsed.sessionId),
        playbackStorage.artifacts.getScopeEpoch(parsed),
      ]);
      if (epoch !== cacheEpoch || (session
        ? !current || (current.generationRunId ?? null) !== (session.generationRunId ?? null)
          || current.status === 'canceled' || current.status === 'failed'
        : Boolean(current))) {
        throw new Error('Audiobook sources were cleared or generation was replaced. Retry the export.');
      }
    };

    // Reading may have filled the durable cache without ever creating an export
    // generation session, or that session may have expired. Scope the immutable
    // plan directly, then require every requested sidecar to be durably settled.
    const documentSegments = await readPersistedTtsPlaybackPlanSegments(input.storage, parsed.planObjectKey, session ? undefined : parsed);
    if (!documentSegments || documentSegments.length === 0) {
      throw new Error('TTS playback export requires a loaded canonical plan');
    }
    let plannedSegments = documentSegments;
    const outline = await readPlaybackOutline(input.storage, parsed.planObjectKey) ?? [];
    let chapterTitle: string | null = null;
    if (parsed.chapterIndex !== undefined) {
      const chapter = groupExportChapters(documentSegments, outline)[parsed.chapterIndex];
      if (!chapter) throw new Error(`TTS playback export chapter ${parsed.chapterIndex} does not exist`);
      const ordinals = new Set(chapter.ordinals);
      plannedSegments = documentSegments.filter((segment) => ordinals.has(segment.ordinal));
      chapterTitle = chapter.title;
    }
    const durationsByOrdinal = new Map<number, number>();
    const sourcesByOrdinal = new Map<number, TtsPlaybackExportSegmentSource>();
    let generatedSegments = 0;
    let skippedSegments = 0;
    await reportProgress({ phase: 'assembling', completedSegments: 0, plannedSegments: plannedSegments.length });
    for (let index = 0; index < plannedSegments.length; index += SIDECAR_READ_BATCH) {
      await assertCurrentSource();
      const batch = plannedSegments.slice(index, index + SIDECAR_READ_BATCH);
      const sidecars = await Promise.all(batch.map((segment) => playbackStorage.artifacts.readSegmentMetadata({
        storageUserId: parsed.storageUserId,
        documentId: parsed.documentId,
        documentVersion: parsed.documentVersion,
        settingsHash: parsed.settingsHash,
        ordinal: segment.ordinal,
      })));
      batch.forEach((segment, batchIndex) => {
        if (Math.max(0, Math.floor(Number(sidecars[batchIndex]?.cacheEpoch ?? 0))) < cacheEpoch) {
          throw new Error('Audiobook source was invalidated by audio cleanup');
        }
        const source = resolveTtsPlaybackExportSegmentSource(segment.ordinal, sidecars[batchIndex] ?? null);
        sourcesByOrdinal.set(segment.ordinal, source);
        if (source.kind === 'audio') generatedSegments += 1;
        else skippedSegments += 1;
      });
    }
    if (generatedSegments === 0) {
      throw new Error('TTS playback export could not generate any narratable audio');
    }

    // Artifact ids are deterministic per scope, so a ready artifact is reused
    // only while it still describes the current sidecars. Retrying skipped
    // segments changes the counts and rebuilds the file without its silence.
    const readMetadata = () => input.storage.readObject(metadataKey)
      .then((bytes) => JSON.parse(Buffer.from(bytes).toString('utf8')) as TtsPlaybackExportArtifactMetadata)
      .catch((error) => { if (isNotFound(error)) return null; throw error; });
    const reusable = async (metadata: TtsPlaybackExportArtifactMetadata | null) =>
      metadata?.schemaVersion === 1 && metadata.status === 'ready'
      && metadata.artifactId === parsed.artifactId
      && metadata.generatedSegments === generatedSegments && metadata.skippedSegments === skippedSegments
      && await input.storage.objectExists(metadata.objectKey) ? metadata : null;
    const existingMetadata = await readMetadata();
    const existingArtifact = await reusable(existingMetadata);
    if (existingArtifact) {
      return { artifact: existingArtifact, timing: { queueWaitMs, computeMs: Date.now() - startedAt } };
    }

    const buildStartedAt = Date.now();
    const workDir = await mkdtemp(join(tmpdir(), 'openreader-audiobook-export-'));
    // Each build owns its output key. An interrupted upload can safely remove
    // its file without deleting a replacement build's newly published audio.
    const objectKey = ttsPlaybackExportArtifactKey({
      artifactId: parsed.artifactId, storageUserId: parsed.storageUserId,
      documentId: parsed.documentId, format: parsed.format, prefix: input.s3Prefix, buildId: randomUUID(),
    });
    let committed = false;
    try {
      // Preserve the existing MP3 copy path. For mixed or FLAC-only books,
      // stream decoded samples to a temporary file and encode the export once.
      const usePcm = [...sourcesByOrdinal.values()].some((source) => source.kind === 'audio' && source.audioFormat !== undefined);
      const pcmFrameBytes = AUDIOBOOK_PCM.bytesPerSample * AUDIOBOOK_PCM.channels;
      const inputPath = join(workDir, usePcm ? 'input.pcm' : 'input.mp3');
      const assembledFile = await open(inputPath, 'w');
      let silenceSecond: Buffer | null = null;
      let silenceDurationMs = 0;
      try {
        for (let index = 0; index < plannedSegments.length; index += AUDIO_PREFETCH_BATCH) {
          if (index % SIDECAR_READ_BATCH === 0) await assertCurrentSource();
          // One fixed batch is held in memory. Preserve plan order on disk even
          // when source reads finish out of order, and wait for writes before refill.
          const chunks = await Promise.all(plannedSegments.slice(index, index + AUDIO_PREFETCH_BATCH).map(async (segment) => {
            const source = sourcesByOrdinal.get(segment.ordinal);
            if (!source) throw new Error(`TTS playback export is missing a settled source for ordinal ${segment.ordinal}`);
            if (usePcm) {
              const chunk = source.kind === 'audio'
                ? await decodeAudiobookPcm(Buffer.from(await input.storage.readObject(source.audioKey)), hooks?.signal)
                : Buffer.alloc(AUDIOBOOK_PCM.sampleRate * pcmFrameBytes * SKIPPED_SEGMENT_PAUSE_MS / 1000);
              if (!chunk.length || chunk.length % pcmFrameBytes !== 0) throw new Error('Invalid decoded audiobook audio');
              durationsByOrdinal.set(segment.ordinal, chunk.length * 1000 / (pcmFrameBytes * AUDIOBOOK_PCM.sampleRate));
              return chunk;
            }
            if (source.kind === 'audio') {
              const chunk = stripId3Tag(Buffer.from(await input.storage.readObject(source.audioKey)));
              const duration = parseMp3FrameLengths(chunk).length * MP3_FRAME_DURATION_MS;
              durationsByOrdinal.set(segment.ordinal, duration || source.durationMs);
              return chunk;
            } else {
              if (!silenceSecond) {
                silenceSecond = stripId3Tag(Buffer.from(await getCbrSilenceSecond()));
                silenceDurationMs = parseMp3FrameLengths(silenceSecond).length * MP3_FRAME_DURATION_MS;
                if (silenceDurationMs === 0) throw new Error('TTS playback export could not create skipped-segment silence');
              }
              // Even a nominal second of silence occupies whole MP3 frames.
              // Count the audio we actually write, not the nominal pause.
              durationsByOrdinal.set(segment.ordinal, silenceDurationMs);
              return silenceSecond;
            }
          }));
          for (const chunk of chunks) await assembledFile.writeFile(chunk);
          await reportProgress({
            phase: 'assembling',
            completedSegments: Math.min(index + AUDIO_PREFETCH_BATCH, plannedSegments.length),
            plannedSegments: plannedSegments.length,
            skippedSegments,
          });
        }
      } finally { await assembledFile.close(); }
      const chapters = buildExportChapters({ segments: plannedSegments, outline, chapterTitle, durationsByOrdinal, speed: parsed.speed });
      const needsFfmpeg = usePcm || parsed.format === 'm4b' || speedNeedsTranscode(parsed.speed);
      await reportProgress({
        phase: needsFfmpeg ? 'transcoding' : 'uploading',
        completedSegments: plannedSegments.length,
        plannedSegments: plannedSegments.length,
        skippedSegments,
      });
      const outputPath = needsFfmpeg ? join(workDir, `audiobook.${parsed.format}`) : inputPath;
      if (needsFfmpeg) await runFfmpegExport({
        inputPath, outputPath, workDir, usePcm,
        format: parsed.format,
        speed: parsed.speed,
        title: chapterTitle
          ? `OpenReader ${parsed.documentId.slice(0, 12)} - ${chapterTitle}`
          : `OpenReader ${parsed.documentId.slice(0, 12)}`,
        chapters,
        signal: hooks?.signal,
      });
      await assertCurrentSource();
      await reportProgress({ phase: 'uploading', completedSegments: plannedSegments.length,
        plannedSegments: plannedSegments.length, skippedSegments });
      const { size: byteLength } = await stat(outputPath);
      await input.storage.putFile(objectKey, outputPath, contentTypeForExportFormat(parsed.format), hooks?.signal);
      await assertCurrentSource();
      const metadata: TtsPlaybackExportArtifactMetadata = {
        schemaVersion: 1,
        artifactId: parsed.artifactId,
        sessionId: parsed.sessionId,
        storageUserId: parsed.storageUserId,
        documentId: parsed.documentId,
        documentVersion: parsed.documentVersion,
        readerType: parsed.readerType,
        settingsHash: parsed.settingsHash,
        planObjectKey: parsed.planObjectKey,
        format: parsed.format,
        speed: parsed.speed,
        objectKey,
        contentType: contentTypeForExportFormat(parsed.format),
        byteLength,
        generatedSegments,
        skippedSegments,
        plannedSegments: plannedSegments.length,
        ...(parsed.chapterIndex === undefined ? {} : { chapterIndex: parsed.chapterIndex }),
        dispositionFilename: buildExportFilename({
          documentId: parsed.documentId,
          speed: parsed.speed,
          format: parsed.format,
          ...(parsed.chapterIndex === undefined ? {} : { chapterIndex: parsed.chapterIndex }),
        }),
        sourceSessionId: parsed.sessionId,
        sourcePlanObjectKey: parsed.planObjectKey,
        status: 'ready',
        createdAt: Date.now(),
      };
      const winner = await publishOrAdoptArtifact(
        () => writeMetadata(Buffer.from(JSON.stringify(metadata)), 'application/json'),
        async () => reusable(await readMetadata()),
        hooks,
      );
      // Source invalidation must discard this build even if it also revoked
      // the job. A delivery takeover alone can reuse the published file.
      await assertCurrentSource(true);
      committed = !winner || winner.objectKey === objectKey;
      if (winner) return { artifact: winner, timing: { queueWaitMs, computeMs: Date.now() - startedAt } };
      await hooks?.assertActive();
      await deleteSupersededExportOutputs({
        storage: input.storage,
        objectKey,
        previousObjectKey: existingMetadata?.objectKey ?? null,
        buildStartedAt,
      }).catch((error) => {
        input.logger?.warn({ artifactId: parsed.artifactId, error: String(error) }, 'tts.export.old_output_cleanup_failed');
      });
      await reportProgress({
        phase: 'uploading',
        completedSegments: plannedSegments.length,
        plannedSegments: plannedSegments.length,
        skippedSegments,
      });
      input.logger?.info?.({ phase: 'uploading', durationMs: Date.now() - phaseStartedAt.get('uploading')!,
        byteLength, plannedSegments: plannedSegments.length,
      }, 'tts.export.phase_completed');
      return { artifact: metadata, timing: { queueWaitMs, computeMs: Date.now() - startedAt } };
    } finally {
      if (!committed) await input.storage.deleteObject(objectKey).catch(() => undefined);
      await rm(workDir, { recursive: true, force: true });
      await createDocumentAudioReporter({ ...input, storageUserId: parsed.storageUserId, documentId: parsed.documentId }).measure(true);
    }
  };
}
