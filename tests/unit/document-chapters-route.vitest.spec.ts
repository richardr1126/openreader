import { beforeEach, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({ principal: vi.fn(), document: vi.fn(), caller: vi.fn(), chapters: vi.fn() }));
vi.mock('@/lib/server/api/principal', () => ({ resolveApiPrincipal: mocks.principal }));
vi.mock('@/lib/server/documents/resources', () => ({ requireDocument: mocks.document }));
vi.mock('@/lib/server/audiobooks/request', () => ({ audiobookCaller: mocks.caller }));
vi.mock('@/lib/server/compute-worker/client', () => ({ isComputeWorkerAvailable: () => true, isComputeWorkerUnavailableError: () => false }));
vi.mock('@/lib/server/documents/chapters', () => ({ listDocumentChapters: mocks.chapters }));
import { GET } from '@/app/api/v1/documents/[id]/chapters/route';

const id = 'a'.repeat(64);
const request = () => GET(new NextRequest(`http://localhost:3003/api/v1/documents/${id}/chapters`), { params: Promise.resolve({ id }) });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.principal.mockResolvedValue({ userId: 'u1' });
  mocks.document.mockResolvedValue({ id, name: 'Book' });
  mocks.caller.mockResolvedValue({ scope: { storageUserId: 'u1' } });
  mocks.chapters.mockResolvedValue({ data: [{ title: 'Intro', segmentKey: 'k0' }] });
});
test('chapters require documents:read and return private contents for the owned document', async () => {
  const response = await request();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toEqual({ data: [{ title: 'Intro', segmentKey: 'k0' }] });
  expect(mocks.principal).toHaveBeenCalledWith(expect.any(NextRequest), 'documents:read');
  expect(mocks.chapters).toHaveBeenCalledWith({ scope: { storageUserId: 'u1' } }, id, 'Book');
});
test('a rejected scope or missing ownership never reads the plan', async () => {
  mocks.principal.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await request()).status).toBe(403);
  expect(mocks.document).not.toHaveBeenCalled();
  mocks.caller.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect((await request()).status).toBe(404);
  expect(mocks.chapters).not.toHaveBeenCalled();
});
test('a pending PDF preserves its preparation response and retry header', async () => {
  mocks.chapters.mockRejectedValueOnce(Response.json({ error: { code: 'DOCUMENT_PREPARING' } }, { status: 409, headers: { 'Retry-After': '5' } }));
  const response = await request();
  expect(response.status).toBe(409);
  expect(response.headers.get('retry-after')).toBe('5');
});
