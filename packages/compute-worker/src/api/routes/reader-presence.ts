import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import { verifyReaderCommandsToken, verifyReaderStateToken } from '@openreader/tts/playback-token';
import { requireEnv } from '../../infrastructure/config';
import { encodeSseFrame } from '../../operations/sse';
import {
  ReaderNotOpenError,
  READER_APPROVAL_TIMEOUT_MS,
  messageIdSchema,
  readerAnswerSchema,
  readerApprovalRequestSchema,
  readerApprovalResultSchema,
  readerCommandResultSchema,
  readerCommandSchema,
  readerIdSchema,
  readerOutcomeSchema,
  readerPresenceSchema,
  readerUserKeySchema,
  type ReaderPresenceStore,
} from '../../reader/presence';
import type { ComputeWorkerRouteContext } from '../route-context';
import { toErrorMessage } from '../route-context';
import { apiErrorResponseSchema, jsonSchema } from '../schemas';

const KEEPALIVE_MS = 15_000;
/**
 * The token is checked only when the stream opens, so the stream ends after
 * this long and the tab reconnects through Next.js, which checks the session
 * and the app's consent again. A revoked session loses the stream within it.
 */
export const READER_STREAM_LIFETIME_MS = 5 * 60_000;
const errorResponseSchema = jsonSchema(apiErrorResponseSchema);
const userParams = z.object({ userKey: readerUserKeySchema });
const readerParams = userParams.extend({ readerId: readerIdSchema });
const streamQuery = z.object({ token: z.string().min(1).max(1_000) });
const queryParams = userParams.extend({ queryId: messageIdSchema });
const commandParams = userParams.extend({ commandId: messageIdSchema });
/**
 * Each handler parses its input with Zod. Fastify's Ajv would coerce a null
 * selection to an empty string first, so the JSON schemas here only document.
 */
const zodValidates = () => (data: unknown) => ({ value: data });

/**
 * Reader presence and commands for connected apps. Next.js has authorized the
 * user and the app's consent before any of these run. The one exception is the
 * tab's own command stream, which the browser opens here with a short-lived
 * token Next.js signed, so a page left open holds no function on the app's host.
 */
export function registerReaderPresenceRoutes(
  context: ComputeWorkerRouteContext,
  store: ReaderPresenceStore,
  trackEventStream: (stream: ServerResponse, close: () => void) => boolean,
) {
  const { app, releaseHttp, onActiveSseChanged, markActivity } = context;

  app.put('/v1/reader-presence/:userKey/answers/:queryId', {
    validatorCompiler: zodValidates,
    schema: {
      params: jsonSchema(queryParams),
      body: jsonSchema(readerAnswerSchema),
      response: { 204: { type: 'null' }, 400: errorResponseSchema },
    },
  }, async (request, reply) => {
    const params = queryParams.safeParse(request.params);
    const body = readerAnswerSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'Invalid reader answer' });
    await store.answer(params.data.userKey, params.data.queryId, body.data);
    return reply.code(204).send();
  });

  app.put('/v1/reader-presence/:userKey/outcomes/:commandId', {
    validatorCompiler: zodValidates,
    schema: {
      params: jsonSchema(commandParams),
      body: jsonSchema(readerOutcomeSchema),
      response: { 204: { type: 'null' }, 400: errorResponseSchema },
    },
  }, async (request, reply) => {
    const params = commandParams.safeParse(request.params);
    const body = readerOutcomeSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'Invalid reader outcome' });
    await store.outcome(params.data.userKey, params.data.commandId, body.data.outcome);
    return reply.code(204).send();
  });

  app.get('/v1/reader-presence/:userKey', {
    validatorCompiler: zodValidates,
    schema: {
      params: jsonSchema(userParams),
      response: { 200: jsonSchema(readerPresenceSchema), 400: errorResponseSchema, 404: errorResponseSchema },
    },
  }, async (request, reply) => {
    const params = userParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid user key' });
    const presence = await store.read(params.data.userKey);
    if (!presence) return reply.code(404).send({ error: 'No reader is open and sharing' });
    return presence;
  });

  app.post('/v1/reader-presence/:userKey/readers/:readerId/commands', {
    validatorCompiler: zodValidates,
    schema: {
      params: jsonSchema(readerParams),
      body: jsonSchema(readerCommandSchema),
      response: { 200: jsonSchema(readerCommandResultSchema), 400: errorResponseSchema, 404: errorResponseSchema },
    },
  }, async (request, reply) => {
    const params = readerParams.safeParse(request.params);
    const body = readerCommandSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'Invalid reader command' });
    try {
      return await store.command(params.data.userKey, params.data.readerId, body.data);
    } catch (error) {
      if (error instanceof ReaderNotOpenError) return reply.code(404).send({ error: error.message, code: 'READER_NOT_OPEN' });
      throw error;
    }
  });

  app.post('/v1/reader-presence/:userKey/approval', {
    validatorCompiler: zodValidates,
    schema: {
      params: jsonSchema(userParams),
      body: jsonSchema(readerApprovalRequestSchema),
      response: { 200: jsonSchema(readerApprovalResultSchema), 400: errorResponseSchema },
    },
  }, async (request, reply) => {
    const params = userParams.safeParse(request.params);
    const body = readerApprovalRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: 'Invalid approval request' });
    return store.askApproval(params.data.userKey, body.data, READER_APPROVAL_TIMEOUT_MS);
  });

  app.post('/v1/reader-presence/:userKey/answered', {
    validatorCompiler: zodValidates,
    schema: { params: jsonSchema(userParams), response: { 204: { type: 'null' }, 400: errorResponseSchema } },
  }, async (request, reply) => {
    const params = userParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid user key' });
    await store.answered(params.data.userKey);
    return reply.code(204).send();
  });

  const readerStateClaims = (raw: unknown, role: 'publish' | 'observe') => {
    const query = streamQuery.safeParse(raw);
    if (!query.success) throw new Error('Missing reader state token');
    return verifyReaderStateToken(query.data.token, requireEnv('TTS_PLAYBACK_TOKEN_SECRET'), role);
  };

  app.post('/v1/reader-state/changed', {
    validatorCompiler: zodValidates,
    schema: { security: [], querystring: jsonSchema(streamQuery),
      response: { 204: { type: 'null' }, 403: errorResponseSchema, 503: errorResponseSchema } },
  }, async (request, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    let userKey;
    try { ({ userKey } = readerStateClaims(request.query, 'publish')); }
    catch { return reply.code(403).send({ error: 'Invalid reader publisher token' }); }
    try { await store.changed(userKey); }
    catch { return reply.code(503).send({ error: 'Reader state is unavailable' }); }
    return reply.code(204).send();
  });

  app.get('/v1/reader-state/stream', {
    exposeHeadRoute: false,
    validatorCompiler: zodValidates,
    schema: { security: [], querystring: jsonSchema(streamQuery),
      response: { 200: { description: 'Payload-free shared-reader invalidations', content: { 'text/event-stream': { schema: { type: 'string' } } } },
        403: errorResponseSchema, 503: errorResponseSchema } },
  }, async (request, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    let userKey;
    try { ({ userKey } = readerStateClaims(request.query, 'observe')); }
    catch { return reply.code(403).send({ error: 'Invalid reader observer token' }); }
    let active = false;
    let dropped = false;
    let keepalive: ReturnType<typeof setInterval> | undefined;
    let lifetime: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    const close = () => {
      if (dropped) return;
      dropped = true;
      clearInterval(keepalive);
      clearTimeout(lifetime);
      unsubscribe?.();
      if (!active) return;
      onActiveSseChanged(-1);
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
    };
    reply.raw.on('close', close);
    let subscription: Awaited<ReturnType<ReaderPresenceStore['watchChanges']>>;
    try {
      subscription = await store.watchChanges(userKey, () => {
        if (active && !dropped && !reply.raw.write(encodeSseFrame({ event: 'changed', data: {} }))) close();
      });
    } catch {
      return reply.code(503).send({ error: 'Reader state is unavailable' });
    }
    unsubscribe = subscription.unsubscribe;
    if (dropped) { unsubscribe(); return reply; }
    reply.hijack();
    releaseHttp(request);
    if (!trackEventStream(reply.raw, close)) return reply;
    active = true;
    onActiveSseChanged(1);
    reply.raw.setHeader('Access-Control-Allow-Origin', '*');
    reply.raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    reply.raw.setHeader('Cache-Control', 'no-cache, no-transform');
    reply.raw.setHeader('Referrer-Policy', 'no-referrer');
    reply.raw.setHeader('X-Accel-Buffering', 'no');
    reply.raw.write(': ready\n\n');
    void subscription.closed.then(close, close);
    keepalive = setInterval(() => {
      if (!dropped && !reply.raw.write(': keepalive\n\n')) close();
    }, KEEPALIVE_MS);
    lifetime = setTimeout(close, READER_STREAM_LIFETIME_MS);
    return reply;
  });

  app.get('/v1/reader-commands/stream', {
    // A HEAD request would open a subscription in the queue group and swallow a command.
    exposeHeadRoute: false,
    validatorCompiler: zodValidates,
    schema: {
      security: [],
      querystring: jsonSchema(streamQuery),
      response: {
        200: { description: 'Server-sent reader command stream', content: { 'text/event-stream': { schema: { type: 'string' } } } },
        400: errorResponseSchema,
        403: errorResponseSchema,
        503: errorResponseSchema,
      },
    },
  }, async (request, reply) => {
    // The token is the credential, not a cookie, so any origin may read the stream it opens.
    reply.header('Access-Control-Allow-Origin', '*');
    const query = streamQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid reader' });
    let secret: string;
    try {
      secret = requireEnv('TTS_PLAYBACK_TOKEN_SECRET');
    } catch {
      return reply.code(503).send({ error: 'Reader commands are unavailable' });
    }
    let claims: ReturnType<typeof verifyReaderCommandsToken>;
    try {
      claims = verifyReaderCommandsToken(query.data.token, secret);
    } catch {
      return reply.code(403).send({ error: 'Invalid reader token' });
    }
    const params = readerParams.safeParse(claims);
    if (!params.success) return reply.code(400).send({ error: 'Invalid reader' });

    let closed = false;
    let streaming = false;
    let keepalive: ReturnType<typeof setInterval> | null = null;
    let lifetime: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;
    const close = () => {
      if (closed) return;
      closed = true;
      if (keepalive) clearInterval(keepalive);
      if (lifetime) clearTimeout(lifetime);
      unsubscribe?.();
      if (!streaming) return;
      onActiveSseChanged(-1);
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
    };
    reply.raw.on('close', close);

    const send = (event: string, data: unknown) => {
      if (closed || !streaming || reply.raw.writableEnded) return false;
      return reply.raw.write(encodeSseFrame({ event, data })) || !reply.raw.destroyed;
    };
    // Subscribing first lets a failure answer 503 rather than a stream that closes at once and is retried.
    let subscription: Awaited<ReturnType<ReaderPresenceStore['subscribe']>>;
    try {
      subscription = await store.subscribe(params.data.userKey, params.data.readerId, {
        onQuery: async (query) => {
          markActivity('reader_query');
          return send('query', query);
        },
        onCommand: async (command) => {
          markActivity('reader_command');
          return send('command', command);
        },
        onApproval: async (approval) => send('approval', approval),
        onAnswered: () => { send('answered', {}); },
      });
    } catch (error) {
      app.log.warn({ error: toErrorMessage(error) }, 'reader command stream failed');
      return reply.code(503).send({ error: 'Reader commands are unavailable' });
    }
    unsubscribe = () => subscription.unsubscribe();
    reply.hijack();
    releaseHttp(request);
    if (closed) {
      subscription.unsubscribe();
      return reply;
    }
    if (!trackEventStream(reply.raw, close)) return reply;
    streaming = true;
    onActiveSseChanged(1);
    markActivity('reader_commands_started');
    reply.raw.setHeader('Access-Control-Allow-Origin', '*');
    reply.raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    reply.raw.setHeader('Cache-Control', 'no-cache, no-transform');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.setHeader('X-Accel-Buffering', 'no');
    reply.raw.write(': ready\n\n');
    // A replaced NATS connection ends this stream, and the reader reconnects to the new one.
    void subscription.closed.then(close, close);
    keepalive = setInterval(() => {
      if (!closed && !reply.raw.writableEnded) reply.raw.write(': keepalive\n\n');
    }, KEEPALIVE_MS);
    lifetime = setTimeout(close, READER_STREAM_LIFETIME_MS);
    return reply;
  });
}
