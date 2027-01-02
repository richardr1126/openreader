import { Readable } from 'node:stream';
import { intentionalSilenceOrdinals } from '@openreader/tts/speech-text';
import { OPENAI_SPEECH_RETIRED_MESSAGE } from '@openreader/tts/provider-policy';
import { estimateAddedPauseMs } from '@openreader/tts/voice-customization';
import { isTtsStandaloneAudioFormat, type TTSSegmentSettings } from '@openreader/tts/types';
import { estimateDurationMs, estimateMsPerCharForNativeSpeed } from '@openreader/tts/playback-cbr-layout';
import { verifyTtsPlaybackToken } from '@openreader/tts/playback-token';
import {
  cumulativeCbrFrameBytes,
  getCbrSilenceFrameLengths,
  getCbrSilenceSecond,
  MP3_FRAME_DURATION_MS,
  makeFlacPlaybackSilence,
  makeOpusPlaybackSilence,
  remuxFlacPlaybackSegment,
} from '@openreader/tts/audio-format';
import { pcmToWav } from '@openreader/tts/openrouter';
import { requireEnv } from '../../../infrastructure/config';
import { generationFloorForCursor } from '../../../playback/generation-window';
import {
  buildByteLayout,
  locateByte,
  parseRangeHeader,
  resolvePlaybackStreamStartOrdinal,
  type PlanSlotInput,
} from '../../playback-audio-layout';
import type { PlaybackSessionController } from '../../playback/session-controller';
import { createFragmentRenderBudget } from '../../playback/fragment-render-budget';
import type { PlaybackSessionReadModel } from '../../playback/session-read-model';
import type { ComputeWorkerRouteContext } from '../../route-context';
import {
  errorCode,
  isMissingObjectError,
  toErrorMessage,
} from '../../route-context';
import { apiErrorResponseSchema, jsonSchema } from '../../schemas';

const errorResponseSchema = jsonSchema(apiErrorResponseSchema);
// Expressive or slow voices can speak far past the text estimate, and real audio
// that overruns the advertised length would be cut off. The advertised length is
// therefore a deterministic upper bound; the client ends playback at the last
// generated segment's exact end rather than playing the trailing pad.
const ADVERTISED_LENGTH_HEADROOM = 2;
const standaloneMime = (format: 'wav' | 'opus') => format === 'wav' ? 'audio/wav' : 'audio/ogg; codecs=opus';
const WAV_GAP_SAMPLE_RATE = 48_000;
const MAX_WAV_DATA_BYTES = 0xffffffff - 36;
const FRAGMENT_RENDER_TIMEOUT_MS = 20_000;

/** Canonical failed slots can exceed two minutes. Stream their zero samples
 * instead of allocating a WAV buffer for the full slot. */
function* waveGap(dataBytes: number): Generator<Buffer> {
  const header = Buffer.from(pcmToWav(new Uint8Array(2), WAV_GAP_SAMPLE_RATE).subarray(0, 44));
  header.writeUInt32LE(36 + dataBytes, 4);
  header.writeUInt32LE(dataBytes, 40);
  yield header;
  const zeros = Buffer.alloc(Math.min(dataBytes, 64 * 1024));
  for (let remaining = dataBytes; remaining > 0; remaining -= zeros.length) {
    yield zeros.subarray(0, Math.min(remaining, zeros.length));
  }
}

function stripId3Tag(bytes: Buffer): Buffer {
  if (bytes.length < 10 || bytes.subarray(0, 3).toString('ascii') !== 'ID3') return bytes;
  const size =
    ((bytes[6] & 0x7f) << 21)
    | ((bytes[7] & 0x7f) << 14)
    | ((bytes[8] & 0x7f) << 7)
    | (bytes[9] & 0x7f);
  const end = 10 + size;
  return end > 0 && end < bytes.length ? bytes.subarray(end) : bytes;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function registerPlaybackAudioRoutes(
  context: ComputeWorkerRouteContext,
  readModel: PlaybackSessionReadModel,
  controller: PlaybackSessionController,
): void {
  const { app, storage, markActivity } = context;
  // This budget is shared by Opus silence and both FLAC render paths.
  // Serving existing WAV/Opus bytes does not need a render slot.
  const fragmentRenderBudget = createFragmentRenderBudget();

  app.get('/v1/tts-playback/sessions/:sessionId/audio', {
    schema: {
      security: [],
      params: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
      },
      querystring: {
        type: 'object',
        properties: {
          token: { type: 'string' },
          fromOrdinal: { type: 'integer', minimum: 0 },
          fragmentOrdinal: { type: 'integer', minimum: 0 },
          flacAnchorOrdinal: { type: 'integer', minimum: 0 },
        },
        required: ['token'],
      },
      response: {
        200: { type: 'string', description: 'Progressive MP3 audio stream or a requested FLAC, WAV, or Ogg/Opus playback fragment' },
        206: { type: 'string', description: 'Progressive MP3 audio byte range' },
        400: errorResponseSchema,
        403: errorResponseSchema,
        404: errorResponseSchema,
        409: errorResponseSchema,
        416: errorResponseSchema,
        503: errorResponseSchema,
      },
    },
  }, async (request, reply) => {
    const params = request.params as { sessionId?: string };
    const query = request.query as { token?: string; fromOrdinal?: number | string; fragmentOrdinal?: number; flacAnchorOrdinal?: number };
    const sessionId = params.sessionId?.trim() ?? '';
    if (!sessionId || !query.token) {
      reply.code(400);
      return { error: 'Missing playback session id or token' };
    }

    let tokenPayload: ReturnType<typeof verifyTtsPlaybackToken>;
    try {
      tokenPayload = verifyTtsPlaybackToken(query.token, requireEnv('TTS_PLAYBACK_TOKEN_SECRET'));
    } catch (error) {
      reply.code(403);
      return { error: toErrorMessage(error) };
    }
    if (tokenPayload.sessionId !== sessionId) {
      reply.code(403);
      return { error: 'Playback token session mismatch' };
    }

    const initialSession = await readModel.readSession(sessionId);
    if (!initialSession) {
      reply.code(404);
      return { error: 'Playback session not found' };
    }
    if (
      initialSession.userId !== tokenPayload.userId
      || initialSession.storageUserId !== tokenPayload.storageUserId
      || initialSession.documentId !== tokenPayload.documentId
    ) {
      reply.code(403);
      return { error: 'Playback token scope mismatch' };
    }

    // Fragment fetches and browser audio effects both read signed media bytes
    // across origins. The scoped URL token authorizes the read; no cookies
    // are involved. Set the header for progressive MP3 ranges as well.
    reply.header('Access-Control-Allow-Origin', '*');

    if (query.flacAnchorOrdinal !== undefined && query.fragmentOrdinal === undefined) {
      reply.code(400);
      return { error: 'FLAC silence requires a fragment ordinal' };
    }
    if (query.fragmentOrdinal !== undefined) {
      // Resolve the asset through the same signed session, plan, and cache
      // epoch as MP3 delivery. The client never supplies an object key.
      if (Date.now() > initialSession.expiresAt
        || !['queued', 'running', 'succeeded'].includes(initialSession.status)) {
        reply.code(409);
        return { error: 'Playback session is no longer active' };
      }
      if (query.fromOrdinal !== undefined) {
        reply.code(400);
        return { error: 'Select either a stream start or a segment fragment' };
      }
      const plan = initialSession.planObjectKey
        ? await readModel.readPlanSegments(initialSession.planObjectKey) : null;
      const slot = plan?.find(({ ordinal }) => ordinal === query.fragmentOrdinal);
      if (!slot) {
        reply.code(404);
        return { error: 'Playback segment is not in the canonical plan' };
      }
      const segment = await readModel.readSegmentState(initialSession, query.fragmentOrdinal);
      const settings = (typeof initialSession.settingsJson === 'string'
        ? JSON.parse(initialSession.settingsJson) : initialSession.settingsJson) as TTSSegmentSettings | null;
      const intentionalSilence = segment.status === 'error' && initialSession.stopReason === 'provider_retired'
        && intentionalSilenceOrdinals(plan ?? [], settings?.speechText).has(segment.ordinal);
      if (initialSession.stopReason === 'provider_retired' && segment.status !== 'completed' && !intentionalSilence) {
        reply.code(409);
        return { error: OPENAI_SPEECH_RETIRED_MESSAGE };
      }
      const gapAnchor = segment.status === 'error' && query.flacAnchorOrdinal !== undefined
        && query.flacAnchorOrdinal !== query.fragmentOrdinal
        ? plan?.find(({ ordinal }) => ordinal === query.flacAnchorOrdinal) : undefined;
      if (query.flacAnchorOrdinal !== undefined && !gapAnchor) {
        reply.code(409);
        return { error: 'Playback fragment is not available' };
      }
      const sourceSegment = gapAnchor
        ? await readModel.readSegmentState(initialSession, gapAnchor.ordinal) : segment;
      const requestedFormat = settings?.audioStorageFormat;
      const durationMs = segment.status === 'error'
        ? estimateDurationMs(slot.text, estimateMsPerCharForNativeSpeed(settings?.nativeSpeed))
          + estimateAddedPauseMs(slot.text, settings?.voiceCustomization, settings?.providerType ?? '')
        : 0;
      if (segment.status === 'error' && (!Number.isFinite(durationMs) || durationMs < 1)) {
        reply.code(409);
        return { error: 'Invalid playback silence duration' };
      }
      if (segment.status === 'error' && query.flacAnchorOrdinal === undefined
        && (requestedFormat === 'wav' || requestedFormat === 'opus')) {
        if (requestedFormat === 'wav') {
          const bytes = Math.round(durationMs * WAV_GAP_SAMPLE_RATE / 1000) * 2;
          if (bytes > MAX_WAV_DATA_BYTES) {
            reply.code(409);
            return { error: 'Invalid playback silence duration' };
          }
          markActivity('tts_playback_standalone_fragment');
          return reply.type(standaloneMime('wav')).header('Cache-Control', 'private, no-store')
            .header('Content-Length', String(44 + bytes)).send(Readable.from(waveGap(bytes)));
        }
        const releaseRender = fragmentRenderBudget.tryAcquire();
        if (!releaseRender) {
          reply.code(503);
          return { error: 'Playback rendering is busy. Try again.' };
        }
        const signal = new AbortController();
        const abort = () => signal.abort();
        reply.raw.once('close', abort);
        try {
          const silence = await makeOpusPlaybackSilence(durationMs,
            AbortSignal.any([signal.signal, AbortSignal.timeout(FRAGMENT_RENDER_TIMEOUT_MS)]));
          markActivity('tts_playback_standalone_fragment');
          return reply.type(standaloneMime(requestedFormat)).header('Cache-Control', 'private, no-store').send(silence);
        } catch (error) {
          if (signal.signal.aborted) return reply;
          app.log.warn({ sessionId, ordinal: segment.ordinal, error: toErrorMessage(error) }, 'tts.playback.silence_failed');
          reply.code(503);
          return { error: 'Could not build playback silence' };
        } finally {
          releaseRender();
          reply.raw.off('close', abort);
        }
      }
      if (sourceSegment.status !== 'completed' || !isTtsStandaloneAudioFormat(sourceSegment.audioFormat)
        || (query.flacAnchorOrdinal !== undefined && sourceSegment.audioFormat !== 'flac')) {
        reply.code(409);
        return { error: 'Playback fragment is not available' };
      }
      const needsRender = sourceSegment.audioFormat === 'flac';
      const releaseRender = needsRender ? fragmentRenderBudget.tryAcquire() : undefined;
      if (needsRender && !releaseRender) {
        reply.code(503);
        return { error: 'Playback rendering is busy. Try again.' };
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      reply.raw.once('close', abort);
      try {
        const signal = needsRender
          ? AbortSignal.any([controller.signal, AbortSignal.timeout(FRAGMENT_RENDER_TIMEOUT_MS)])
          : controller.signal;
        const source = Buffer.from(await storage.readObject(sourceSegment.audioKey, signal));
        if (sourceSegment.audioFormat === 'wav' || sourceSegment.audioFormat === 'opus') {
          markActivity('tts_playback_standalone_fragment');
          return reply.type(standaloneMime(sourceSegment.audioFormat)).header('Cache-Control', 'private, no-store').send(source);
        }
        let fragment: Buffer;
        if (gapAnchor) {
          fragment = await makeFlacPlaybackSilence(source, durationMs, signal);
        } else {
          fragment = await remuxFlacPlaybackSegment(source, signal);
        }
        markActivity('tts_playback_flac_fragment');
        return reply.type('audio/mp4').header('Cache-Control', 'private, no-store').send(fragment);
      } catch (error) {
        if (controller.signal.aborted) return reply;
        if (isMissingObjectError(error)) {
          await readModel.forgetCachedSidecar(initialSession, sourceSegment.ordinal);
          reply.code(409);
          return { error: 'Playback fragment is no longer available' };
        }
        app.log.warn({ sessionId, ordinal: segment.ordinal, format: sourceSegment.audioFormat, error: toErrorMessage(error) }, 'tts.playback.fragment_failed');
        reply.code(503);
        return { error: 'Could not serve the playback fragment' };
      } finally {
        releaseRender?.();
        reply.raw.off('close', abort);
      }
    }

    let closed = false;
    request.raw.on('close', () => {
      closed = true;
      app.log.info({ sessionId }, 'tts.playback.audio.client_closed');
    });

    const startedAt = Date.now();

    // Content-Length is a deterministic plan upper bound, independent of cache size.
    // A direct start needs no duration catalogue. For a nonzero byte range, read
    // only the prefix needed to locate that byte; the body checks each source as
    // it streams. Far-away cached chapters never gate a direct/suffix start.
    type Layout = { totalBytes: number; slots: ReturnType<typeof buildByteLayout>['slots'] };
    type Resolved =
      | { kind: 'ok'; total: number; mapLayout: Layout; isIntentionalSilence: (ordinal: number) => boolean }
      | { kind: 'error'; code: 400 | 404 | 409 | 503; message: string };

    const resolveLayout = async (): Promise<Resolved> => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        if (closed) return { kind: 'error', code: 409, message: 'Client disconnected' };
        const session = await readModel.readSession(sessionId);
        if (!session) return { kind: 'error', code: 404, message: 'Playback session not found' };
        if (Date.now() > session.expiresAt) {
          return { kind: 'error', code: 404, message: 'Playback session expired' };
        }
        if (session.status !== 'queued' && session.status !== 'running' && session.status !== 'succeeded') {
          return { kind: 'error', code: 409, message: 'Playback session is no longer active' };
        }
        if (session.planObjectKey) {
          const planSegments = await readModel.readPlanSegments(session.planObjectKey);
          if (planSegments) {
            const startOrdinal = resolvePlaybackStreamStartOrdinal(
              planSegments.map((segment) => segment.ordinal),
              session.generationStartOrdinal,
              query.fromOrdinal,
            );
            if (startOrdinal === null) {
              return { kind: 'error', code: 400, message: 'Playback stream start ordinal is not present in the canonical plan' };
            }
            const settings = (typeof session.settingsJson === 'string'
              ? JSON.parse(session.settingsJson) : session.settingsJson) as TTSSegmentSettings | null;
            if (isTtsStandaloneAudioFormat(settings?.audioStorageFormat)) {
              return { kind: 'error', code: 409, message: 'This playback session uses standalone fragments' };
            }
            const estimateRate = estimateMsPerCharForNativeSpeed(settings?.nativeSpeed);
            const pauseEstimate = (text: string, upperBound = false) =>
              estimateAddedPauseMs(text, settings?.voiceCustomization, settings?.providerType ?? '', upperBound);
            // Size every not-yet-generated (silence) slot in WHOLE MP3 frames, with
            // its exact frame byte length, so the silence we emit decodes to exactly
            // the duration the byte/time grid advertises. Without this, each silence
            // slot is sliced mid-frame and drops a partial frame on decode, drifting
            // the highlight ahead of the audio (worst at deep starts / long prefixes).
            const silenceFrameLengths = await getCbrSilenceFrameLengths().catch(() => [] as number[]);
            const layoutOptions = {
              frameDurationMs: MP3_FRAME_DURATION_MS,
              silenceBytesForFrames: silenceFrameLengths.length > 0
                ? (frames: number) => cumulativeCbrFrameBytes(silenceFrameLengths, frames)
                : undefined,
            };
            const totalSlots: PlanSlotInput[] = planSegments.map((segment) => ({
              ordinal: segment.ordinal,
              text: segment.text,
              durationMs: null, // pure estimate → stable Content-Length across requests
              addedPauseMs: pauseEstimate(segment.text, true),
            }));
            const total = buildByteLayout(
              totalSlots, startOrdinal, estimateRate * ADVERTISED_LENGTH_HEADROOM, layoutOptions,
            ).totalBytes;
            const rawRange = request.headers.range;
            const range = parseRangeHeader(Array.isArray(rawRange) ? rawRange[0] : rawRange, total);
            const rangeStart = range && typeof range === 'object' ? range.start : 0;
            const completed = new Map<number, number>();
            if (rangeStart > 0) {
              const suffix = planSegments.filter((segment) => segment.ordinal >= startOrdinal);
              let prefixBytes = 0;
              for (let index = 0; index < suffix.length && prefixBytes <= rangeStart; index += 32) {
                if (closed) return { kind: 'error', code: 409, message: 'Client disconnected' };
                const batch = suffix.slice(index, index + 32);
                const rows = await readModel.readSegmentIndexRows(session, {
                  minOrdinal: batch[0].ordinal, limit: batch.length,
                });
                for (const row of rows) completed.set(row.ordinal, row.durationMs);
                prefixBytes += buildByteLayout(batch.map((segment) => ({
                  ...segment, durationMs: completed.get(segment.ordinal) ?? null,
                  addedPauseMs: pauseEstimate(segment.text),
                })), startOrdinal, estimateRate, layoutOptions).totalBytes;
              }
            }
            const mapLayout = buildByteLayout(planSegments.map((segment) => ({
              ...segment, durationMs: completed.get(segment.ordinal) ?? null,
              addedPauseMs: pauseEstimate(segment.text),
            })), startOrdinal, estimateRate, layoutOptions);
            app.log.info({ sessionId, fromOrdinal: startOrdinal, rangeStart,
              durationMs: Date.now() - startedAt, durationReads: completed.size,
            }, 'tts.playback.audio.layout_ready');
            // Ordinary streams never need this classification. Compute the
            // speech-only mapping once, lazily, if a retired error is reached.
            let silence: ReadonlySet<number> | undefined;
            return { kind: 'ok', total, mapLayout,
              isIntentionalSilence: ordinal => (silence ??= intentionalSilenceOrdinals(planSegments, settings?.speechText)).has(ordinal) };
          }
        }
        if (Date.now() > deadline) {
          return { kind: 'error', code: 503, message: 'Playback plan not ready' };
        }
        markActivity('tts_playback_audio_wait');
        await sleep(250);
      }
    };

    const resolved = await resolveLayout();
    if (resolved.kind === 'error') {
      reply.code(resolved.code);
      return { error: resolved.message };
    }
    const { total, mapLayout, isIntentionalSilence } = resolved;

    const rangeHeaderRaw = request.headers.range;
    const rangeHeader = Array.isArray(rangeHeaderRaw) ? rangeHeaderRaw[0] : rangeHeaderRaw;
    const parsedRange = parseRangeHeader(rangeHeader, total);

    reply.header('Content-Type', 'audio/mpeg');
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Accel-Buffering', 'no');
    reply.header('Accept-Ranges', 'bytes');

    if (parsedRange === 'unsatisfiable') {
      reply.code(416);
      reply.header('Content-Range', `bytes */${total}`);
      return { error: 'Requested range not satisfiable' };
    }

    // null (no Range) and 'invalid' (malformed/multi-range) both serve the full body.
    const range = parsedRange && parsedRange !== 'invalid'
      ? parsedRange
      : { start: 0, end: Math.max(0, total - 1) };

    if (parsedRange && parsedRange !== 'invalid') {
      reply.code(206);
      reply.header('Content-Range', `bytes ${range.start}-${range.end}/${total}`);
    } else {
      reply.code(200);
    }
    reply.header('Content-Length', String(total === 0 ? 0 : range.end - range.start + 1));

    // Stream the requested byte window: real (gapless, ID3-stripped) segment audio
    // from the mapped position, waiting for the worker to generate pending segments,
    // then valid CBR silence to pad up to the advertised length (never truncated).
    const streamRange = async function* (): AsyncGenerator<Buffer> {
      if (total === 0) return;
      const need = range.end - range.start + 1;
      if (need <= 0) return;
      let sent = 0;
      const startLoc = locateByte(mapLayout, range.start);
      let slotIdx = startLoc ? startLoc.slotIndex : mapLayout.slots.length;
      let skipWithin = startLoc ? startLoc.offsetWithin : 0;
      let wroteFirstByte = false;
      let silenceUnit: Buffer | null = null;

      // The ordinal at the requested byte window's start IS the playhead this
      // request will play from. The browser controls it directly, so it is
      // race-proof: unlike `session.cursorOrdinal` (which the client's seek POST
      // may not have landed yet), it always reflects the user's seek target.
      //
      // For any seek (start ordinal > 0) we drive the cursor here so generation
      // re-centers on the target — a forward seek jumps generation ahead, a
      // backward seek (even below the original start) jumps it behind — without
      // depending on the client POST winning the race against this request. We
      // deliberately do NOT do this for the `bytes=0-` probe (start ordinal 0):
      // that request must NOT pull generation back to 0 on a deep start, and it
      // relies on scaffolding silence to complete instantly.
      const rangeStartOrdinal = startLoc ? mapLayout.slots[startLoc.slotIndex].ordinal : 0;
      // Cached bytes do not depend on refill acknowledgement. Start the same
      // cursor command immediately, but await it only before missing audio or
      // stream cleanup so generation still follows explicit range seeks.
      const cursorUpdate = rangeStartOrdinal > 0
        ? controller.updateCursor(sessionId, rangeStartOrdinal, { ensureGeneration: true }).catch((error) => {
          app.log.warn({ sessionId, ordinal: rangeStartOrdinal, error: toErrorMessage(error) }, 'tts.playback.cursor_seed_failed');
        })
        : Promise.resolve();

      const streamSilence = async function* (byteCount: number): AsyncGenerator<Buffer> {
        let written = 0;
        while (written < byteCount && !closed) {
          if (silenceUnit === null) {
            // ID3-strip the silence unit so it is exactly whole MP3 frames: ffmpeg
            // prepends a ~44B ID3v2 tag, and repeating/slicing a buffer with that
            // tag inline would desync frames and not match the frame-quantized
            // byteLength the layout advertised. The frame table (getCbrSilenceFrameLengths)
            // is already ID3-free, so the stripped buffer and the byte map agree.
            const raw = await getCbrSilenceSecond().catch(() => Buffer.alloc(0));
            silenceUnit = raw.length > 0 ? stripId3Tag(Buffer.from(raw)) : raw;
          }
          const remaining = byteCount - written;
          let chunk: Buffer;
          if (silenceUnit.length > 0) {
            chunk = remaining >= silenceUnit.length ? silenceUnit : silenceUnit.subarray(0, remaining);
          } else {
            chunk = Buffer.alloc(Math.min(remaining, 65536)); // ffmpeg unavailable fallback
          }
          yield chunk;
          written += chunk.length;
        }
      };

      try {
        for (; slotIdx < mapLayout.slots.length && sent < need; slotIdx += 1) {
          const slot = mapLayout.slots[slotIdx];
          const ordinal = slot.ordinal;
          let audioKey: string | null = null;
          let paddedMissingPrefix = false;
          let paddedErrorSegment = false;
          for (;;) {
            if (closed) return;
            const session = await readModel.readSession(sessionId);
            if (!session || Date.now() > session.expiresAt) return;
            if (session.status !== 'queued' && session.status !== 'running' && session.status !== 'succeeded') {
              return;
            }
            const segmentState = await readModel.readSegmentState(session, ordinal);
            if (segmentState.status === 'completed') {
              if (isTtsStandaloneAudioFormat(segmentState.audioFormat)) {
                app.log.warn({ sessionId, ordinal }, 'tts.playback.audio.unexpected_flac_segment');
                return;
              }
              audioKey = segmentState.audioKey;
              break;
            }
            if (segmentState.status === 'error' && (session.stopReason !== 'provider_retired' || isIntentionalSilence(ordinal))) {
              const room = need - sent;
              const silenceBytes = Math.max(0, Math.min(room, slot.byteLength - skipWithin));
              if (silenceBytes > 0) {
                for await (const chunk of streamSilence(silenceBytes)) {
                  yield chunk;
                  sent += chunk.length;
                }
              }
              skipWithin = 0;
              paddedErrorSegment = true;
              app.log.info({ sessionId, ordinal }, 'tts.playback.audio.skipped_error_segment');
              break;
            }
            // Scaffolding silence for the never-generated prefix below the current
            // generation floor. The floor is shared with the worker's generation
            // lower bound via generationFloorForCursor (so the two can never drift
            // -> no `bytes=0-` probe hang). A seek request (rangeStartOrdinal > 0)
            // pins the floor to its own start — race-proof, since it never serves
            // ordinals below that anyway — so a backward seek waits for real audio
            // at the target instead of being silenced by a stale higher cursor. The
            // `bytes=0-` probe (rangeStartOrdinal === 0) uses the live cursor so a
            // deep start still emits silence for [0, cursor) and completes at once.
            const silenceFloor = generationFloorForCursor(
              rangeStartOrdinal > 0 ? rangeStartOrdinal : session.cursorOrdinal,
            );
            if (ordinal < silenceFloor) {
              // Emit the slot's whole-frame silence so it decodes to exactly its
              // grid duration.
              const room = need - sent;
              const silenceBytes = Math.max(0, Math.min(room, slot.byteLength - skipWithin));
              if (silenceBytes > 0) {
                for await (const chunk of streamSilence(silenceBytes)) {
                  yield chunk;
                  sent += chunk.length;
                }
              }
              skipWithin = 0;
              paddedMissingPrefix = true;
              break;
            }
            if (session.status === 'succeeded' || session.stopReason === 'provider_retired') {
              // Generation finished but this ordinal has no audio (gap / end of the
              // generated extent): stop pulling real audio and pad the rest.
              app.log.info({ sessionId, ordinal }, 'tts.playback.audio.stopped_at_gap');
              break;
            }
            // Still generating (status running): wait for this segment to finish.
            // Forward playback self-paces — generation stays ahead of the cursor (which
            // we advance as we serve), so the segment is on its way. A seek past the
            // frontier issues a new range request and updates the cursor, so generation
            // jumps there; we wait (brief buffering) rather than silencing the rest of
            // the response, which the browser would never re-request.
            //
            // The response may download far ahead of audible playback. Waiting
            // here must not promote this prefetched ordinal to the playhead or it
            // would drive unbounded generation at network speed. The projected
            // client heartbeat refills the bounded window as playback advances;
            // an explicit range start above already handles real seeks.
            markActivity('tts_playback_audio_wait');
            await cursorUpdate;
            await sleep(400);
          }
          if (!audioKey) {
            if (paddedMissingPrefix || paddedErrorSegment) continue;
            break;
          }

          // Serve the segment's real CBR audio gaplessly — each segment is a whole
          // number of MP3 frames, so concatenation keeps the stream byte↔time linear
          // (and live highlighting accurate). NEVER pad/trim mid-segment: a mid-frame
          // cut drops a partial frame on decode, so playback runs slightly ahead of
          // the byte grid and the highlight drifts behind, accumulating per segment.
          let rawAudio: ArrayBuffer;
          try {
            rawAudio = await storage.readObject(audioKey);
          } catch (error) {
            if (!isMissingObjectError(error)) throw error;
            const session = await readModel.readSession(sessionId);
            if (session) await readModel.forgetCachedSidecar(session, ordinal);
            app.log.warn({
              sessionId,
              ordinal,
              audioKey,
              error: toErrorMessage(error),
            }, 'tts.playback.audio.stale_sidecar_missing_audio');
            markActivity('tts_playback_audio_wait_missing_audio');
            await sleep(400);
            slotIdx -= 1;
            continue;
          }
          let bytes = stripId3Tag(Buffer.from(rawAudio));
          if (skipWithin > 0) {
            bytes = bytes.subarray(Math.min(skipWithin, bytes.length));
            skipWithin = 0;
          }
          const room = need - sent;
          if (bytes.length > room) bytes = bytes.subarray(0, room);
          if (bytes.length > 0) {
            if (!wroteFirstByte) {
              wroteFirstByte = true;
              app.log.info({ sessionId, ordinal, firstByteMs: Date.now() - startedAt }, 'tts.playback.audio.first_byte');
            }
            markActivity('tts_playback_audio_segment');
            yield bytes;
            sent += bytes.length;
          }
        }

        // Pad up to the advertised length with valid CBR silence — streamed in bounded
        // chunks (reusing the cached ~1s buffer). The pad can be large for a long
        // document (the advertised total is a whole-document estimate), so it must
        // never be materialized as a single buffer.
        if (sent < need && !closed) {
          for await (const chunk of streamSilence(need - sent)) {
            yield chunk;
            sent += chunk.length;
          }
        }
      } catch (error) {
        if (closed || errorCode(error) === 'ERR_STREAM_PREMATURE_CLOSE') {
          app.log.info({ sessionId, sent, need, rangeStart: range.start, rangeEnd: range.end }, 'tts.playback.audio.stream_closed');
          return;
        }
        app.log.error({
          sessionId,
          sent,
          need,
          rangeStart: range.start,
          rangeEnd: range.end,
          slotIdx,
          error: toErrorMessage(error),
          code: errorCode(error),
        }, 'tts.playback.audio.stream_error');
        throw error;
      } finally {
        await cursorUpdate;
      }
    };

    // Backpressure is measured in bytes, not sixteen whole segment buffers.
    return Readable.from(streamRange(), { objectMode: false, highWaterMark: 64 * 1024 });
  });
}
