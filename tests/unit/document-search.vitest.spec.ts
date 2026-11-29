import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ caller: vi.fn(), saved: vi.fn(), resolve: vi.fn(), plan: vi.fn(), operation: vi.fn(), artifact: vi.fn() }));

vi.mock('@/lib/server/audiobooks/request', () => ({ loadSavedPlayback: mocks.saved, resolveAudiobookCaller: mocks.caller }));
vi.mock('@/lib/server/compute-worker/client', () => ({ isComputeWorkerAvailable: () => true, isComputeWorkerUnavailableError: () => false }));
vi.mock('@/lib/server/reader/playback', () => ({ resolveDefaultPlaybackRequest: mocks.resolve, createAdmittedPlaybackPlanOperation: mocks.operation }));
vi.mock('@/lib/server/tts/playback-request', () => ({ buildTtsPlaybackPlanningInput: mocks.plan }));
vi.mock('@/lib/server/tts/playback-plans', () => ({ readTtsPlaybackPlanArtifact: mocks.artifact }));
vi.mock('@/lib/server/runtime-config', () => ({ getResolvedRuntimeConfig: async () => ({ computeLimitPolicies: { policy: true } }) }));

import { parseDocumentSearchLimit, parseDocumentSearchQuery, searchDocument } from '@/lib/server/documents/search';
import { listDocumentChapters } from '@/lib/server/documents/chapters';
import { ApiRequestError } from '@/lib/server/api/responses';
import { GET } from '@/app/api/v1/documents/[id]/search/route';
import { NextRequest } from 'next/server';

const doc = 'a'.repeat(64);
const caller = { scope: { userId: 'u1', storageUserId: 'u1', documentVersion: 3, readerType: 'pdf' } } as never;
const segments = [
  { ordinal: 0, segmentKey: 'k0', text: 'The spice must flow.', locator: { readerType: 'pdf', page: 1 } },
  { ordinal: 1, segmentKey: 'k1', text: 'He who controls the Spice', locator: { readerType: 'pdf', page: 2 } },
  { ordinal: 2, segmentKey: null, text: 'controls the universe.', locator: null },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('BASE_URL', 'http://localhost:3003');
  mocks.saved.mockResolvedValue({ settings: {}, preferences: {}, language: 'en' });
  mocks.resolve.mockResolvedValue({ documentId: doc });
  mocks.plan.mockResolvedValue({ settingsHash: 'h' });
  mocks.operation.mockResolvedValue({ status: 'succeeded', result: { planObjectKey: 'plans/p.json' } });
  mocks.artifact.mockResolvedValue({ artifact: { segments } });
});

test('searches the reader\'s own plan, made from the saved settings, and links each match to its sentence', async () => {
  const result = await searchDocument(caller, doc, 'SPICE', 20);
  expect(mocks.operation).toHaveBeenCalledWith(expect.objectContaining({ policy: { policy: true } }));
  expect(result.truncated).toBe(false);
  expect(result.data.map(({ ordinal, segmentKey, page }) => ({ ordinal, segmentKey, page }))).toEqual([
    { ordinal: 0, segmentKey: 'k0', page: 1 }, { ordinal: 1, segmentKey: 'k1', page: 2 },
  ]);
  const [first] = result.data;
  expect(first.snippet.slice(first.matchStart, first.matchEnd)).toBe('spice');
  // The page rides along for when the sentence is no longer in the plan.
  expect(first.webUrl).toBe(`http://localhost:3003/pdf/${doc}?at=k0&page=1`);
});

test('a phrase may cross sentences, a key-less sentence links without at=, and the list says when it was cut short', async () => {
  const across = await searchDocument(caller, doc, 'spice controls', 20);
  expect(across.data).toEqual([expect.objectContaining({ ordinal: 1 })]);
  const keyless = await searchDocument(caller, doc, 'universe', 20);
  expect(keyless.data[0].webUrl).toBe(`http://localhost:3003/pdf/${doc}`);
  expect((await searchDocument(caller, doc, 'spice', 1))).toMatchObject({ truncated: true, data: [expect.objectContaining({ ordinal: 0 })] });
});

test('a plan still being built answers DOCUMENT_PREPARING at once instead of waiting', async () => {
  mocks.operation.mockResolvedValue({ status: 'running', opId: 'op' });
  await expect(searchDocument(caller, doc, 'spice', 20)).rejects.toMatchObject({ status: 409, code: 'DOCUMENT_PREPARING', retryAfterMs: 3_000 });
  expect(mocks.artifact).not.toHaveBeenCalled();
  mocks.operation.mockResolvedValue({ status: 'failed', opId: 'op' });
  await expect(searchDocument(caller, doc, 'spice', 20)).rejects.toMatchObject({ status: 422, code: 'DOCUMENT_UNAVAILABLE' });
});

test('a PDF still being parsed passes its own answer through', async () => {
  const preparing = new Response(null, { status: 409 });
  mocks.saved.mockResolvedValue(preparing);
  await expect(searchDocument(caller, doc, 'spice', 20)).rejects.toBe(preparing);
  expect(mocks.operation).not.toHaveBeenCalled();
});

test('queries and limits are validated', () => {
  expect(parseDocumentSearchQuery('  dune ')).toBe('dune');
  expect(() => parseDocumentSearchQuery('   ')).toThrow(ApiRequestError);
  expect(() => parseDocumentSearchQuery('x'.repeat(201))).toThrow(ApiRequestError);
  expect(parseDocumentSearchLimit(null)).toBe(20);
  expect(parseDocumentSearchLimit('5')).toBe(5);
  expect(() => parseDocumentSearchLimit('0')).toThrow(ApiRequestError);
  expect(() => parseDocumentSearchLimit(201)).toThrow(ApiRequestError);
});

test('chapter contents use the shared outline and link to the first real segment', async () => {
  mocks.artifact.mockResolvedValue({ artifact: { segments, outline: [
    { title: 'Spice', depth: 0, target: { readerType: 'pdf', page: 1 } },
    { title: 'Control', depth: 1, target: { readerType: 'pdf', page: 2 } },
  ] } });
  expect(await listDocumentChapters(caller, doc, 'Dune')).toEqual({ data: [
    { title: 'Spice', startOrdinal: 0, endOrdinal: 0, depth: 0, segmentKey: 'k0', page: 1, webUrl: `http://localhost:3003/pdf/${doc}?at=k0&page=1` },
    { title: 'Control', startOrdinal: 1, endOrdinal: 2, depth: 1, segmentKey: 'k1', page: 2, webUrl: `http://localhost:3003/pdf/${doc}?at=k1&page=2` },
  ] });
  mocks.operation.mockResolvedValue({ status: 'queued' });
  await expect(listDocumentChapters(caller, doc, 'Dune')).rejects.toMatchObject({ code: 'DOCUMENT_PREPARING', status: 409 });
});

test('the route answers a PDF still being parsed with that answer, not a server error', async () => {
  mocks.caller.mockResolvedValue(caller);
  mocks.saved.mockResolvedValue(Response.json({ error: { code: 'DOCUMENT_PREPARING' } }, { status: 409, headers: { 'Retry-After': '5' } }));
  const response = await GET(new NextRequest(`http://localhost:3003/api/v1/documents/${doc}/search?q=spice`), { params: Promise.resolve({ id: doc }) });
  expect(response.status).toBe(409);
  expect(response.headers.get('retry-after')).toBe('5');
});
