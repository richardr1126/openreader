import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { db } from '@openreader/database';
import { documentPreviews } from '@openreader/database/schema';
import { eq } from 'drizzle-orm';

const state = vi.hoisted(() => ({
  resolve: vi.fn(),
  create: vi.fn(),
  objects: new Set<string>(),
}));

vi.mock('@/lib/server/storage/s3', () => ({
  getS3Config: () => ({ bucket: 'covers', prefix: 'openreader' }),
  getS3InternalClient: () => ({
    send: async (command: { input: { Key: string } }) => {
      if (!state.objects.has(command.input.Key)) throw Object.assign(new Error('missing'), { name: 'NotFound' });
      return {};
    },
  }),
  getS3Client: vi.fn(),
}));
vi.mock('@/lib/server/compute-worker/client', () => ({
  isComputeWorkerAvailable: () => true,
  getComputeWorkerClient: () => ({ resolveDocumentPreview: state.resolve, createDocumentPreviewOperation: state.create }),
}));
vi.mock('@/lib/server/compute-limits/run-admitted', () => ({
  createAdmittedComputeOperation: ({ create }: { create: () => unknown }) => create(),
}));

const { ensureDocumentPreview } = await import('@/lib/server/documents/previews');

const id = 'c'.repeat(64);
const prefix = `openreader/document_previews_v1/ns/_default/${id}`;
const firstRelease = `${prefix}/card-400.jpg`;
const doc = (type: string, name: string) => ({ id, userId: 'reader', type, name, lastModified: 100 });
const artifact = (objectKey: string) => ({
  objectKey, contentType: 'image/jpeg', width: 400, height: 500, byteLength: 10, eTag: 'x', sourceLastModifiedMs: 100,
});

/** A cover made before text covers had a revision. */
async function storeFirstReleaseCover() {
  state.objects.add(firstRelease);
  await db.insert(documentPreviews).values({
    documentId: id, namespace: '', variant: 'card-400-jpeg', status: 'ready', sourceLastModifiedMs: 100,
    objectKey: firstRelease, width: 400,
  });
}

describe('replacing covers made by an earlier revision', () => {
  beforeEach(async () => {
    state.resolve.mockReset();
    state.create.mockReset();
    state.objects.clear();
    await db.delete(documentPreviews).where(eq(documentPreviews.documentId, id));
  });
  afterEach(async () => { await db.delete(documentPreviews).where(eq(documentPreviews.documentId, id)); });

  test.each([['html', 'article.md'], ['html', 'notes.txt']])('makes a stored %s cover again (%s)', async (type, name) => {
    await storeFirstReleaseCover();
    state.resolve.mockResolvedValueOnce({ artifact: null, operation: null });
    state.create.mockResolvedValueOnce({ status: 'queued', opId: 'again' });
    await expect(ensureDocumentPreview(doc(type, name), null)).resolves.toMatchObject({ state: 'pending', opId: 'again' });

    const current = `${prefix}/text-card-r2-400.jpg`;
    state.objects.add(current);
    state.resolve.mockResolvedValueOnce({ artifact: artifact(current), operation: null });
    await expect(ensureDocumentPreview(doc(type, name), null)).resolves.toMatchObject({ state: 'ready', objectKey: current });

    // Ready from here on, without asking the worker again.
    await expect(ensureDocumentPreview(doc(type, name), null)).resolves.toMatchObject({ state: 'ready', objectKey: current });
    expect(state.resolve).toHaveBeenCalledTimes(2);
    expect(state.create).toHaveBeenCalledOnce();
  });

  test.each([['pdf', 'book.pdf'], ['epub', 'book.epub']])('keeps a stored %s cover', async (type, name) => {
    await storeFirstReleaseCover();
    await expect(ensureDocumentPreview(doc(type, name), null)).resolves.toMatchObject({ state: 'ready', objectKey: firstRelease });
    expect(state.resolve).not.toHaveBeenCalled();
  });

  test('does not settle for the cover of a worker still on the earlier release', async () => {
    await storeFirstReleaseCover();
    state.resolve.mockResolvedValue({ artifact: artifact(firstRelease), operation: null });
    await expect(ensureDocumentPreview(doc('html', 'article.md'), null)).resolves.toMatchObject({ state: 'pending', status: 'failed' });

    const current = `${prefix}/text-card-r2-400.jpg`;
    state.objects.add(current);
    state.resolve.mockResolvedValue({ artifact: artifact(current), operation: null });
    await expect(ensureDocumentPreview(doc('html', 'article.md'), null)).resolves.toMatchObject({ state: 'ready', objectKey: current });
  });
});
