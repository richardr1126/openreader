import { ComputeWorkerClient, getComputeWorkerPublicBaseUrl } from '@/lib/server/compute-worker/client';
import { createTtsPlaybackToken } from '@openreader/tts/playback-token';
import { buildTtsPlaybackCanonicalSessionId } from '@openreader/tts/playback-scope';
import { getRuntimeConfig } from '@/lib/server/admin/settings';
import { TTS_PLAYBACK_AHEAD_WINDOW } from '@/types/tts';
import { activateComputeAdmission, buildTtsPlaybackAdmissionRequestKey, finishComputeAdmission, reserveComputeAdmission } from '@/lib/server/compute-limits/admission';
import { buildTtsPlaybackPlanningInput, type ParsedTtsPlaybackRequestBody } from './playback-request';
import type { ResolvedSegmentDocumentScope } from './segments-auth';
import { TTS_PLAYBACK_SESSION_TTL_MS } from './playback-sessions';

function getPlaybackTokenSecret(): string {
  const secret = process.env.TTS_PLAYBACK_TOKEN_SECRET?.trim();
  if (!secret) throw new Error('TTS_PLAYBACK_TOKEN_SECRET is required for worker-owned playback');
  return secret;
}

export function buildWorkerPlaybackAudioUrl(input: {
  sessionId: string;
  userId: string;
  storageUserId: string;
  documentId: string;
  expiresAt: number;
}): string {
  const token = createTtsPlaybackToken({
    sessionId: input.sessionId,
    userId: input.userId,
    storageUserId: input.storageUserId,
    documentId: input.documentId,
    exp: input.expiresAt,
  }, getPlaybackTokenSecret());
  const url = new URL(
    `/v1/tts-playback/sessions/${encodeURIComponent(input.sessionId)}/audio`,
    getComputeWorkerPublicBaseUrl(),
  );
  url.searchParams.set('token', token);
  return url.toString();
}

/**
 * Prepare the same canonical timeline and admission for any authorized
 * playback surface. Cookie and OAuth routes authorize before calling it.
 */
export async function prepareCanonicalPlaybackSession(
  parsed: ParsedTtsPlaybackRequestBody & { planObjectKey: string },
  scope: ResolvedSegmentDocumentScope,
  selectedOrdinal: number,
  signal?: AbortSignal,
) {
  const planObjectKey = parsed.planObjectKey;
  // How far the worker keeps generating after the client disconnects, so
  // background playback survives JS suspending (admin-tunable).
  const runtimeConfig = await getRuntimeConfig();
  const { ttsPlaybackBackgroundExtent } = runtimeConfig;
  const backgroundExtent = parsed.generationExtent === 'document'
    ? 'document'
    : ttsPlaybackBackgroundExtent;

  const now = Date.now();
  const expiresAt = now + TTS_PLAYBACK_SESSION_TTL_MS;
  const { settingsHash, settingsJson, planning } = await buildTtsPlaybackPlanningInput(parsed, scope);
  const sessionId = buildTtsPlaybackCanonicalSessionId({
    storageUserId: scope.storageUserId,
    documentId: parsed.documentId,
    documentVersion: scope.documentVersion,
    readerType: scope.readerType,
    settingsHash,
    planObjectKey,
    purpose: parsed.generationExtent === 'document' ? 'export-document' : 'live',
  });
  const admissionAction = parsed.generationExtent === 'document' ? 'tts_playback_document' : 'tts_playback';
  const admission = await reserveComputeAdmission({
    policy: runtimeConfig.computeLimitPolicies,
    action: admissionAction,
    requestKey: buildTtsPlaybackAdmissionRequestKey(sessionId, now),
    subject: {
      userId: scope.userId,
      isAnonymous: scope.isAnonymousUser,
    },
  });
  if (!admission.allowed || !admission.admissionId) return { retryAfterMs: admission.retryAfterMs } as const;
  const playbackLeaseSeconds = Math.max(
    60,
    ...runtimeConfig.computeLimitPolicies.actions[admissionAction].admission.active
      .map((limit) => limit.leaseSeconds),
  );
  const client = new ComputeWorkerClient();
  const preparedGenerationRunId = parsed.generationExtent === 'document'
    ? null
    : `prepared:${expiresAt}:${selectedOrdinal}`;
  const workerRequest = {
    sessionId,
    userId: scope.userId,
    storageUserId: scope.storageUserId,
    documentId: parsed.documentId,
    documentVersion: scope.documentVersion,
    readerType: scope.readerType,
    settingsHash,
    settingsJson,
    planObjectKey,
    expiresAt,
    // Bounded forward-generation runs fill a window ahead of the client's
    // playback cursor; cursor heartbeats enqueue follow-up runs as needed.
    aheadWindow: TTS_PLAYBACK_AHEAD_WINDOW,
    backgroundExtent,
    ...(preparedGenerationRunId === null ? {} : { generationRunId: preparedGenerationRunId }),
    ...(parsed.generationExtent === 'document' ? { generationExtent: 'document' as const } : {}),
    planning,
  };
  let prepared;
  let operation;
  try {
    await activateComputeAdmission({
      admissionId: admission.admissionId,
      leaseSeconds: playbackLeaseSeconds,
    });
    prepared = preparedGenerationRunId === null ? null
      : await client.prepareTtsPlaybackSession({
        ...workerRequest,
        generationRunId: preparedGenerationRunId,
      }, { signal });
    operation = parsed.generationExtent === 'document'
      ? await client.createTtsPlaybackOperation(workerRequest, { signal }) : null;
    await activateComputeAdmission({
      admissionId: admission.admissionId,
      operationId: operation?.opId ?? null,
      leaseSeconds: playbackLeaseSeconds,
    });
  } catch (error) {
    await finishComputeAdmission({ admissionId: admission.admissionId, state: 'cancelled' })
      .catch(() => undefined);
    throw error;
  }

  return { session: {
    sessionId, operation,
    ...(prepared ? { sessionInstanceId: prepared.sessionInstanceId } : {}),
    expiresAt,
    audioUrl: buildWorkerPlaybackAudioUrl({
      sessionId, userId: scope.userId, storageUserId: scope.storageUserId, documentId: parsed.documentId, expiresAt,
    }),
  } } as const;
}
