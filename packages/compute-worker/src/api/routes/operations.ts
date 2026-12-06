import type { ServerResponse } from 'node:http';
import { verifyOperationEventsToken } from '@openreader/tts/playback-token';
import { encodeSseFrame } from '../../operations/sse';
import type { StreamedOperationState } from '../../operations/recovery';
import { toComputeOperation } from '../compute-operation';
import type { ComputeWorkerRouteContext } from '../route-context';
import { isTerminalStatus, toErrorMessage } from '../route-context';
import {
  apiErrorResponseSchema,
  computeOperationSchema,
  jsonSchema,
  operationEventsQuerySchema,
  operationParamsSchema,
} from '../schemas';

const OP_EVENTS_KEEPALIVE_MS = 15_000;
const OP_EVENTS_STREAM_LIFETIME_MS = 5 * 60_000;
const OP_EVENTS_MAX_BUFFER_BYTES = 256 * 1024;
const OP_EVENTS_RECONNECT_HINT_MS = 120_000;
const errorResponseSchema = jsonSchema(apiErrorResponseSchema);

export function registerOperationRoutes(context: ComputeWorkerRouteContext, trackEventStream: (stream: ServerResponse, close: () => void) => boolean): void {
  const {
    app,
    deps,
    getOpState,
    releaseHttp,
    markActivity,
    onActiveSseChanged,
  } = context;

  app.get('/v1/operations/:opId', {
    schema: {
      params: jsonSchema(operationParamsSchema),
      response: { 200: jsonSchema(computeOperationSchema), 400: errorResponseSchema, 404: errorResponseSchema },
    },
  }, async (request, reply) => {
    const params = operationParamsSchema.safeParse(request.params);
    if (!params.success) {
      reply.code(400);
      return { error: 'Invalid op id' };
    }
    const state = await getOpState(params.data.opId);
    if (!state) {
      reply.code(404);
      return { error: 'Operation not found' };
    }
    return toComputeOperation(state);
  });

  app.get('/v1/operations/:opId/events', {
    exposeHeadRoute: false,
    schema: {
      params: jsonSchema(operationParamsSchema),
      querystring: jsonSchema(operationEventsQuerySchema),
      security: [{ bearerAuth: [] }, { operationEventTicket: [] }],
      response: {
        200: { type: 'string', description: 'Server-sent ComputeOperationEvent stream' },
        400: errorResponseSchema,
        401: errorResponseSchema,
        403: errorResponseSchema,
        404: errorResponseSchema,
        503: errorResponseSchema,
      },
    },
  }, async (request, reply) => {
    const params = operationParamsSchema.safeParse(request.params);
    if (!params.success) {
      reply.code(400);
      return { error: 'Invalid op id' };
    }
    const { token, sinceEventId: queryCursor } = operationEventsQuerySchema.parse(request.query);
    const ticketed = token !== undefined;
    let bootstrapView = false;
    if (ticketed) {
      // Capability auth is independent of the caller's browser origin and cookies.
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Cache-Control', 'private, no-store');
      const secret = process.env.TTS_PLAYBACK_TOKEN_SECRET?.trim();
      if (!secret) return reply.code(503).send({ error: 'Operation streams are unavailable' });
      try {
        const claims = verifyOperationEventsToken(token, secret);
        if (claims.opId !== params.data.opId) return reply.code(403).send({ error: 'Invalid operation ticket' });
        bootstrapView = claims.view === 'reader-bootstrap';
      } catch {
        return reply.code(403).send({ error: 'Invalid operation ticket' });
      }
    } else if (!context.hasWorkerBearer(request)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    const initial = await getOpState(params.data.opId);
    if (!initial) {
      reply.code(404);
      return { error: 'Operation not found' };
    }

    if (bootstrapView && initial.kind !== 'pdf_layout' && initial.kind !== 'tts_playback_plan') {
      return reply.code(403).send({ error: 'Invalid operation ticket' });
    }

    const cursorFromQuery = Number(queryCursor ?? 0);
    const lastEventIdHeader = request.headers['last-event-id'];
    const cursorFromHeader = Number(
      Array.isArray(lastEventIdHeader) ? (lastEventIdHeader[0] ?? 0) : (lastEventIdHeader ?? 0),
    );
    const sinceEventId = Math.max(
      0,
      Number.isFinite(cursorFromQuery) ? Math.floor(cursorFromQuery) : 0,
      Number.isFinite(cursorFromHeader) ? Math.floor(cursorFromHeader) : 0,
    );

    reply.hijack();
    releaseHttp(request);
    onActiveSseChanged(1);
    markActivity('sse_started');
    reply.raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    reply.raw.setHeader('Cache-Control', 'private, no-store, no-transform');
    reply.raw.setHeader('Referrer-Policy', 'no-referrer');
    if (ticketed) reply.raw.setHeader('Access-Control-Allow-Origin', '*');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.setHeader('X-Accel-Buffering', 'no');
    reply.raw.write(encodeSseFrame({ retry: OP_EVENTS_RECONNECT_HINT_MS }));

    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let keepalive: NodeJS.Timeout | null = null;
    let lifetime: NodeJS.Timeout | null = null;

    const writeFrame = (frame: string): void => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) return;
      if (reply.raw.writableLength > OP_EVENTS_MAX_BUFFER_BYTES) {
        reply.raw.destroy();
        closeStream();
        return;
      }
      reply.raw.write(frame);
    };
    const writeSnapshot = (snapshot: StreamedOperationState, eventId: number): void => {
      const projected = bootstrapView ? {
        opId: snapshot.opId,
        status: snapshot.status,
        ...(snapshot.kind === 'pdf_layout' ? { progress: snapshot.progress } : {}),
      } : toComputeOperation(snapshot);
      writeFrame(encodeSseFrame({ id: eventId, event: 'snapshot', data: { eventId, snapshot: projected } }));
    };
    const closeStream = (): void => {
      if (closed) return;
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
      if (keepalive) clearInterval(keepalive);
      keepalive = null;
      if (lifetime) clearTimeout(lifetime);
      lifetime = null;
      onActiveSseChanged(-1);
      markActivity('sse_closed');
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
    };
    reply.raw.once('close', closeStream);
    if (!trackEventStream(reply.raw, closeStream)) return reply;

    try {
      let signature = JSON.stringify(initial);
      let latestUpdatedAt = initial.updatedAt;
      writeSnapshot(initial, sinceEventId > 0 ? sinceEventId : 0);
      if (isTerminalStatus(initial.status)) return reply;
      keepalive = setInterval(() => writeFrame(': keepalive\n\n'), OP_EVENTS_KEEPALIVE_MS);
      if (ticketed) lifetime = setTimeout(closeStream, OP_EVENTS_STREAM_LIFETIME_MS);
      unsubscribe = await deps.operationEventStream.subscribe({
        opId: params.data.opId,
        sinceEventId,
        onEvent: async (event) => {
          if (closed || event.snapshot.opId !== params.data.opId
            || event.snapshot.updatedAt < latestUpdatedAt) return;
          const nextSignature = JSON.stringify(event.snapshot);
          // State is persisted before its event. If a replay has the same
          // millisecond timestamp but differs from the initial state, confirm
          // it is still the current state before allowing it to move the SSE
          // stream backwards.
          if (event.snapshot.updatedAt === latestUpdatedAt && nextSignature !== signature) {
            const current = await getOpState(params.data.opId);
            if (!current || JSON.stringify(current) !== nextSignature) return;
          }
          latestUpdatedAt = event.snapshot.updatedAt;
          if (nextSignature !== signature) {
            signature = nextSignature;
            markActivity('sse_event');
            writeSnapshot(event.snapshot, event.eventId);
          }
          if (isTerminalStatus(event.snapshot.status)) closeStream();
        },
        onError: (error) => {
          app.log.warn({ opId: params.data.opId, error: toErrorMessage(error) }, 'op events stream loop error');
          closeStream();
        },
      });
      // A replayed terminal event may close the response before subscribe()
      // returns its teardown function. Do not leak that consumer or wait for
      // a close event that has already happened.
      if (closed) {
        unsubscribe();
        unsubscribe = null;
      } else {
        await new Promise<void>((resolve) => reply.raw.once('close', resolve));
      }
    } catch (error) {
      app.log.warn({ opId: params.data.opId, error: toErrorMessage(error) }, 'op events stream loop error');
    } finally {
      closeStream();
    }
    return reply;
  });
}
