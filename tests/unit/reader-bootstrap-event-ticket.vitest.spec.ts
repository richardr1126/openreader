import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { verifyOperationEventsToken } from '@openreader/tts/playback-token';

const { resolveBootstrap } = vi.hoisted(() => ({ resolveBootstrap: vi.fn() }));
vi.mock('@/lib/server/reader/bootstrap', () => ({ resolveReaderBootstrapState: resolveBootstrap }));
vi.mock('@/lib/server/documents/blobstore', () => ({ isValidDocumentId: (id: string) => id === 'doc' }));

import { POST } from '@/app/api/documents/[id]/reader-bootstrap/route';
const ctx = { params: Promise.resolve({ id: 'doc' }) };
const request = (query = '') => new NextRequest(`https://reader.example/api/documents/doc/reader-bootstrap${query}`, { method: 'POST' });
const key = 'test-reader-bootstrap-operation-ticket';

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('TTS_PLAYBACK_TOKEN_SECRET', key);
  vi.stubEnv('COMPUTE_WORKER_PUBLIC_URL', 'https://worker.example');
});
afterEach(() => vi.unstubAllEnvs());

test('returns restricted worker ticket for the authorized pending operation instead of holding the app response open', async () => {
  resolveBootstrap.mockResolvedValue({ result: { status: 'pending' }, operationId: 'parse-op' });
  const req = request('?watch=true&operationId=parse-op&retry=true');
  const response = await POST(req, ctx);
  expect(resolveBootstrap).toHaveBeenCalledWith(req, 'doc', { retryPdf: false, preparationOperationId: 'parse-op' });
  expect(response.status).toBe(202);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  const body = await response.json();
  const ticket = new URL(body.eventTicket.url);
  expect(ticket).toMatchObject({ origin: 'https://worker.example', pathname: '/v1/operations/parse-op/events' });
  expect(verifyOperationEventsToken(ticket.searchParams.get('token')!, key)).toEqual({
    opId: 'parse-op', exp: body.eventTicket.expiresAt, view: 'reader-bootstrap',
  });
});

test('does not return tickets for normal snapshots, completed operations, or unauthorized readers', async () => {
  resolveBootstrap.mockResolvedValueOnce({ result: { status: 'pending' }, operationId: 'parse-op' });
  expect(await (await POST(request(), ctx)).json()).toEqual({ status: 'pending' });
  resolveBootstrap.mockResolvedValueOnce({ result: { status: 'ready', payload: {} } });
  expect(await (await POST(request('?watch=true'), ctx)).json()).toEqual({ status: 'ready', payload: {} });
  const denied = new Response(null, { status: 403 });
  resolveBootstrap.mockResolvedValueOnce(denied);
  expect(await POST(request('?watch=true'), ctx)).toBe(denied);
});
