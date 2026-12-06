import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const hoisted = vi.hoisted(() => ({
  validatePreviewRequest: vi.fn(),
  getOperation: vi.fn(),
}));

vi.mock('@/app/api/documents/blob/preview/utils', () => ({
  validatePreviewRequest: hoisted.validatePreviewRequest,
}));

vi.mock('@/lib/server/compute-worker/client', () => ({
  getComputeWorkerPublicBaseUrl: () => 'https://worker.example',
  getComputeWorkerClient: () => ({
    getOperation: hoisted.getOperation,
  }),
}));

vi.mock('@/lib/server/logger', () => ({
  createRequestLogger: vi.fn(() => ({
    logger: {
      warn: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    },
    requestId: 'req-test',
  })),
}));

describe('GET /api/documents/blob/preview/events direct worker event ticket', () => {
  beforeEach(() => {
    hoisted.validatePreviewRequest.mockReset();
    hoisted.validatePreviewRequest.mockResolvedValue({
      doc: {
        id: 'doc-1',
        userId: 'user-1',
        type: 'pdf',
        lastModified: 123,
      },
      id: 'doc-1',
    });
    hoisted.getOperation.mockReset();
    hoisted.getOperation.mockResolvedValue({
      opId: 'op-preview-1',
      subject: {
        kind: 'document_preview',
        documentId: 'doc-1',
        namespace: null,
        previewKind: 'card',
      },
      status: 'running',
      queuedAt: Date.now() - 1000,
      updatedAt: Date.now(),
    });
    vi.stubEnv('TTS_PLAYBACK_TOKEN_SECRET', 'test-preview-operation-secret');
  });

  afterEach(() => vi.unstubAllEnvs());

  test('requires an opId', async () => {
    const { GET } = await import('../../src/app/api/documents/blob/preview/event-ticket/route');
    const response = await GET(new NextRequest('http://localhost/api/documents/blob/preview/event-ticket?id=doc-1'));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'opId is required' });
    expect(response.headers.get('content-type')).not.toContain('text/event-stream');
  });

  test('issues a non-cacheable worker ticket after validating preview ownership', async () => {
    const { GET } = await import('../../src/app/api/documents/blob/preview/event-ticket/route');
    const response = await GET(new NextRequest('http://localhost/api/documents/blob/preview/event-ticket?id=doc-1&opId=op-preview-1'));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const { url, operationId, expiresAt } = await response.json();
    expect(operationId).toBe('op-preview-1');
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(new URL(url)).toMatchObject({ origin: 'https://worker.example', pathname: '/v1/operations/op-preview-1/events' });
    const { verifyOperationEventsToken } = await import('@openreader/tts/playback-token');
    expect(verifyOperationEventsToken(new URL(url).searchParams.get('token')!, 'test-preview-operation-secret'))
      .toEqual({ opId: 'op-preview-1', exp: expiresAt, view: 'operation' });
    expect(hoisted.getOperation).toHaveBeenCalledWith('op-preview-1');
  });

  test('denies a ticket when the op does not belong to the preview', async () => {
    hoisted.getOperation.mockResolvedValue({
      opId: 'op-preview-1',
      subject: {
        kind: 'document_preview',
        documentId: 'other-doc',
        namespace: null,
        previewKind: 'card',
      },
      status: 'running',
      queuedAt: Date.now() - 1000,
      updatedAt: Date.now(),
    });

    const { GET } = await import('../../src/app/api/documents/blob/preview/event-ticket/route');
    const response = await GET(new NextRequest('http://localhost/api/documents/blob/preview/event-ticket?id=doc-1&opId=op-preview-1'));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: 'Operation does not belong to this preview' });
    expect(response.headers.get('content-type')).not.toContain('text/event-stream');
  });
});
