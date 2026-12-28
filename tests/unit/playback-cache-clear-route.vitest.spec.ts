import { beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  clear: vi.fn(), reclaim: vi.fn(), warn: vi.fn(), deleteAudiobooks: vi.fn(), createParse: vi.fn(), admit: vi.fn(), pinCurrent: vi.fn(), recordReplacement: vi.fn(), beginReplacement: vi.fn(), abandonReplacement: vi.fn(),
  readerType: 'epub' as 'epub' | 'pdf',
}));
vi.mock('@/lib/server/tts/segments-auth', () => ({
  resolveSegmentDocumentScope: async () => ({
    storageUserId: 'user-1', userId: 'user-1', isAnonymousUser: false, documentVersion: 1, readerType: mocks.readerType,
  }),
}));
vi.mock('@/lib/server/audiobooks/audiobooks', () => ({
  deleteDocumentAudiobookRequests: mocks.deleteAudiobooks,
  withDocumentAudiobookLock: async (_user: string, _document: string, run: () => Promise<unknown>) => run(),
}));
vi.mock('@/lib/server/pdf-parse/operation', () => ({ createOrReuseCurrentPdfParseOperation: mocks.createParse }));
vi.mock('@/lib/server/pdf-parse/layout-pin', () => ({
  pinCurrentPdfLayout: mocks.pinCurrent,
  beginPinnedPdfLayoutReplacement: mocks.beginReplacement,
  abandonPinnedPdfLayoutReplacement: mocks.abandonReplacement,
  recordPinnedPdfLayoutReplacement: mocks.recordReplacement,
}));
vi.mock('@/lib/server/runtime-config', () => ({ getResolvedRuntimeConfig: async () => ({ computeLimitPolicies: {} }) }));
vi.mock('@/lib/server/compute-limits/run-admitted', () => ({
  ComputeAdmissionLimitedError: class ComputeAdmissionLimitedError extends Error {
    code = 'COMPUTE_ADMISSION_RATE_LIMITED';
    retryAfterMs = 1_000;
  },
  createAdmittedComputeOperation: mocks.admit,
}));
vi.mock('@/lib/server/compute-worker/client', () => ({
  isComputeWorkerAvailable: () => true,
  computeWorkerRefusal: (error: { code?: string }) => error.code ? { code: error.code } : null,
  ComputeWorkerClient: class {
    clearTtsPlaybackScope = mocks.clear;
    reclaimTtsPlaybackCache = mocks.reclaim;
  },
}));
vi.mock('@/lib/server/logger', () => ({
  createRequestLogger: () => ({ logger: { warn: mocks.warn, error: vi.fn() } }),
}));

import { POST } from '@/app/api/tts/segments/clear/route';

const request = (body: Record<string, unknown> = {}) => new NextRequest('http://localhost/api/tts/segments/clear', {
  method: 'POST', body: JSON.stringify({ documentId: 'doc-1', ...body }),
});
const cleared = { deletedAudioObjects: 2, deletedSidecarObjects: 2, deletedPlanObjects: 1,
  deletedExportObjects: 0, invalidatedPlaybackSessions: 1, invalidatedJobOperations: 2 };

describe('cache clear confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readerType = 'epub';
    mocks.deleteAudiobooks.mockResolvedValue(2);
    mocks.pinCurrent.mockResolvedValue({ artifact: null, operation: null, currentParserVersion: 'parser@2' });
    mocks.beginReplacement.mockResolvedValue('parser@2');
    mocks.recordReplacement.mockResolvedValue(true);
    mocks.admit.mockImplementation(async (input: { create: () => Promise<unknown> }) => input.create());
    mocks.createParse.mockResolvedValue({
      opId: 'parse-op', status: 'queued', subject: { kind: 'pdf_layout', documentId: 'doc-1', namespace: null },
    });
    mocks.reclaim.mockResolvedValue({ reclaimedVariants: 1, deletedAudioObjects: 2, deletedSidecarObjects: 1,
      deletedExportObjects: 0, invalidatedPlaybackSessions: 0, invalidatedJobOperations: 0 });
  });

  test('waits for cleanup completion before reporting success', async () => {
    let finish!: (value: unknown) => void;
    mocks.clear.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    let settled = false;
    const response = POST(request()).then((value) => { settled = true; return value; });
    await vi.waitFor(() => expect(mocks.clear).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    expect(mocks.clear.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    finish({ deletedAudioObjects: 2, deletedSidecarObjects: 2, deletedPlanObjects: 1,
      deletedExportObjects: 0, invalidatedPlaybackSessions: 1, invalidatedJobOperations: 2 });
    const result = await response;
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ deletedPlaybackObjects: 8, invalidatedPlaybackSessions: 1 });
    expect(mocks.reclaim).toHaveBeenCalledWith(expect.objectContaining({
      storageUserId: 'user-1',
      keep: { documentVersion: 1 },
    }), expect.anything());
  });

  test('reports an uncertain timeout instead of falsely confirming or retrying deletion', async () => {
    mocks.clear.mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'));
    const result = await POST(request());
    expect(result.status).toBe(504);
    expect((await result.json()).error).toContain('cache may already be reset');
    expect(mocks.clear).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledOnce();
  });

  test('removes the document\'s audiobook requests with their files', async () => {
    mocks.clear.mockResolvedValueOnce(cleared);
    const result = await POST(request());
    expect(await result.json()).toMatchObject({ deletedAudiobooks: 2, layout: null });
    expect(mocks.deleteAudiobooks).toHaveBeenCalledWith('user-1', 'doc-1');
    expect(mocks.createParse).not.toHaveBeenCalled();
  });

  test('a stale repair confirmation never clears older versions or audiobook rows', async () => {
    const repair = { operationId: 'failed-plan', updatedAt: 100 };
    mocks.clear.mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'PLAN_REPAIR_STALE' }));
    const result = await POST(request({ repair }));
    expect(result.status).toBe(409);
    expect(mocks.clear).toHaveBeenCalledWith(expect.objectContaining({ repair }), expect.anything());
    expect(mocks.reclaim).not.toHaveBeenCalled();
    expect(mocks.deleteAudiobooks).not.toHaveBeenCalled();
  });

  test('repair does not accept invalid or mixed layout commands', async () => {
    expect((await POST(request({ repair: { operationId: 'plan' } }))).status).toBe(400);
    expect((await POST(request({ repair: { operationId: 'plan', updatedAt: 100 }, layout: 'redo' }))).status).toBe(400);
    expect(mocks.clear).not.toHaveBeenCalled();
  });

  test('a PDF can also redo its layout with a fresh replacement parse', async () => {
    mocks.readerType = 'pdf';
    mocks.clear.mockResolvedValue(cleared);
    const first = await (await POST(request({ layout: 'redo' }))).json();
    expect(first.layout).toMatchObject({ parseStatus: 'pending', opId: 'parse-op' });
    await POST(request({ layout: 'redo' }));
    // A redo writes the current parser version, so the reader moves to it.
    expect(mocks.beginReplacement).toHaveBeenCalledWith({ documentId: 'doc-1', storageUserId: 'user-1' }, expect.any(String));
    expect(mocks.recordReplacement).toHaveBeenCalledWith({ documentId: 'doc-1', storageUserId: 'user-1' }, 'parser@2', 'parse-op', { requestId: mocks.beginReplacement.mock.calls[0][1] });
    const tokens = mocks.createParse.mock.calls.map(([input]) => input.forceToken);
    expect(tokens[0]).toEqual(expect.any(String));
    expect(tokens[1]).not.toBe(tokens[0]);
    expect(mocks.admit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'pdf_layout', requestKey: `doc-1:replace:${tokens[0]}`,
    }));
  });

  test('an update only moves the pin; the restarted reader admits any parse', async () => {
    mocks.readerType = 'pdf';
    mocks.clear.mockResolvedValue(cleared);
    expect((await (await POST(request({ layout: 'update' }))).json()).layout).toBeNull();
    expect(mocks.pinCurrent).toHaveBeenCalledWith({ documentId: 'doc-1', storageUserId: 'user-1' });
    expect(mocks.createParse).not.toHaveBeenCalled();
    expect(mocks.admit).not.toHaveBeenCalled();
  });

  test('only a PDF has a layout to redo', async () => {
    const result = await POST(request({ layout: 'redo' }));
    expect(result.status).toBe(400);
    expect(mocks.clear).not.toHaveBeenCalled();
  });

  test('a rate-limited redo says the cache was still cleared', async () => {
    mocks.readerType = 'pdf';
    mocks.clear.mockResolvedValueOnce(cleared);
    const { ComputeAdmissionLimitedError } = await import('@/lib/server/compute-limits/run-admitted');
    mocks.admit.mockRejectedValueOnce(new (ComputeAdmissionLimitedError as unknown as new () => Error)());
    const result = await POST(request({ layout: 'redo' }));
    expect(result.status).toBe(429);
    expect((await result.json()).error).toContain('cache was cleared');
    expect(mocks.createParse).not.toHaveBeenCalled();
  });
});
