import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { resolveOwnedReaderPreparation, resolveReaderBootstrapState } from '@/lib/server/reader/bootstrap';
import type { ParsedPdfDocument } from '@/types/parsed-pdf';

import { ComputeAdmissionLimitedError } from '@/lib/server/compute-limits/run-admitted';

const mocks = vi.hoisted(() => ({
  limit: vi.fn(), set: vi.fn(), playback: vi.fn(), pdf: vi.fn(), object: vi.fn(), scope: vi.fn(),
  createPdf: vi.fn(), recordReplacement: vi.fn(),
}));
vi.mock('@openreader/database', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ limit: mocks.limit }) }) }),
  update: () => ({ set: mocks.set }),
} }));
vi.mock('@/lib/server/tts/segments-auth', () => ({
  resolveSegmentDocumentScope: mocks.scope,
}));
vi.mock('@/lib/server/pdf-parse/operation', () => ({
  createOrReuseCurrentPdfParseOperation: mocks.createPdf,
}));
vi.mock('@/lib/server/pdf-parse/layout-pin', () => ({ resolvePinnedPdfLayout: mocks.pdf, recordPinnedPdfLayoutReplacement: mocks.recordReplacement }));
vi.mock('@/lib/server/compute-limits/run-admitted', () => ({
  createAdmittedComputeOperation: ({ create }: { create: () => Promise<unknown> }) => create(),
  ComputeAdmissionLimitedError: class extends Error {},
}));
vi.mock('@/lib/server/runtime-config', () => ({
  getResolvedRuntimeConfig: async () => ({ computeLimitPolicies: {} }),
}));
vi.mock('@/lib/server/storage/s3', () => ({
  getS3InternalClient: () => ({ send: mocks.object }), getS3Config: () => ({ bucket: 'test' }),
}));
vi.mock('@/lib/server/reader/playback', () => ({ resolveReaderPlaybackPlan: mocks.playback }));

const turkish = readFileSync('tests/files/turkish-sample.txt', 'utf8');
const request = new NextRequest('http://localhost/api/documents/book/reader-bootstrap');

function parsed(texts: string[]): ParsedPdfDocument {
  return {
    schemaVersion: 1, documentId: 'book', parserVersion: 'test', parsedAt: 1,
    pages: [{ pageNumber: 1, width: 600, height: 800,
      blocks: texts.map((text, index) => ({ id: `block-${index}`, kind: 'text', text, fragments: [] })),
    }],
  };
}

function rows(language: string | null = null, type = 'pdf', settingsRevision?: number) {
  mocks.scope.mockResolvedValue({
    storageUserId: 'owner', userId: 'owner', isAnonymousUser: false,
    documentVersion: 1, readerType: type, documentName: `book.${type}`,
  });
  mocks.limit.mockResolvedValueOnce([{
    id: 'book', userId: 'owner', type, name: `book.${type}`, size: 100,
    lastModified: 1, folderId: null, recentlyOpenedAt: null, author: null, language,
  }]).mockResolvedValueOnce(settingsRevision === undefined ? [] : [{ dataJson: {}, clientUpdatedAtMs: settingsRevision }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.pdf.mockResolvedValue({ artifact: { objectKey: 'parsed/book.json' }, operation: null });
  mocks.object.mockResolvedValue({ Body: { transformToString: async () => JSON.stringify(parsed([turkish])) } });
  mocks.recordReplacement.mockResolvedValue(true);
  mocks.playback.mockResolvedValue({ plan: {}, request: {}, loadInitialTimeline: () => Promise.resolve({}) });
  mocks.set.mockReturnValue({ where: async () => undefined });
});

describe('document language in reader bootstrap', () => {
  test.each(['pdf', 'epub', 'html'])('includes stored settings revision in the ready %s reader snapshot', async (type) => {
    const revision = Date.now() + 600_000;
    rows('en', type, revision);
    await expect(resolveReaderBootstrapState(request, 'book')).resolves.toMatchObject({
      result: { status: 'ready', payload: { settingsRevision: revision } },
    });
  });
  test('starts a replacement only on an explicit retry of a retryable PDF failure', async () => {
    rows();
    const operation = { opId: 'original', status: 'failed', error: { code: 'WORKER_ORPHANED_OP' } };
    mocks.pdf.mockResolvedValue({ artifact: null, operation });
    mocks.createPdf.mockResolvedValue({ opId: 'replacement', status: 'queued' });

    await expect(resolveReaderBootstrapState(request, 'book')).resolves.toMatchObject({
      result: { status: 'error', retryable: true },
    });
    expect(mocks.createPdf).not.toHaveBeenCalled();
    await expect(resolveReaderBootstrapState(request, 'book', { retryPdf: true })).resolves.toMatchObject({
      result: { status: 'pending' }, operationId: 'replacement',
    });
    expect(mocks.createPdf).toHaveBeenCalledOnce();

    mocks.pdf.mockResolvedValue({ artifact: null, operation: {
      ...operation, error: { code: 'PDF_PASSWORD_REQUIRED' },
    } });
    await expect(resolveReaderBootstrapState(request, 'book', { retryPdf: true })).resolves.toMatchObject({
      result: { status: 'error', retryable: false, message: expect.stringContaining('Upload an unlocked copy') },
    });
    expect(mocks.createPdf).toHaveBeenCalledOnce();
  });

  test('a failed redo survives admission refusal and retries a forced replacement, not the base layout', async () => {
    rows();
    const operation = { opId: 'redo-failed', status: 'failed', error: { code: 'WORKER_ORPHANED_OP' } };
    mocks.pdf.mockResolvedValue({ artifact: { objectKey: 'old-layout.json' }, operation, currentParserVersion: 'parser@3',
      replacement: { operationId: operation.opId, parserVersion: 'parser@2' } });
    mocks.createPdf.mockRejectedValueOnce(new ComputeAdmissionLimitedError(1_000))
      .mockResolvedValueOnce({ opId: 'redo-retry', status: 'queued' });
    await expect(resolveReaderBootstrapState(request, 'book', { retryPdf: true })).resolves.toMatchObject({
      result: { status: 'error', retryable: true, message: expect.stringContaining('rate limited') },
    });
    expect(mocks.recordReplacement).not.toHaveBeenCalled();
    await expect(resolveReaderBootstrapState(request, 'book', { retryPdf: true })).resolves.toMatchObject({
      result: { status: 'pending' }, operationId: 'redo-retry',
    });
    expect(mocks.createPdf).toHaveBeenLastCalledWith({ documentId: 'book', namespace: null, forceToken: 'retry:redo-failed' });
    expect(mocks.recordReplacement).toHaveBeenCalledExactlyOnceWith(
      { documentId: 'book', storageUserId: 'owner' }, 'parser@3', 'redo-retry', { failedOperationId: 'redo-failed', previousParserVersion: 'parser@2' },
    );
  });

  test('retry does not start another parse while an explicit redo is being admitted', async () => {
    rows();
    mocks.pdf.mockResolvedValue({
      artifact: { objectKey: 'old-layout.json' }, replacementPending: true,
      operation: { opId: 'redo-failed', status: 'failed', error: { code: 'WORKER_ORPHANED_OP' } },
      replacement: { operationId: 'redo-failed', parserVersion: 'parser@2' },
    });
    await expect(resolveReaderBootstrapState(request, 'book', { retryPdf: true })).resolves.toMatchObject({
      result: { status: 'error', retryable: true, message: expect.stringContaining('already starting') },
    });
    expect(mocks.createPdf).not.toHaveBeenCalled();
    expect(mocks.recordReplacement).not.toHaveBeenCalled();
  });

  test('detects a PDF without metadata before planning, returns it, and persists it', async () => {
    rows();
    const result = await resolveReaderBootstrapState(request, 'book');
    expect(mocks.playback.mock.calls[0]?.[5]).toBe('tr');
    expect(result).toMatchObject({ result: { status: 'ready', payload: { document: { language: 'tr' } } } });
    expect(mocks.set).toHaveBeenCalledWith({ recentlyOpenedAt: expect.any(Number), language: 'tr' });

    rows('tr');
    mocks.object.mockResolvedValueOnce({ Body: { transformToString: async () => JSON.stringify(parsed(['unknown'])) } });
    await resolveReaderBootstrapState(request, 'book');
    expect(mocks.playback.mock.calls[1]?.[5]).toBe('tr');
    expect(mocks.set.mock.calls[1]?.[0]).not.toHaveProperty('language');
  });

  test('public plan resolution can persist detected language without recording an open', async () => {
    rows();
    const scope = await mocks.scope();
    await expect(resolveOwnedReaderPreparation(request, 'book', scope))
      .resolves.toMatchObject({ readyPlan: { plan: {} } });
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({ language: 'tr' });
  });

  test.each(['de-DE', 'en-GB'])('preserves existing PDF metadata %s instead of guessing Turkish', async (language) => {
    rows(language);
    const result = await resolveReaderBootstrapState(request, 'book');
    expect(mocks.playback.mock.calls[0]?.[5]).toBe(language);
    expect(result).toMatchObject({ result: { payload: { document: { language } } } });
    expect(mocks.set.mock.calls[0]?.[0]).not.toHaveProperty('language');
  });

  test.each(['epub', 'html'])('passes imported %s metadata to playback', async (type) => {
    rows('tr-TR', type);
    await resolveReaderBootstrapState(request, 'book');
    expect(mocks.playback.mock.calls[0]?.[5]).toBe('tr-TR');
  });

  test('leaves an unknown PDF unset so it can be detected on a later open', async () => {
    rows();
    mocks.object.mockResolvedValueOnce({ Body: { transformToString: async () => JSON.stringify(parsed(['Chapter 1'])) } });
    const result = await resolveReaderBootstrapState(request, 'book');
    expect(mocks.playback.mock.calls[0]?.[5]).toBeNull();
    expect(mocks.set.mock.calls[0]?.[0]).not.toHaveProperty('language');
    expect(result).not.toBeInstanceOf(Response);
    if (result instanceof Response || result.result.status !== 'ready') throw new Error('Expected ready PDF');
    expect(result.result.payload.document.language).toBeUndefined();
  });

  test('persists English rather than Turkish when an untagged PDF mentions Işık', async () => {
    rows();
    const english = 'The book was by Işık and it was in the house. He read it to her as they sat by the fire.';
    mocks.object.mockResolvedValueOnce({ Body: { transformToString: async () => JSON.stringify(parsed([english])) } });
    const result = await resolveReaderBootstrapState(request, 'book');
    expect(mocks.playback.mock.calls[0]?.[5]).toBe('en');
    expect(mocks.set).toHaveBeenCalledWith({ recentlyOpenedAt: expect.any(Number), language: 'en' });
    expect(result).toMatchObject({ result: { payload: { document: { language: 'en' } } } });
  });

  test('bounds PDF text sampling to the first 60k characters', async () => {
    rows();
    const english = 'The book is in the house and it was there that she had read the story. '.repeat(1_000);
    mocks.object.mockResolvedValueOnce({ Body: { transformToString: async () => JSON.stringify(parsed([english, turkish.repeat(200)])) } });
    await resolveReaderBootstrapState(request, 'book');
    expect(mocks.playback.mock.calls[0]?.[5]).toBe('en');
  });
});
