import Fastify from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { registerDocumentJobRoutes } from '../../src/api/routes/document-jobs';
import { registerHealthRoutes } from '../../src/api/routes/health';
import { registerPlaybackExportRoutes, registerPlaybackExportSessionRoutes } from '../../src/api/routes/playback/exports';
import { registerPlaybackSessionRoutes } from '../../src/api/routes/playback/sessions';
import type { PlaybackSessionController } from '../../src/api/playback/session-controller';
import type { PlaybackSessionReadModel } from '../../src/api/playback/session-read-model';
import type { ComputeWorkerRouteContext } from '../../src/api/route-context';

describe('compute worker domain route registrars', () => {
  const apps: ReturnType<typeof Fastify>[] = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  test('registers health routes without booting unrelated route domains', async () => {
    const app = Fastify();
    apps.push(app);
    registerHealthRoutes({
      app,
      getNatsConnected: () => false,
      getWorkerSettings: () => { throw new Error('Unexpected worker settings request'); },
    } as unknown as ComputeWorkerRouteContext);

    await expect(app.inject({ method: 'GET', url: '/health/live' })).resolves.toMatchObject({ statusCode: 200 });
    await expect(app.inject({ method: 'GET', url: '/health/ready' })).resolves.toMatchObject({
      statusCode: 200,
      body: JSON.stringify({ ok: true, natsConnected: false }),
    });
    await expect(app.inject({ method: 'GET', url: '/v1/operations/op-1' })).resolves.toMatchObject({ statusCode: 404 });
  });

  test('replaces a succeeded preview or DOCX conversion only once storage confirms its file is gone', async () => {
    const documentId = 'c'.repeat(64);
    const cases = [
      {
        url: '/v1/document-previews/jobs',
        payload: {
          documentId, namespace: null, documentType: 'pdf',
          sourceObjectKey: `openreader/documents_v1/${documentId}`, sourceLastModifiedMs: 12345, previewKind: 'card',
        },
      },
      {
        url: '/v1/document-conversions/docx/jobs',
        payload: {
          conversionId: 'd'.repeat(64), namespace: null,
          sourceObjectKey: 'openreader/document_uploads_temp_v1/users/user-1/upload.bin', sourceLastModifiedMs: 12345,
          sourceContentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sourceEtag: 'source-etag',
        },
      },
    ];
    const missing = Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    const outcomes = [[missing, 'op-stale'], ['null', 'op-stale'], [new Error('storage unavailable'), undefined]] as const;
    for (const { url, payload } of cases) {
      for (const [read, replaceOpId] of outcomes) {
        const app = Fastify();
        apps.push(app);
        const replaced: Array<string | undefined> = [];
        registerDocumentJobRoutes({
          app,
          s3Prefix: 'openreader',
          ensureOrphanedOpRecovery: async () => {},
          storage: {
            // Stored metadata that parses to null is invalid, like a missing file.
            readObject: async () => { if (typeof read === 'string') return Buffer.from(read); throw read; },
            objectExists: async () => { if (typeof read === 'string') return true; throw read; },
          },
          deps: {
            operationStateStore: {
              getOpIndex: async () => ({ opId: 'op-stale' }),
              getOpState: async () => ({ opId: 'op-stale', status: 'succeeded' }),
            },
            orchestrator: {
              enqueueOrReuse: async (request: { kind: string; opKey: string }, options: { replaceOpId?: string }) => {
                replaced.push(options.replaceOpId);
                return { ...request, opId: 'op-new', jobId: 'job-new', status: 'queued', queuedAt: 1, updatedAt: 1 };
              },
            },
          },
        } as unknown as ComputeWorkerRouteContext);

        expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(202);
        expect(replaced).toEqual([replaceOpId]);
      }
    }
  });

  test('cancels an export session only for the run the caller observed', async () => {
    const app = Fastify();
    apps.push(app);
    let session = { sessionId: 'session-1', status: 'running', generationRunId: 'run-2', sessionInstanceId: 'instance-1' };
    const patches: Array<{ expectedRunId: string | null }> = [];
    registerPlaybackExportSessionRoutes({
      app,
      storage: {},
      playbackStorage: {
        sessions: {
          getSession: async () => session,
          patchSessionIfGenerationRun: async (_id: string, expectedRunId: string | null, patch: { status: string }) => {
            patches.push({ expectedRunId });
            if (expectedRunId !== session.generationRunId) return false;
            session = { ...session, status: patch.status };
            return true;
          },
        },
      },
    } as unknown as ComputeWorkerRouteContext, {} as PlaybackSessionReadModel);

    const stale = await app.inject({
      method: 'POST',
      url: '/v1/tts-playback/sessions/session-1/cancel',
      payload: { generationRunId: 'run-1' },
    });
    expect(stale.json()).toEqual({ sessionId: 'session-1', canceled: false, status: 'running' });

    const current = await app.inject({
      method: 'POST',
      url: '/v1/tts-playback/sessions/session-1/cancel',
      payload: { generationRunId: 'run-2' },
    });
    expect(current.json()).toEqual({ sessionId: 'session-1', canceled: true, status: 'canceled' });
    expect(patches).toEqual([{ expectedRunId: 'run-1' }, { expectedRunId: 'run-2' }]);
  });

  test('deletes one export artifact and nothing outside it', async () => {
    const app = Fastify();
    apps.push(app);
    const documentId = 'a'.repeat(64);
    const root = `openreader/tts_playback_exports_v1/users/user-1/docs/${documentId}/`;
    const objects = new Set([
      `${root}abcdef12/artifact-build-1.mp3`,
      `${root}abcdef12/metadata.json`,
      `${root}abcdef1234/metadata.json`,
      `openreader/tts_playback_segments_audio_v1/users/user-1/docs/${documentId}/1/settings-1/0.mp3`,
    ]);
    registerPlaybackExportRoutes({
      app,
      s3Prefix: 'openreader',
      storage: {
        listPrefix: async (prefix: string) => [...objects].filter((key) => key.startsWith(prefix)),
        deleteObject: async (key: string) => { objects.delete(key); },
      },
    } as unknown as ComputeWorkerRouteContext);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/v1/tts-playback/exports/abcdef12?storageUserId=user-1&documentId=${documentId}`,
    });
    expect(deleted.json()).toEqual({ deletedObjects: 2 });
    expect([...objects]).toEqual([
      `${root}abcdef1234/metadata.json`,
      `openreader/tts_playback_segments_audio_v1/users/user-1/docs/${documentId}/1/settings-1/0.mp3`,
    ]);

    const escaped = await app.inject({
      method: 'DELETE',
      url: `/v1/tts-playback/exports/abcdef12%2F..?storageUserId=user-1&documentId=${documentId}`,
    });
    expect(escaped.statusCode).toBe(400);
  });

  test('summarizes export progress per plan chapter from the cache scope alone', async () => {
    const app = Fastify();
    apps.push(app);
    const plan = {
      schemaVersion: 1,
      segments: [
        { ordinal: 0, text: 'One.', locator: { readerType: 'pdf', page: 1 } },
        { ordinal: 1, text: 'Two.', locator: { readerType: 'pdf', page: 1 } },
        { ordinal: 2, text: 'Three.', locator: { readerType: 'pdf', page: 2 } },
      ],
    };
    const planObjectKey = `openreader/tts_playback_plan_v1/${'a'.repeat(64)}/3/pdf/sig.json`;
    const scopes: unknown[] = [];
    registerPlaybackExportSessionRoutes({
      app,
      s3Prefix: 'openreader',
      storage: { readObject: async (key: string) => Buffer.from(JSON.stringify(key.endsWith('.outline.json')
        ? { schemaVersion: 1, storageUserId: 'user-1', outline: [
          { title: 'Introduction', depth: 0, target: { readerType: 'pdf', page: 1 } },
          { title: 'Results', depth: 0, target: { readerType: 'pdf', page: 2 } },
        ] } : plan)) },
    } as unknown as ComputeWorkerRouteContext, {
      listSegmentStates: async (scope: unknown) => {
        scopes.push(scope);
        return new Map([
          [0, { status: 'completed', durationMs: 1_500 }],
          [1, { status: 'error', message: 'fetch failed', code: null }],
          [2, { status: 'generating' }],
        ]);
      },
    } as unknown as PlaybackSessionReadModel);
    const scope = { storageUserId: 'user-1', documentId: 'a'.repeat(64), documentVersion: 3, settingsHash: 'settings-1' };

    const foreignPlan = await app.inject({
      method: 'POST',
      url: '/v1/tts-playback/exports/progress',
      payload: { ...scope, planObjectKey: `openreader/tts_playback_plan_v1/${'b'.repeat(64)}/3/pdf/sig.json` },
    });
    expect(foreignPlan.statusCode).toBe(400);
    const escapedPlan = await app.inject({
      method: 'POST',
      url: '/v1/tts-playback/exports/progress',
      payload: { ...scope, planObjectKey: `openreader/tts_playback_plan_v1/${'a'.repeat(64)}/../${'b'.repeat(64)}/3/pdf/sig.json` },
    });
    expect(escapedPlan.statusCode).toBe(400);

    // No session lookup: an expired export session still reports progress.
    const response = await app.inject({
      method: 'POST',
      url: '/v1/tts-playback/exports/progress',
      payload: { ...scope, planObjectKey },
    });
    expect(scopes).toEqual([scope]);

    expect(response.json()).toMatchObject({
      plannedSegments: 3,
      completedSegments: 1,
      skippedSegments: 1,
      lastSkipError: { message: 'fetch failed', code: null },
      chapters: [
        { index: 0, title: 'Introduction', page: 1, plannedSegments: 2, completedSegments: 1, skippedSegments: 1, durationMs: 1_500 },
        { index: 1, title: 'Results', page: 2, plannedSegments: 1, completedSegments: 0, generatingSegments: 1 },
      ],
    });
  });

  test('lists completed audio for a plan scope before any playback session exists', async () => {
    const app = Fastify();
    apps.push(app);
    const documentId = 'a'.repeat(64);
    const planObjectKey = `openreader/tts_playback_plan_v1/${documentId}/3/pdf/sig.json`;
    const scopes: unknown[] = [];
    registerPlaybackSessionRoutes({
      app,
      s3Prefix: 'openreader',
      getOpState: async () => null,
    } as unknown as ComputeWorkerRouteContext, {
      readPlanSegments: async (key: string) => (key === planObjectKey
        ? [{ ordinal: 0, text: 'One.' }, { ordinal: 1, text: 'Two.' }, { ordinal: 2, text: 'Three.' }]
        : null),
      listSegmentStates: async (scope: unknown, planLength: number) => {
        scopes.push({ scope, planLength });
        return new Map([
          [2, { status: 'completed', durationMs: 900 }],
          [0, { status: 'completed', durationMs: 1_500 }],
          [1, { status: 'generating' }],
        ]);
      },
    } as unknown as PlaybackSessionReadModel, {} as PlaybackSessionController);
    const scope = { storageUserId: 'user-1', documentId, documentVersion: 3, settingsHash: 'settings-1' };

    const foreignPlan = await app.inject({
      method: 'POST',
      url: '/v1/tts-playback/segments/completed',
      payload: { ...scope, planObjectKey: `openreader/tts_playback_plan_v1/${'b'.repeat(64)}/3/pdf/sig.json` },
    });
    expect(foreignPlan.statusCode).toBe(400);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/tts-playback/segments/completed',
      payload: { ...scope, planObjectKey },
    });
    expect(response.json()).toEqual({
      segments: [{ ordinal: 0, durationMs: 1_500 }, { ordinal: 2, durationMs: 900 }],
    });
    expect(scopes).toEqual([{ scope, planLength: 3 }]);
  });
});
