import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createOperationEventsToken, createReaderCommandsToken } from '@openreader/tts/playback-token';
import { createComputeWorkerApp } from '../../src/api/app';
import { buildTtsPlaybackOperationKey } from '../../src/operations/keys';
import { PDF_PARSER_VERSION, PDF_PARSER_VERSIONS } from '../../src/operations/contracts';
import { FakeControlPlane } from '../fixtures/fake-control-plane';

const AUTH = { authorization: 'Bearer test-token' };

function snapshotSequence(body: string): Array<{ eventId: number; status: string }> {
  return body.split('\n\n').flatMap((frame) => {
    if (!frame.split('\n').includes('event: snapshot')) return [];
    const id = frame.split('\n').find((line) => line.startsWith('id: '));
    const data = frame.split('\n').find((line) => line.startsWith('data: '));
    if (!id || !data) return [];
    const payload = JSON.parse(data.slice('data: '.length)) as {
      snapshot?: { status?: unknown };
    };
    return typeof payload.snapshot?.status === 'string'
      ? [{ eventId: Number(id.slice('id: '.length)), status: payload.snapshot.status }]
      : [];
  });
}

describe('compute worker API routes', () => {
  let fake: FakeControlPlane;
  let runtime: Awaited<ReturnType<typeof createComputeWorkerApp>>;

  beforeEach(async () => {
    vi.stubEnv('COMPUTE_PDF_JOB_ATTEMPTS', '3');
    vi.stubEnv('COMPUTE_PDF_TIMEOUT_MS', '300000');
    vi.stubEnv('COMPUTE_WHISPER_TIMEOUT_MS', '30000');
    vi.stubEnv('COMPUTE_TTS_PLAYBACK_SEGMENT_TIMEOUT_MS', '30000');
    fake = new FakeControlPlane();
    runtime = await createComputeWorkerApp({
      workerToken: 'test-token',
      disableWorkers: true,
      routeDeps: fake.deps,
    });
  });

  afterEach(async () => {
    await runtime.close();
    vi.unstubAllEnvs();
  });

  test('allows unauthenticated health checks but protects operation routes', async () => {
    const live = await runtime.app.inject({ method: 'GET', url: '/health/live' });
    expect(live.statusCode).toBe(200);

    const protectedRoute = await runtime.app.inject({ method: 'GET', url: '/v1/operations/op-1' });
    expect(protectedRoute.statusCode).toBe(401);
  });

  test('reports resolved numeric worker settings only to bearer-authenticated callers', async () => {
    expect((await runtime.app.inject('/v1/worker-settings')).statusCode).toBe(401);
    const reply = await runtime.app.inject({ url: '/v1/worker-settings', headers: AUTH });
    expect(reply.statusCode).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.json()).toEqual({
      overrides: {},
      values: {
        ttsUpstreamTimeoutMs: 30_000,
        ttsUpstreamMaxRetries: 2,
        ttsCacheMaxSizeBytes: 256 * 1024 * 1024,
        ttsCacheTtlMs: 1_800_000,
        computeWhisperTimeoutMs: 30_000,
        computePdfTimeoutMs: 300_000,
        computePdfJobAttempts: 3,
        computeOpStaleMs: 1_800_000,
      },
    });
  });

  test('allows public playback audio route through bearer auth but requires a signed playback token', async () => {
    const missing = await runtime.app.inject({
      method: 'GET',
      url: '/v1/tts-playback/sessions/session-1/audio',
    });
    expect(missing.statusCode).toBe(400);

    const invalid = await runtime.app.inject({
      method: 'GET',
      url: '/v1/tts-playback/sessions/session-1/audio?token=not-a-token',
    });
    expect(invalid.statusCode).toBe(403);
  });

  test('validates playback cache clear and reclaim scopes', async () => {
    const documentId = 'd'.repeat(64);
    const unversioned = await runtime.app.inject({
      method: 'POST',
      url: '/v1/tts-playback/cache/clear',
      headers: AUTH,
      payload: { storageUserId: 'user-1', documentId, settingsHash: 'abc', namespace: null },
    });
    expect(unversioned.statusCode).toBe(400);

    const missingKeep = await runtime.app.inject({
      method: 'POST',
      url: '/v1/tts-playback/cache/reclaim',
      headers: AUTH,
      payload: { storageUserId: 'user-1', documentId },
    });
    expect(missingKeep.statusCode).toBe(400);

    const reclaim = await runtime.app.inject({
      method: 'POST',
      url: '/v1/tts-playback/cache/reclaim',
      headers: AUTH,
      payload: { storageUserId: 'user-1', documentId, keep: { documentVersion: 3, settingsHash: 'abc' } },
    });
    expect(reclaim.statusCode).toBe(503);

    const usage = await runtime.app.inject({
      method: 'POST',
      url: '/v1/user-storage/usage',
      headers: AUTH,
      payload: { storageUserId: 'user-1', derivedDocumentIds: ['not-a-document'], namespace: null },
    });
    expect(usage.statusCode).toBe(400);
  });

  test('validates operation creation body and returns 400 for invalid payload', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/v1/pdf-layout/jobs',
      headers: AUTH,
      payload: {
        documentId: '',
        namespace: null,
        documentObjectKey: 'openreader/doc.pdf',
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'Bad Request' });
  });

  test('creates operation and fetches state by op id', async () => {
    const documentId = 'c'.repeat(64);
    const create = await runtime.app.inject({
      method: 'POST',
      url: '/v1/pdf-layout/jobs',
      headers: AUTH,
      payload: {
        documentId,
        namespace: null,
        documentObjectKey: `openreader/${documentId}.pdf`,
      },
    });

    expect(create.statusCode).toBe(202);
    const created = create.json();
    expect(created).toMatchObject({
      subject: { kind: 'pdf_layout', documentId, namespace: null },
      status: 'queued',
    });
    expect(created).not.toHaveProperty('opKey');
    expect(created).not.toHaveProperty('jobId');

    const fetch = await runtime.app.inject({
      method: 'GET',
      url: `/v1/operations/${created.opId}`,
      headers: AUTH,
    });

    expect(fetch.statusCode).toBe(200);
    expect(fetch.json()).toMatchObject({ opId: created.opId, status: 'queued' });
  });

  test('creates document preview operations without exposing internal keys', async () => {
    const documentId = '9'.repeat(64);
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/v1/document-previews/jobs',
      headers: AUTH,
      payload: {
        documentId,
        namespace: null,
        documentType: 'pdf',
        sourceObjectKey: `openreader/documents_v1/${documentId}`,
        sourceLastModifiedMs: 12345,
        previewKind: 'card',
      },
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      subject: { kind: 'document_preview', documentId, namespace: null, previewKind: 'card' },
      status: 'queued',
    });
    expect(response.json()).not.toHaveProperty('opKey');
    expect(response.json()).not.toHaveProperty('jobId');
    expect(fake.enqueuedRequests.at(-1)).toMatchObject({
      kind: 'document_preview',
      payload: {
        documentId,
        sourceObjectKey: `openreader/documents_v1/${documentId}`,
        previewKind: 'card',
      },
    });
  });

  test('creates document conversion operations without exposing internal keys', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/v1/document-conversions/docx/jobs',
      headers: AUTH,
      payload: {
        conversionId: 'a'.repeat(64),
        namespace: null,
        sourceObjectKey: 'openreader/document_uploads_temp_v1/users/user-1/upload.bin',
        sourceLastModifiedMs: 12345,
        sourceContentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sourceEtag: 'source-etag',
      },
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      subject: { kind: 'document_conversion', conversionId: 'a'.repeat(64), namespace: null },
      status: 'queued',
    });
    expect(response.json()).not.toHaveProperty('opKey');
    expect(response.json()).not.toHaveProperty('jobId');
    expect(fake.enqueuedRequests.at(-1)).toMatchObject({
      kind: 'document_conversion',
      payload: {
        conversionId: 'a'.repeat(64),
        sourceObjectKey: 'openreader/document_uploads_temp_v1/users/user-1/upload.bin',
      },
    });
  });

  test('downloads a model as an operation and reports it with the model status', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/v1/models/kokoro-82m/download',
      headers: AUTH,
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ subject: { kind: 'model_download', model: 'kokoro-82m' }, status: 'queued' });
    expect(fake.enqueuedRequests.at(-1)).toMatchObject({ kind: 'model_download', payload: { model: 'kokoro-82m' } });

    const status = await runtime.app.inject({ method: 'GET', url: '/v1/models/kokoro-82m', headers: AUTH });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      model: 'kokoro-82m',
      downloading: false,
      operation: { opId: response.json().opId, subject: { kind: 'model_download' } },
    });
    expect(status.json().components.map((component: { name: string }) => component.name))
      .toEqual(['Model weights', 'Voice pack', 'Pronunciation data']);

    const unknown = await runtime.app.inject({ method: 'GET', url: '/v1/models/other', headers: AUTH });
    expect(unknown.statusCode).toBe(400);
    const cancel = () => runtime.app.inject({ method: 'POST', url: '/v1/models/kokoro-82m/cancel', headers: AUTH });
    expect((await cancel()).json()).toEqual({ cancelled: true });
    expect(fake.getState(response.json().opId)).toMatchObject({
      status: 'failed', error: { code: 'MODEL_DOWNLOAD_CANCELLED' },
    });
    const idle = await cancel();
    expect(idle.json()).toEqual({ cancelled: false });
  });

  test('reuses idempotent PDF requests and replaces them only with an explicit token', async () => {
    const documentId = 'e'.repeat(64);
    const payload = {
      documentId,
      namespace: null,
      documentObjectKey: `openreader/${documentId}.pdf`,
    };
    const create = (body: typeof payload & { replaceToken?: string }) => runtime.app.inject({
      method: 'POST',
      url: '/v1/pdf-layout/jobs',
      headers: AUTH,
      payload: body,
    });

    const initial = (await create(payload)).json();
    const reused = (await create(payload)).json();
    const replacement = (await create({ ...payload, replaceToken: 'replace-1' })).json();

    expect(reused.opId).toBe(initial.opId);
    expect(replacement.opId).not.toBe(initial.opId);
    expect(replacement.subject).toEqual(initial.subject);
  });

  test('creates TTS playback operations without exposing internal keys', async () => {
    const documentId = 'b'.repeat(64);
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/v1/tts-playback/sessions/jobs',
      headers: AUTH,
      payload: {
        sessionId: 'playback-session-1',
        userId: 'user-1',
        storageUserId: 'user-1',
        documentId,
        documentVersion: 123,
        readerType: 'pdf',
        settingsHash: 'settings-hash',
        settingsJson: { voice: 'alloy' },
        planObjectKey: 'plans/playback-session-1.json',
        planning: {
          selectedOrdinal: 4,
          maxBlockLength: 500,
          enforceSourceBoundaries: true,
          language: 'en',
          documentSource: {
            namespace: null,
            extent: 'section',
          },
        },
      },
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      subject: { kind: 'tts_playback', documentId, sessionId: 'playback-session-1' },
      status: 'queued',
    });
    expect(response.json()).not.toHaveProperty('opKey');
    expect(fake.enqueuedRequests.at(-1)).toMatchObject({
      kind: 'tts_playback',
      payload: {
        planning: {
          selectedOrdinal: 4,
          documentSource: {
            namespace: null,
            extent: 'section',
          },
        },
      },
    });
  });

  test('rejects TTS playback operations without a worker-plan ordinal', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/v1/tts-playback/sessions/jobs',
      headers: AUTH,
      payload: {
        sessionId: 'playback-session-missing-ordinal',
        userId: 'user-1',
        storageUserId: 'user-1',
        documentId: 'c'.repeat(64),
        documentVersion: 123,
        readerType: 'pdf',
        settingsHash: 'settings-hash',
        settingsJson: { voice: 'alloy' },
        planObjectKey: 'plans/playback-session-missing-ordinal.json',
        planning: {
          maxBlockLength: 500,
          enforceSourceBoundaries: true,
          language: 'en',
          documentSource: {
            namespace: null,
            extent: 'section',
          },
        },
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: 'TTS playback operation requires a worker-plan ordinal',
    });
  });

  test('resolving a plan reports an active operation but not an abandoned one', async () => {
    const payload = {
      userId: 'user-1',
      storageUserId: 'user-1',
      documentId: 'e'.repeat(64),
      documentVersion: 123,
      readerType: 'pdf',
      settingsHash: 'settings-hash',
      settingsJson: { providerRef: 'p', providerType: 'openai', ttsModel: 'm', voice: 'v', nativeSpeed: 1 },
      planning: { maxBlockLength: 500, enforceSourceBoundaries: true, language: 'en', documentSource: { namespace: null, extent: 'document' } },
    };
    const resolve = () => runtime.app.inject({ method: 'POST', url: '/v1/tts-playback/plans/resolve', headers: AUTH, payload });
    expect((await resolve()).json()).toBeNull();
    const created = await runtime.app.inject({ method: 'POST', url: '/v1/tts-playback/plans/jobs', headers: AUTH, payload });
    expect((await resolve()).json()).toMatchObject({ opId: created.json().opId, status: 'queued' });

    const later = Date.now() + 365 * 24 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      const abandoned = (await resolve()).json();
      expect(abandoned === null || !['queued', 'running'].includes(abandoned.status)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  test('resolving a plan refuses a held plan from another layout', async () => {
    const payload = {
      userId: 'user-1',
      storageUserId: 'user-1',
      documentId: 'e'.repeat(64),
      documentVersion: 123,
      readerType: 'pdf',
      settingsHash: 'settings-hash',
      settingsJson: { providerRef: 'p', providerType: 'openai', ttsModel: 'm', voice: 'v', nativeSpeed: 1 },
      planning: { enforceSourceBoundaries: true, documentSource: { namespace: null, extent: 'document', layoutRevision: 'after-redo' } },
      planObjectKey: 'plans/from-the-earlier-layout.json',
    };
    const response = await runtime.app.inject({ method: 'POST', url: '/v1/tts-playback/plans/resolve', headers: AUTH, payload });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'PLAN_LAYOUT_CHANGED' });
  });

  test('creates isolated TTS playback plan operations', async () => {
    const documentId = 'f'.repeat(64);
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/v1/tts-playback/plans/jobs',
      headers: AUTH,
      payload: {
        userId: 'user-1',
        storageUserId: 'user-1',
        documentId,
        documentVersion: 123,
        readerType: 'pdf',
        settingsHash: 'settings-hash',
        settingsJson: { providerRef: 'p', providerType: 'openai', ttsModel: 'm', voice: 'v', nativeSpeed: 1 },
        planning: {
          maxBlockLength: 500,
          enforceSourceBoundaries: true,
          language: 'en',
          documentSource: {
            namespace: null,
            extent: 'document',
          },
        },
      },
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      subject: { kind: 'tts_playback_plan', documentId, settingsHash: 'settings-hash' },
      status: 'queued',
    });
    expect(fake.enqueuedRequests.at(-1)).toMatchObject({
      kind: 'tts_playback_plan',
      payload: {
        documentId,
        planning: {
          documentSource: {
            namespace: null,
            extent: 'document',
          },
        },
      },
    });
  });

  test('resolves the current PDF artifact and operation without exposing parser identity', async () => {
    const documentId = 'a'.repeat(64);
    const create = await runtime.app.inject({
      method: 'POST',
      url: '/v1/pdf-layout/jobs',
      headers: AUTH,
      payload: {
        documentId,
        namespace: null,
        documentObjectKey: `openreader/${documentId}.pdf`,
      },
    });
    expect(create.statusCode).toBe(202);

    const artifactKey = `openreader/documents_v1/parsed_v2/${documentId}/${encodeURIComponent(PDF_PARSER_VERSION)}.json`;
    fake.seedArtifact(artifactKey);
    const resolve = await runtime.app.inject({
      method: 'POST',
      url: '/v1/pdf-layout/resolve',
      headers: AUTH,
      payload: {
        documentId,
        namespace: null,
        documentObjectKey: `openreader/${documentId}.pdf`,
      },
    });

    expect(resolve.statusCode).toBe(200);
    expect(resolve.json()).toMatchObject({
      artifact: { objectKey: artifactKey },
      operation: {
        subject: { kind: 'pdf_layout', documentId, namespace: null },
      },
    });
    expect(resolve.json().operation).not.toHaveProperty('opKey');
  });

  test('resolves a current PDF artifact after operation state has expired', async () => {
    const documentId = 'd'.repeat(64);
    const artifactKey = `openreader/documents_v1/parsed_v2/${documentId}/${encodeURIComponent(PDF_PARSER_VERSION)}.json`;
    fake.seedArtifact(artifactKey);

    const resolve = await runtime.app.inject({
      method: 'POST',
      url: '/v1/pdf-layout/resolve',
      headers: AUTH,
      payload: {
        documentId,
        namespace: null,
        documentObjectKey: `openreader/${documentId}.pdf`,
      },
    });

    expect(resolve.statusCode).toBe(200);
    expect(resolve.json()).toEqual({
      artifact: { objectKey: artifactKey, layoutRevision: null, parserVersion: PDF_PARSER_VERSION },
      currentParserVersion: PDF_PARSER_VERSION,
      operation: null,
    });
  });

  test('resolves the layout a reader is pinned to, and waits for a pinned current parse', async () => {
    const documentId = 'f'.repeat(64);
    const older = 'older-parser@1';
    fake.seedArtifact(`openreader/documents_v1/parsed_v2/${documentId}/${encodeURIComponent(older)}.json`);
    const resolve = async (parserVersion: string) => (await runtime.app.inject({
      method: 'POST', url: '/v1/pdf-layout/resolve', headers: AUTH,
      payload: { documentId, namespace: null, documentObjectKey: `openreader/${documentId}.pdf`, parserVersion },
    })).json();

    expect(await resolve(older)).toMatchObject({ artifact: { parserVersion: older }, currentParserVersion: PDF_PARSER_VERSION });
    // A reader without a pin opens the newest layout stored.
    const previous = PDF_PARSER_VERSIONS[1];
    fake.seedArtifact(`openreader/documents_v1/parsed_v2/${documentId}/${encodeURIComponent(previous)}.json`);
    const unpinned = (await runtime.app.inject({
      method: 'POST', url: '/v1/pdf-layout/resolve', headers: AUTH,
      payload: { documentId, namespace: null, documentObjectKey: `openreader/${documentId}.pdf` },
    })).json();
    expect(unpinned).toMatchObject({ artifact: { parserVersion: previous }, operation: null });
    // After an update the reader waits for the current parse instead of reopening the older layout.
    expect(await resolve(PDF_PARSER_VERSION)).toMatchObject({ artifact: null, operation: null });
  });

  test('parses again when a succeeded layout operation has lost its layout', async () => {
    const layoutRequest = (documentId: string, url: string) => runtime.app.inject({
      method: 'POST',
      url,
      headers: AUTH,
      payload: { documentId, namespace: null, documentObjectKey: `openreader/${documentId}.pdf` },
    });
    const artifactKey = (documentId: string) => `openreader/documents_v1/parsed_v2/${documentId}/${encodeURIComponent(PDF_PARSER_VERSION)}.json`;
    const succeeded = async (documentId: string) => {
      const opId = (await layoutRequest(documentId, '/v1/pdf-layout/jobs')).json().opId as string;
      fake.seedState({ ...fake.getState(opId)!, status: 'succeeded', result: { parsedObjectKey: artifactKey(documentId) } });
      return opId;
    };

    // Orphan cleanup removed the layout: the old operation is neither reported nor reused.
    const removed = 'e'.repeat(64);
    const staleOpId = await succeeded(removed);
    expect((await layoutRequest(removed, '/v1/pdf-layout/resolve')).json()).toEqual({ artifact: null, currentParserVersion: PDF_PARSER_VERSION, operation: null });
    const replacement = (await layoutRequest(removed, '/v1/pdf-layout/jobs')).json();
    expect(replacement).toMatchObject({ status: 'queued' });
    expect(replacement.opId).not.toBe(staleOpId);
    expect((await layoutRequest(removed, '/v1/pdf-layout/jobs')).json().opId).toBe(replacement.opId);
    expect((await layoutRequest(removed, '/v1/pdf-layout/resolve')).json()).toMatchObject({
      artifact: null,
      operation: { opId: replacement.opId, status: 'queued' },
    });

    // A present layout keeps its operation, and a storage error is not treated as missing.
    const kept = 'f'.repeat(64);
    const keptOpId = await succeeded(kept);
    fake.seedArtifact(artifactKey(kept));
    expect((await layoutRequest(kept, '/v1/pdf-layout/resolve')).json()).toMatchObject({
      artifact: { objectKey: artifactKey(kept) },
      operation: { opId: keptOpId, status: 'succeeded' },
    });
    expect((await layoutRequest(kept, '/v1/pdf-layout/jobs')).json().opId).toBe(keptOpId);
    fake.unreadableArtifactKeys.add(artifactKey(kept));
    expect((await layoutRequest(kept, '/v1/pdf-layout/jobs')).json().opId).toBe(keptOpId);
    expect((await layoutRequest(kept, '/v1/pdf-layout/resolve')).statusCode).toBe(500);
  });

  test('returns not found for unknown operation and event stream lookups', async () => {
    const opResponse = await runtime.app.inject({
      method: 'GET',
      url: '/v1/operations/missing',
      headers: AUTH,
    });
    expect(opResponse.statusCode).toBe(404);

    const eventsResponse = await runtime.app.inject({
      method: 'GET',
      url: '/v1/operations/missing/events',
      headers: AUTH,
    });
    expect(eventsResponse.statusCode).toBe(404);
  });

  test('streams initial SSE snapshot for terminal operation and honors cursor id', async () => {
    fake.seedState({
      opId: 'op-terminal',
      opKey: 'k-terminal',
      kind: 'pdf_layout',
      jobId: 'job-op-terminal',
      status: 'succeeded',
      queuedAt: 1000,
      updatedAt: 2000,
      result: { parsedObjectKey: 'openreader/parsed.json' },
    });

    const stream = await runtime.app.inject({
      method: 'GET',
      url: '/v1/operations/op-terminal/events?sinceEventId=7',
      headers: AUTH,
    });

    expect(stream.statusCode).toBe(200);
    expect(stream.headers['content-type']).toContain('text/event-stream');
    expect(stream.body).toContain('event: snapshot');
    expect(stream.body).toContain('id: 7');
    expect(stream.body).toContain('"status":"succeeded"');
  });

  test('authorizes a direct worker event ticket for only its operation and purpose', async () => {
    const now = Date.now();
    const secret = 'unit-test-worker-operation-signing-key';
    vi.stubEnv('TTS_PLAYBACK_TOKEN_SECRET', secret);
    fake.seedState({
      opId: 'op-ticket', opKey: 'k-ticket', kind: 'pdf_layout', jobId: 'job-ticket',
      status: 'succeeded', queuedAt: now - 500, updatedAt: now,
      result: { parsedObjectKey: 'internal-layout-object' },
    });
    const ticket = (opId: string, exp: number, view: 'operation' | 'reader-bootstrap' = 'operation') =>
      createOperationEventsToken({ opId, exp, view }, secret);
    const open = (token: string) => runtime.app.inject({
      method: 'GET', url: `/v1/operations/op-ticket/events?token=${encodeURIComponent(token)}&sinceEventId=7`,
      headers: { origin: 'https://app.example' },
    });
    const response = await open(ticket('op-ticket', now + 60_000));
    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe('*');
    expect(response.headers['cache-control']).toContain('no-store');
    expect(snapshotSequence(response.body)).toEqual([{ eventId: 7, status: 'succeeded' }]);

    expect((await open(ticket('different-op', now + 60_000))).statusCode).toBe(403);
    expect((await open(ticket('op-ticket', now - 1))).statusCode).toBe(403);
    expect((await open(createReaderCommandsToken({ userKey: 'user', readerId: 'reader', exp: now + 60_000 }, secret))).statusCode).toBe(403);
    expect((await runtime.app.inject({ method: 'GET', url: '/v1/operations/op-ticket/events' })).statusCode).toBe(401);
    expect((await runtime.app.inject({ method: 'GET', url: `/v1/operations/op-ticket?token=${ticket('op-ticket', now + 60_000)}` })).statusCode).toBe(401);

    const restricted = await open(ticket('op-ticket', now + 60_000, 'reader-bootstrap'));
    expect(snapshotSequence(restricted.body)).toEqual([{ eventId: 7, status: 'succeeded' }]);
    expect(restricted.body).not.toContain('internal-layout-object');
    expect(restricted.body).not.toContain('"subject"');
  });

  test('cleans up a subscription that replays completion before returning its teardown', async () => {
    const now = Date.now();
    const initial = {
      opId: 'op-gap', opKey: 'k-gap', kind: 'pdf_layout' as const,
      jobId: 'job-gap', status: 'running' as const, queuedAt: now, updatedAt: now,
    };
    fake.seedState(initial);
    const stop = vi.fn();
    vi.spyOn(fake.deps.operationEventStream, 'subscribe').mockImplementationOnce(async ({ onEvent }) => {
      await onEvent({ eventId: 1, snapshot: { ...initial, status: 'queued', updatedAt: now - 1 } });
      await onEvent({ eventId: 2, snapshot: { ...initial, status: 'succeeded', updatedAt: now + 1 } });
      return stop;
    });
    const stream = await runtime.app.inject({ method: 'GET', url: '/v1/operations/op-gap/events', headers: AUTH });
    expect(snapshotSequence(stream.body)).toEqual([
      { eventId: 0, status: 'running' },
      { eventId: 2, status: 'succeeded' },
    ]);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  });

  test('does not replace the initial operation snapshot with an older equal-time replay', async () => {
    const now = Date.now();
    const initial = {
      opId: 'op-equal-time', opKey: 'k-equal-time', kind: 'pdf_layout' as const,
      jobId: 'job-equal-time', status: 'running' as const, queuedAt: now, updatedAt: now,
    };
    fake.seedState(initial);
    const stop = vi.fn();
    vi.spyOn(fake.deps.operationEventStream, 'subscribe').mockImplementationOnce(async ({ onEvent }) => {
      await onEvent({ eventId: 1, snapshot: { ...initial, status: 'queued' } });
      const succeeded = { ...initial, status: 'succeeded' as const };
      fake.seedState(succeeded);
      await onEvent({ eventId: 2, snapshot: succeeded });
      return stop;
    });
    const stream = await runtime.app.inject({
      method: 'GET', url: '/v1/operations/op-equal-time/events', headers: AUTH,
    });
    expect(snapshotSequence(stream.body)).toEqual([
      { eventId: 0, status: 'running' },
      { eventId: 2, status: 'succeeded' },
    ]);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  });

  test('streams TTS playback completed-count progress in SSE snapshots', async () => {
    const now = Date.now();
    fake.seedState({
      opId: 'op-tts-progress',
      opKey: buildTtsPlaybackOperationKey({
        sessionId: 'playback-session-progress',
        storageUserId: 'storage-progress',
        documentId: 'doc-progress',
        documentVersion: 1,
        readerType: 'epub',
        settingsHash: 'settings-progress',
        planObjectKey: 'plans/doc-progress/settings-progress.json',
      }),
      kind: 'tts_playback',
      jobId: 'job-op-tts-progress',
      status: 'succeeded',
      queuedAt: now,
      updatedAt: now,
      progress: {
        completedThroughOrdinal: 8,
        completedCount: 7,
        plannedCount: 14,
      },
    });

    const stream = await runtime.app.inject({
      method: 'GET',
      url: '/v1/operations/op-tts-progress/events',
      headers: AUTH,
    });

    expect(stream.statusCode).toBe(200);
    expect(stream.body).toContain('"completedThroughOrdinal":8');
    expect(stream.body).toContain('"completedCount":7');
    expect(stream.body).toContain('"plannedCount":14');
  });

  test('marks stale running playback and pdf ops failed during request-time orphan recovery but leaves queued ops on the conservative path', async () => {
    const now = Date.now();
    fake.seedState({
      opId: 'op-stale-playback-running',
      opKey: 'k-stale-playback-running',
      kind: 'tts_playback',
      jobId: 'job-op-stale-playback-running',
      status: 'running',
      queuedAt: 1,
      updatedAt: now - 40_000,
    });
    fake.seedState({
      opId: 'op-stale-playback-queued',
      opKey: 'k-stale-playback-queued',
      kind: 'tts_playback',
      jobId: 'job-op-stale-playback-queued',
      status: 'queued',
      queuedAt: 1,
      updatedAt: now - 40_000,
    });
    fake.seedState({
      opId: 'op-stale-pdf-running',
      opKey: 'k-stale-pdf-running',
      kind: 'pdf_layout',
      jobId: 'job-op-stale-pdf-running',
      status: 'running',
      queuedAt: 1,
      updatedAt: now - 310_000,
    });
    fake.seedState({
      opId: 'op-stale-pdf-queued',
      opKey: 'k-stale-pdf-queued',
      kind: 'pdf_layout',
      jobId: 'job-op-stale-pdf-queued',
      status: 'queued',
      queuedAt: 1,
      updatedAt: now - 310_000,
    });

    // GET /v1/operations/:opId resolves via getOpState(), which first awaits the shared
    // orphanRecoveryPromise path through ensureOrphanedOpRecovery().
    const fetch = await runtime.app.inject({
      method: 'GET',
      url: '/v1/operations/op-stale-playback-running',
      headers: AUTH,
    });

    expect(fetch.statusCode).toBe(200);
    expect(fetch.json()).toMatchObject({
      opId: 'op-stale-playback-running',
      status: 'failed',
      error: {
        code: 'WORKER_ORPHANED_OP',
      },
    });
    expect(fake.getState('op-stale-playback-running')).toMatchObject({
      status: 'failed',
      error: {
        code: 'WORKER_ORPHANED_OP',
      },
    });
    expect(fake.getState('op-stale-playback-queued')).toMatchObject({
      status: 'queued',
    });
    expect(fake.getState('op-stale-pdf-running')).toMatchObject({
      status: 'failed',
      error: {
        code: 'WORKER_ORPHANED_OP',
      },
    });
    expect(fake.getState('op-stale-pdf-queued')).toMatchObject({
      status: 'queued',
    });
  });
});
