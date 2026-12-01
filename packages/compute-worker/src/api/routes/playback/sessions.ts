import { buildTtsPlaybackCanonicalSessionId } from '@openreader/tts/playback-scope';
import { resolveTtsPlaybackSessionInstanceId } from '../../../playback/storage';
import { hashOpKey } from '../../../infrastructure/nats-adapters';
import type { WorkerOperationRequest } from '../../../operations/contracts';
import {
  buildTtsPlaybackOperationKey,
  buildTtsPlaybackPlanOperationKey,
} from '../../../operations/keys';
import {
  assertHeldPlanMatchesLayout,
  computePlaybackPlanSignature,
  PlanLayoutChangedError,
  resolvePlaybackPlanLayoutRevision,
} from '../../../jobs/playback/plan';
import { isInflightStatus, shouldReuseExistingOperation } from '../../../operations/state-machine';
import { toComputeOperation } from '../../compute-operation';
import type { PlaybackSessionController } from '../../playback/session-controller';
import type { PlaybackSessionReadModel } from '../../playback/session-read-model';
import type { ComputeWorkerRouteContext } from '../../route-context';
import { toErrorMessage } from '../../route-context';
import { ttsPlaybackPlanArtifactPrefix } from '../../../storage/artifact-addressing';
import { listCachedPlaybackVariants } from '../../../storage/cached-variants';
import {
  apiErrorResponseSchema,
  computeOperationSchema,
  ttsPlaybackCachedVariantsRequestSchema,
  ttsPlaybackCachedVariantsSchema,
  ttsPlaybackCompletedSegmentsSchema,
  ttsPlaybackExportProgressRequestSchema,
  jsonSchema,
  ttsPlaybackCursorResponseSchema,
  ttsPlaybackCursorUpdateSchema,
  ttsPlaybackOperationCreateSchema,
  ttsPlaybackPlanOperationCreateSchema,
  ttsPlaybackPlanResolveSchema,
  ttsPlaybackSessionResolutionSchema,
  ttsPlaybackSessionPrepareSchema,
  ttsPlaybackSessionResolveSchema,
} from '../../schemas';

const errorResponseSchema = jsonSchema(apiErrorResponseSchema);

export function registerPlaybackSessionRoutes(
  context: ComputeWorkerRouteContext,
  readModel: PlaybackSessionReadModel,
  controller: PlaybackSessionController,
): void {
  const { app, playbackStorage, getOpState } = context;

  // A dropped/cancelled creation response must not leave synthesis running.
  // The browser activates this instance only after accepting the response.
  app.post('/v1/tts-playback/sessions/prepare', {
    schema: {
      body: jsonSchema(ttsPlaybackSessionPrepareSchema),
      response: {
        200: {
          type: 'object',
          properties: { sessionId: { type: 'string' }, sessionInstanceId: { type: 'string' } },
          required: ['sessionId', 'sessionInstanceId'], additionalProperties: false,
        },
        400: errorResponseSchema, 409: errorResponseSchema, 503: errorResponseSchema,
      },
    },
  }, async (request, reply) => {
    const parsed = ttsPlaybackSessionPrepareSchema.safeParse(request.body);
    if (!parsed.success || parsed.data.planning.selectedOrdinal === undefined
      || parsed.data.generationExtent === 'document') {
      return reply.code(400).send({ error: 'Live preparation requires a start ordinal and generation identity' });
    }
    if (!playbackStorage) return reply.code(503).send({ error: 'TTS playback storage is unavailable' });
    try {
      assertHeldPlanMatchesLayout(parsed.data, context.s3Prefix);
    } catch (error) {
      if (!(error instanceof PlanLayoutChangedError)) throw error;
      return reply.code(409).send({ error: error.message, code: error.code });
    }
    await controller.putSessionState(parsed.data, 'queued', null, false);
    const session = await readModel.readSession(parsed.data.sessionId);
    if (!session || session.generationRunId !== parsed.data.generationRunId) {
      return reply.code(409).send({ error: 'Playback preparation was superseded' });
    }
    return { sessionId: session.sessionId, sessionInstanceId: resolveTtsPlaybackSessionInstanceId(session) };
  });

  app.post('/v1/tts-playback/sessions/resolve', {
    schema: {
      body: jsonSchema(ttsPlaybackSessionResolveSchema),
      response: {
        200: jsonSchema(ttsPlaybackSessionResolutionSchema),
        400: errorResponseSchema,
        503: errorResponseSchema,
      },
    },
  }, async (request, reply) => {
    const parsed = ttsPlaybackSessionResolveSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: 'Invalid request body', issues: parsed.error.issues };
    }
    if (!playbackStorage) {
      reply.code(503);
      return { error: 'TTS playback storage is unavailable' };
    }
    const sessionId = buildTtsPlaybackCanonicalSessionId(parsed.data);
    const session = await readModel.readSession(sessionId);
    const operation = session?.workerOpId
      ? await getOpState(session.workerOpId).catch((error) => {
        app.log.warn(
          { sessionId, opId: session.workerOpId, error: toErrorMessage(error) },
          'tts.playback.resolve_state_read_failed',
        );
        return null;
      })
      : null;
    const progress = operation?.kind === 'tts_playback' && operation.progress && 'completedCount' in operation.progress
      ? operation.progress
      : null;
    return {
      sessionId,
      session,
      operation: operation ? toComputeOperation(operation) : null,
      progress,
    };
  });

  app.get('/v1/tts-playback/sessions/:sessionId', {
    schema: {
      params: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
      },
      response: { 400: errorResponseSchema, 404: errorResponseSchema },
    },
  }, async (request, reply) => {
    const sessionId = (request.params as { sessionId?: string }).sessionId?.trim() ?? '';
    if (!sessionId) {
      reply.code(400);
      return { error: 'Missing playback session id' };
    }
    const session = await readModel.readSession(sessionId);
    if (!session) {
      reply.code(404);
      return { error: 'Playback session not found' };
    }
    return session;
  });

  app.get('/v1/tts-playback/sessions/:sessionId/segments', {
    schema: {
      params: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
      },
      querystring: {
        type: 'object',
        properties: { minOrdinal: { type: 'number' }, limit: { type: 'number' } },
      },
      response: { 400: errorResponseSchema, 404: errorResponseSchema },
    },
  }, async (request, reply) => {
    const sessionId = (request.params as { sessionId?: string }).sessionId?.trim() ?? '';
    const query = request.query as { minOrdinal?: string | number; limit?: string | number };
    if (!sessionId) {
      reply.code(400);
      return { error: 'Missing playback session id' };
    }
    const session = await readModel.readSession(sessionId);
    if (!session) {
      reply.code(404);
      return { error: 'Playback session not found' };
    }
    const hasExplicitWindow = query.minOrdinal !== undefined || query.limit !== undefined;
    const { rows, erroredOrdinals } = await readModel.readSegmentIndex(session, hasExplicitWindow ? {
      minOrdinal: Math.max(0, Math.floor(Number(query.minOrdinal ?? 0))),
      limit: Math.max(1, Math.min(Math.floor(Number(query.limit ?? 500)), 10000)),
    } : undefined);
    return {
      sessionId,
      segments: rows,
      erroredOrdinals,
    };
  });

  // Before Play there is no session, but the scrubber still shows the audio a
  // previous session cached for this plan's scope, at its exact durations.
  app.post('/v1/tts-playback/segments/completed', {
    schema: {
      body: jsonSchema(ttsPlaybackExportProgressRequestSchema),
      response: {
        200: jsonSchema(ttsPlaybackCompletedSegmentsSchema),
        400: errorResponseSchema,
        404: errorResponseSchema,
      },
    },
  }, async (request, reply) => {
    const parsed = ttsPlaybackExportProgressRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: 'Invalid request body', issues: parsed.error.issues };
    }
    const { planObjectKey, ...scope } = parsed.data;
    const planPrefix = ttsPlaybackPlanArtifactPrefix({ documentId: scope.documentId, prefix: context.s3Prefix });
    if (!planObjectKey.startsWith(planPrefix) || planObjectKey.split('/').includes('..')) {
      reply.code(400);
      return { error: 'Plan does not belong to this document' };
    }
    const planSegments = await readModel.readPlanSegments(planObjectKey);
    if (!planSegments) {
      reply.code(404);
      return { error: 'Playback plan not found' };
    }
    const states = await readModel.listSegmentStates(scope, planSegments.length);
    const segments: Array<{ ordinal: number; durationMs: number }> = [];
    for (const [ordinal, state] of states) {
      if (state.status === 'completed') segments.push({ ordinal, durationMs: state.durationMs });
    }
    return { segments: segments.sort((left, right) => left.ordinal - right.ordinal) };
  });

  // Every voice this document has audio for, so a reader or an export can reuse it.
  app.post('/v1/tts-playback/cached-variants', {
    schema: {
      body: jsonSchema(ttsPlaybackCachedVariantsRequestSchema),
      response: {
        200: jsonSchema(ttsPlaybackCachedVariantsSchema),
        400: errorResponseSchema,
      },
    },
  }, async (request, reply) => {
    const parsed = ttsPlaybackCachedVariantsRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: 'Invalid request body', issues: parsed.error.issues };
    }
    return { variants: await listCachedPlaybackVariants({ storage: context.storage, s3Prefix: context.s3Prefix, ...parsed.data }) };
  });

  app.put('/v1/tts-playback/sessions/:sessionId/cursor', {
    schema: {
      params: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
      },
      body: jsonSchema(ttsPlaybackCursorUpdateSchema),
      response: {
        200: jsonSchema(ttsPlaybackCursorResponseSchema),
        400: errorResponseSchema,
        404: errorResponseSchema,
        409: errorResponseSchema,
      },
    },
  }, async (request, reply) => {
    const sessionId = (request.params as { sessionId?: string }).sessionId?.trim() ?? '';
    if (!sessionId) {
      reply.code(400);
      return { error: 'Missing playback session id' };
    }
    const parsed = ttsPlaybackCursorUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: 'Invalid request body', issues: parsed.error.issues };
    }
    const session = await readModel.readSession(sessionId);
    if (!session) {
      reply.code(404);
      return { error: 'Playback session not found' };
    }
    const now = Date.now();
    const sessionInstanceId = resolveTtsPlaybackSessionInstanceId(session);
    if (parsed.data.sessionInstanceId !== sessionInstanceId) {
      return reply.code(409).send({ error: 'Playback session was replaced' });
    }
    // A canceled session (a cache clear) never generates again, so resuming it
    // would play only what the browser already buffered.
    if (session.status === 'canceled') {
      return reply.code(409).send({ error: 'Playback session was canceled' });
    }
    await playbackStorage?.sessions.patchSession(sessionId, {
      cursorOrdinal: parsed.data.ordinal,
      cursorUpdatedAt: now,
      ...(parsed.data.playbackActive === undefined
        ? {}
        : { playbackActive: parsed.data.playbackActive }),
      ...(parsed.data.expiresAt === undefined ? {} : { expiresAt: parsed.data.expiresAt }),
      updatedAt: now,
    }, sessionInstanceId);
    const nextSession = await readModel.readSession(sessionId);
    if (!nextSession || resolveTtsPlaybackSessionInstanceId(nextSession) !== sessionInstanceId) {
      return reply.code(409).send({ error: 'Playback session was replaced' });
    }
    if (nextSession.playbackActive !== false) {
      await controller.enqueueContinuationIfNeeded(nextSession, now, 'cursor');
    }
    const currentSession = await readModel.readSession(sessionId);
    if (!currentSession || resolveTtsPlaybackSessionInstanceId(currentSession) !== sessionInstanceId) {
      return reply.code(409).send({ error: 'Playback session was replaced' });
    }
    return {
      sessionId,
      workerOpId: currentSession?.workerOpId ?? null,
      cursorOrdinal: parsed.data.ordinal,
      playbackActive: nextSession.playbackActive !== false,
      expiresAt: parsed.data.expiresAt ?? session.expiresAt,
    };
  });
}

export function registerPlaybackJobRoutes(
  context: ComputeWorkerRouteContext,
  controller: PlaybackSessionController,
): void {
  const { app, deps, playbackStorage, ensureOrphanedOpRecovery, opStaleMs } = context;
  app.post('/v1/tts-playback/sessions/jobs', {
    schema: {
      body: jsonSchema(ttsPlaybackOperationCreateSchema),
      response: { 202: jsonSchema(computeOperationSchema), 400: errorResponseSchema },
    },
  }, async (request, reply) => {
    const parsed = ttsPlaybackOperationCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: 'Invalid request body', issues: parsed.error.issues };
    }
    if (parsed.data.planning.selectedOrdinal === undefined) {
      reply.code(400);
      return { error: 'TTS playback operation requires a worker-plan ordinal' };
    }
    await controller.putSessionState(parsed.data, 'queued', null);
    const requestOp: WorkerOperationRequest = {
      kind: 'tts_playback',
      opKey: buildTtsPlaybackOperationKey(parsed.data),
      payload: parsed.data,
    };
    await ensureOrphanedOpRecovery();
    const op = await deps.orchestrator.enqueueOrReuse(requestOp);
    await playbackStorage?.sessions.patchSessionIfGenerationRun(
      parsed.data.sessionId,
      parsed.data.generationRunId ?? null,
      {
        workerOpId: op.opId,
        status: op.status === 'failed' ? 'failed' : op.status === 'succeeded' ? 'succeeded' : 'running',
        lastError: op.status === 'failed' ? op.error?.message ?? 'Failed to enqueue playback operation' : null,
        updatedAt: Date.now(),
      },
      undefined,
      isInflightStatus(op.status) ? { opId: op.opId, link: true } : undefined,
    ).catch((error) => {
      app.log.warn(
        { sessionId: parsed.data.sessionId, opId: op.opId, error: toErrorMessage(error) },
        'tts.playback.session_worker_op_patch_failed',
      );
    });
    app.log.info({
      kind: requestOp.kind,
      opId: op.opId,
      jobId: op.jobId,
      status: op.status,
      opKeyHash: hashOpKey(requestOp.opKey.trim()).slice(0, 16),
    }, 'op.accepted');
    reply.code(202);
    return toComputeOperation(op);
  });

  app.post('/v1/tts-playback/plans/resolve', {
    schema: {
      body: jsonSchema(ttsPlaybackPlanResolveSchema),
      response: { 200: jsonSchema(computeOperationSchema.nullable()), 400: errorResponseSchema, 409: errorResponseSchema },
    },
  }, async (request, reply) => {
    const parsed = ttsPlaybackPlanResolveSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: 'Invalid request body', issues: parsed.error.issues };
    }
    const planRequest = { ...parsed.data, sessionId: `plan:${parsed.data.documentId}:${parsed.data.settingsHash}` };
    try {
      assertHeldPlanMatchesLayout(planRequest, context.s3Prefix);
    } catch (error) {
      if (!(error instanceof PlanLayoutChangedError)) throw error;
      return reply.code(409).send({ error: error.message, code: error.code });
    }
    const planSignature = computePlaybackPlanSignature(
      planRequest,
      await resolvePlaybackPlanLayoutRevision(parsed.data, context.storage, context.s3Prefix),
    );
    await ensureOrphanedOpRecovery();
    const index = await deps.operationStateStore.getOpIndex?.(buildTtsPlaybackPlanOperationKey({ ...parsed.data, planSignature }));
    const operation = index?.opId ? await deps.operationStateStore.getOpState(index.opId) : null;
    if (!operation) return null;
    // A stale in-flight plan is abandoned. Reporting it would make callers wait
    // forever; null lets a caller that may create one replace it.
    if (isInflightStatus(operation.status) && !shouldReuseExistingOperation({
      current: operation, requestKind: operation.kind, now: Date.now(), opStaleMs,
    })) return null;
    return toComputeOperation(operation);
  });

  app.post('/v1/tts-playback/plans/jobs', {
    schema: {
      body: jsonSchema(ttsPlaybackPlanOperationCreateSchema),
      response: { 202: jsonSchema(computeOperationSchema), 400: errorResponseSchema },
    },
  }, async (request, reply) => {
    const parsed = ttsPlaybackPlanOperationCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: 'Invalid request body', issues: parsed.error.issues };
    }
    const planSignature = computePlaybackPlanSignature({
      ...parsed.data,
      sessionId: `plan:${parsed.data.documentId}:${parsed.data.settingsHash}`,
    }, await resolvePlaybackPlanLayoutRevision(parsed.data, context.storage, context.s3Prefix));
    const requestOp: WorkerOperationRequest = {
      kind: 'tts_playback_plan',
      opKey: buildTtsPlaybackPlanOperationKey({
        storageUserId: parsed.data.storageUserId,
        documentId: parsed.data.documentId,
        documentVersion: parsed.data.documentVersion,
        readerType: parsed.data.readerType,
        settingsHash: parsed.data.settingsHash,
        planSignature,
      }),
      payload: parsed.data,
    };
    await ensureOrphanedOpRecovery();
    const op = await deps.orchestrator.enqueueOrReuse(requestOp);
    app.log.info({
      kind: requestOp.kind,
      opId: op.opId,
      jobId: op.jobId,
      status: op.status,
      opKeyHash: hashOpKey(requestOp.opKey.trim()).slice(0, 16),
    }, 'op.accepted');
    reply.code(202);
    return toComputeOperation(op);
  });
}
