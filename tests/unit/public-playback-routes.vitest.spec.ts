import { NextRequest } from 'next/server';
import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  bootstrap: vi.fn(), start: vi.fn(), cursor: vi.fn(), timeline: vi.fn(),
  audioUrl: vi.fn(), refusal: vi.fn(),
  documentId: 'a'.repeat(64),
}));
vi.mock('@/lib/server/api/principal', () => ({
  resolveApiPrincipal: async () => ({ userId: 'owner', scopes: ['documents:read', 'audio:generate'] }),
}));
vi.mock('@/lib/server/documents/blobstore', () => ({ isValidDocumentId: (id: string) => id === mocks.documentId }));
vi.mock('@/lib/server/reader/bootstrap', () => ({ resolveOwnedReaderPreparation: mocks.bootstrap }));
vi.mock('@/lib/server/tts/segments-auth', () => ({
  resolveUserDocumentScope: async () => ({ storageUserId: 'owner', documentVersion: 1, readerType: 'pdf' }),
}));
vi.mock('@/lib/server/tts/playback-sessions', () => ({
  resolveOwnedTtsPlaybackSession: async () => ({
    userId: 'owner', storageUserId: 'owner', documentId: mocks.documentId, documentVersion: 1,
    readerType: 'pdf', sessionId: 'session',
  }),
}));
vi.mock('@/lib/server/tts/canonical-playback-session', () => ({
  prepareCanonicalPlaybackSession: mocks.start, buildWorkerPlaybackAudioUrl: mocks.audioUrl,
}));
vi.mock('@/lib/server/tts/playback-request', () => ({
  parseTtsPlaybackRequestBody: () => ({ generationExtent: 'window' }),
  validateTtsPlaybackSessionStartOrdinal: () => null,
}));
vi.mock('@/lib/server/compute-worker/client', () => ({
  computeWorkerRefusal: mocks.refusal, isComputeWorkerUnavailableError: () => false,
}));
vi.mock('@/lib/server/tts/canonical-playback-cursor', () => ({ updateCanonicalPlaybackCursor: mocks.cursor }));
vi.mock('@/lib/server/tts/canonical-playback-timeline', () => ({ readCanonicalPlaybackTimeline: mocks.timeline }));

import { ComputeAdmissionLimitedError } from '@/lib/server/compute-limits/run-admitted';
import { POST as prepare } from '@/app/api/v1/documents/[id]/playback/prepare/route';
import { POST as start } from '@/app/api/v1/documents/[id]/playback/sessions/route';
import { POST as cursor } from '@/app/api/v1/documents/[id]/playback/sessions/[sessionId]/cursor/route';
import { GET as timeline } from '@/app/api/v1/documents/[id]/playback/sessions/[sessionId]/timeline/route';

const context = { params: Promise.resolve({ id: mocks.documentId, sessionId: 'session' }) };
const request = (suffix: string, body?: object) => new NextRequest(
  'http://localhost/api/v1/documents/' + mocks.documentId + '/playback/' + suffix,
  body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined,
);

beforeEach(() => vi.resetAllMocks());

test('PDF preparation only requests a retry explicitly and preserves admission metadata', async () => {
  mocks.bootstrap.mockRejectedValue(new ComputeAdmissionLimitedError(1501));
  const ordinary = await prepare(request('prepare', {}), context);
  expect(ordinary.status).toBe(429);
  expect(ordinary.headers.get('Retry-After')).toBe('2');
  expect(await ordinary.json()).toMatchObject({ error: { code: 'COMPUTE_ADMISSION_RATE_LIMITED', retryAfterMs: 1501 } });
  expect(mocks.bootstrap.mock.lastCall?.[3]).toEqual({ retryPdf: false, throwAdmissionLimit: true });
  await prepare(request('prepare?retry=true', {}), context);
  expect(mocks.bootstrap.mock.lastCall?.[3]).toEqual({ retryPdf: true, throwAdmissionLimit: true });
});

test('session start separates an unavailable bootstrap from a changed layout', async () => {
  const begin = () => start(request('sessions', { planId: 'plan', planSignature: 'signature', ordinal: 0 }), context);
  mocks.bootstrap.mockResolvedValueOnce({ result: { status: 'error', retryable: true, message: 'Worker unavailable' } });
  const unavailable = await begin();
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toMatchObject({ error: { code: 'READER_BOOTSTRAP_FAILED' } });
  expect(mocks.start).not.toHaveBeenCalled();
  const loadInitialTimeline = vi.fn();
  mocks.bootstrap.mockResolvedValueOnce({ readyPlan: {
    plan: { planId: 'plan', planSignature: 'signature', planObjectKey: 'plan.json', segments: [{ ordinal: 0 }] },
    request: {}, loadInitialTimeline,
  } });
  mocks.start.mockRejectedValue(new Error('layout moved'));
  mocks.refusal.mockReturnValue({ status: 409, code: 'PLAN_LAYOUT_CHANGED' });
  const changed = await begin();
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({ error: { code: 'PLAYBACK_PLAN_CHANGED' } });
  expect(loadInitialTimeline).not.toHaveBeenCalled();
});

test('cursor validation rejects coercion and only an explicit valid renewal returns a new URL', async () => {
  for (const ordinal of [null, '', '0', false, [], 0.5, -1]) {
    const invalid = await cursor(request('sessions/session/cursor', { ordinal, sessionInstanceId: 'instance' }), context);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } });
  }
  expect(mocks.cursor).not.toHaveBeenCalled();
  mocks.cursor.mockImplementation(() => Response.json({ cursorOrdinal: 0, expiresAt: 127_000 }));
  mocks.audioUrl.mockReturnValue('https://worker.example/playback');
  const ordinary = await cursor(request('sessions/session/cursor', { ordinal: 0, sessionInstanceId: 'instance' }), context);
  expect(await ordinary.json()).not.toHaveProperty('audioUrl');
  expect(mocks.audioUrl).not.toHaveBeenCalled();
  const renewal = await cursor(request('sessions/session/cursor', { ordinal: 0, sessionInstanceId: 'instance', renewAudio: true }), context);
  expect(await renewal.json()).toEqual({ cursorOrdinal: 0, expiresAt: 127_000, audioUrl: 'https://worker.example/playback' });
  expect(mocks.audioUrl).toHaveBeenCalledWith({
    sessionId: 'session', userId: 'owner', storageUserId: 'owner', documentId: mocks.documentId, expiresAt: 127_000,
  });
});

test('canonical validation failures keep their message in the public error format', async () => {
  mocks.timeline.mockResolvedValue(Response.json({ error: 'Invalid playback timeline window' }, { status: 400 }));
  const invalid = await timeline(request('sessions/session/timeline?minOrdinal=0&limit=0'), context);
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ error: { code: 'REQUEST_INVALID', message: 'Invalid playback timeline window' } });
});
