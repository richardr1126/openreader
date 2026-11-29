import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  row: null as { dataJson: string; clientUpdatedAtMs: number } | null,
  resolve: vi.fn(),
}));
vi.mock('@openreader/database', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => (mocks.row ? [mocks.row] : []) }) }) }),
    insert: () => ({
      values: (values: { dataJson: string; clientUpdatedAtMs: number }) => ({
        onConflictDoUpdate: async ({ set }: { set: { dataJson: string } }) => {
          mocks.row = mocks.row ? { ...mocks.row, dataJson: set.dataJson } : values;
        },
      }),
    }),
  },
}));
vi.mock('@/lib/server/documents/blobstore', () => ({ documentKey: (id: string) => `documents/${id}` }));
vi.mock('@/lib/server/compute-worker/client', () => ({
  getComputeWorkerClient: () => ({ resolvePdfLayout: mocks.resolve }),
}));

import { dismissPdfLayoutUpdate, pinCurrentPdfLayout, resolvePinnedPdfLayout } from '@/lib/server/pdf-parse/layout-pin';

const scope = { documentId: 'a'.repeat(64), storageUserId: 'reader' };
const stored = () => JSON.parse(mocks.row!.dataJson);
const layout = (parserVersion: string | null) => ({
  artifact: parserVersion ? { objectKey: `${parserVersion}.json`, layoutRevision: null, parserVersion } : null,
  currentParserVersion: 'parser@2',
  operation: null,
});

beforeEach(() => {
  mocks.row = null;
  mocks.resolve.mockReset();
});

test('a reader keeps the layout it first opened and is offered the newer one', async () => {
  mocks.row = { dataJson: JSON.stringify({ schemaVersion: 1, language: 'en' }), clientUpdatedAtMs: 42 };
  mocks.resolve.mockResolvedValue(layout('parser@1'));
  expect(await resolvePinnedPdfLayout(scope)).toMatchObject({ artifact: { parserVersion: 'parser@1' }, updateAvailable: true });
  expect(stored()).toEqual({ schemaVersion: 1, language: 'en', pdfLayout: { parserVersion: 'parser@1' } });
  expect(mocks.row!.clientUpdatedAtMs).toBe(42);

  await resolvePinnedPdfLayout(scope);
  expect(mocks.resolve).toHaveBeenLastCalledWith(expect.objectContaining({ parserVersion: 'parser@1' }));
});

test('"Not now" stops the offer until a later version', async () => {
  mocks.resolve.mockResolvedValue(layout('parser@1'));
  await resolvePinnedPdfLayout(scope);
  await dismissPdfLayoutUpdate(scope);
  expect(stored().pdfLayout).toEqual({ parserVersion: 'parser@1', dismissedParserVersion: 'parser@2' });
  expect((await resolvePinnedPdfLayout(scope)).updateAvailable).toBe(false);
});

test('an update pins the current version even before its layout is parsed', async () => {
  mocks.resolve.mockImplementation(async ({ parserVersion }: { parserVersion?: string }) => layout(parserVersion === 'parser@2' ? null : 'parser@1'));
  await resolvePinnedPdfLayout(scope);
  const updated = await pinCurrentPdfLayout(scope);
  expect(stored().pdfLayout).toEqual({ parserVersion: 'parser@2' });
  expect(updated).toMatchObject({ artifact: null, updateAvailable: false });
});
