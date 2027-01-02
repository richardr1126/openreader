import { beforeEach, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/v1/documents/[id]/playback/sessions/[sessionId]/timeline/route';
import { listCompletedTtsPlaybackSegments, resolveOwnedTtsPlaybackSession } from '@/lib/server/tts/playback-sessions';
import { resolveUserDocumentScope } from '@/lib/server/tts/segments-auth';
import { readTtsPlaybackPlanArtifact } from '@/lib/server/tts/playback-plans';

vi.mock('@/lib/server/api/principal', () => ({
  resolveApiPrincipal: vi.fn(async () => ({ userId: 'reader', scopes: ['audio:generate', 'documents:read'] })),
}));
vi.mock('@/lib/server/tts/segments-auth', () => ({ resolveUserDocumentScope: vi.fn() }));
const documentId = 'a'.repeat(64);
const route = 'http://localhost/api/v1/documents/' + documentId + '/playback/sessions/session/timeline';
const ctx = { params: Promise.resolve({ id: documentId, sessionId: 'session' }) };

vi.mock('@/lib/server/tts/playback-sessions', () => ({
  listCompletedTtsPlaybackSegments: vi.fn(), resolveOwnedTtsPlaybackSession: vi.fn(),
}));
vi.mock('@/lib/server/tts/playback-plans', async (original) => ({
  ...await original<typeof import('@/lib/server/tts/playback-plans')>(),
  readTtsPlaybackPlanArtifact: vi.fn(),
}));
vi.mock('@/lib/server/logger', () => ({ createRequestLogger: () => ({ logger: { info: vi.fn() } }) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveUserDocumentScope).mockResolvedValue({ storageUserId: 'owner', documentVersion: 1, readerType: 'epub' } as never);
  vi.mocked(resolveOwnedTtsPlaybackSession).mockResolvedValue({
    sessionId: 'session', sessionInstanceId: 'incarnation', documentId, storageUserId: 'owner', documentVersion: 1, readerType: 'epub', status: 'running', settingsJson: {},
    planObjectKey: 'plan', generationStartOrdinal: 8000, updatedAt: 10,
  } as never);
  vi.mocked(readTtsPlaybackPlanArtifact).mockResolvedValue({
    artifact: { storageUserId: 'owner', segments: Array.from({ length: 10_000 }, (_, ordinal) => ({ ordinal, text: 'A sentence.', segmentKey: `key-${ordinal}` })) },
  } as never);
  vi.mocked(listCompletedTtsPlaybackSegments).mockResolvedValue({
    segments: [{ ordinal: 8000, durationMs: 12_000, alignmentJson: null, alignmentSource: null }],
    erroredOrdinals: new Set([8001]),
  } as never);
});

test('a deep startup window preserves the canonical plan and bounds worker metadata reads', async () => {
  const response = await GET(new NextRequest(route + '?minOrdinal=8000&limit=64'), ctx);
  expect(response.status).toBe(200);
  const grid = await response.json();
  expect(listCompletedTtsPlaybackSegments).toHaveBeenCalledWith(expect.anything(), { minOrdinal: 8000, limit: 64 });
  expect(grid.segments).toHaveLength(10_000);
  expect(grid.readWindow).toEqual({ minOrdinal: 8000, limit: 64 });
  expect(grid.segments[8000]).toMatchObject({ generated: true, durationMs: 12_000 });
  expect(grid.generationStartOrdinal).toBe(8000);
});

test('a client holding the grid receives only the window rows, failed sentences marked', async () => {
  const response = await GET(new NextRequest(route + '?minOrdinal=8000&limit=64&rows=window'), ctx);
  expect(response.status).toBe(200);
  const grid = await response.json();
  expect(grid.segments).toHaveLength(64);
  expect(grid.segments[0]).toMatchObject({ ordinal: 8000, audioState: 'ready' });
  expect(grid.segments[1]).toMatchObject({ ordinal: 8001, audioState: 'error', generated: false, durationSource: 'estimated' });
  expect(grid.readWindow).toEqual({ minOrdinal: 8000, limit: 64, rowsOnly: true });
});

test.each(['citation', 'ruby'])('retired narration preserves %s silence but not historical speech errors', async omitted => {
  vi.mocked(resolveOwnedTtsPlaybackSession).mockResolvedValue({
    sessionId: 'session', sessionInstanceId: 'incarnation', documentId, storageUserId: 'owner',
    documentVersion: 1, readerType: 'epub', status: 'succeeded', stopReason: 'provider_retired',
    settingsJson: { speechText: { citations: true, brackets: 'off' } }, planObjectKey: 'plan', generationStartOrdinal: 8000, updatedAt: 10,
  } as never);
  vi.mocked(readTtsPlaybackPlanArtifact).mockResolvedValue({ artifact: { storageUserId: 'owner', segments: [
    { ordinal: 8000, text: 'Cached.' }, { ordinal: 8001, ...(omitted === 'ruby' ? { text: 'reading', rubyOmittedRanges: [[0, 7]] } : { text: '[12]' }) },
    { ordinal: 8002, text: 'Missing speech.' }, { ordinal: 8003, text: 'Cached seek.' },
  ] } } as never);
  vi.mocked(listCompletedTtsPlaybackSegments).mockResolvedValue({
    segments: [8000, 8003].map(ordinal => ({ ordinal, durationMs: 12000, alignmentJson: null, alignmentSource: null })),
    erroredOrdinals: new Set([8001, 8002]),
  } as never);
  const response = await GET(new NextRequest(route + '?minOrdinal=8000&limit=64&rows=window'), ctx);
  const grid = await response.json();
  expect(grid.stopReason).toBe('provider_retired');
  expect(grid.segments.slice(0, 4)).toMatchObject([
    { ordinal: 8000, audioState: 'ready', generated: true },
    { ordinal: 8001, audioState: 'error', generated: false },
    { ordinal: 8002, audioState: 'pending', generated: false },
    { ordinal: 8003, audioState: 'ready', generated: true },
  ]);
});

test('an overview still reads every cached chapter', async () => {
  const response = await GET(new NextRequest(route), ctx);
  expect(response.status).toBe(200);
  expect(listCompletedTtsPlaybackSegments).toHaveBeenCalledWith(expect.anything(), undefined);
  expect(readTtsPlaybackPlanArtifact).toHaveBeenCalledWith('plan', 'incarnation');
  expect((await response.json()).readWindow).toBeUndefined();
});

test.each(['minOrdinal=-1&limit=64', 'minOrdinal=1&limit=257', 'minOrdinal=1', 'limit=64', 'minOrdinal=&limit=64', 'minOrdinal=%20&limit=64'])('rejects an invalid read window: %s', async (query) => {
  const response = await GET(new NextRequest(route + '?' + query), ctx);
  expect(response.status).toBe(400);
  expect(listCompletedTtsPlaybackSegments).not.toHaveBeenCalled();
});

test('an artifact outside the session’s storage scope is not returned', async () => {
  vi.mocked(readTtsPlaybackPlanArtifact).mockResolvedValue({ artifact: { storageUserId: 'elsewhere' } } as never);
  const response = await GET(new NextRequest(route), ctx);
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: 'PLAYBACK_PLAN_SCOPE_MISMATCH' } });
});
