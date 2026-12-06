import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { drizzle } from 'drizzle-orm/better-sqlite3';

const mocks = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof drizzle>,
  sqlite: null as Database.Database | null,
  resolve: vi.fn(),
  getOperation: vi.fn(),
}));
vi.mock('@openreader/database', async () => {
  const [{ default: Sqlite }, { drizzle }] = await Promise.all([import('better-sqlite3'), import('drizzle-orm/better-sqlite3')]);
  mocks.sqlite = new Sqlite(':memory:');
  mocks.sqlite.exec(`CREATE TABLE document_settings (
    document_id text NOT NULL, user_id text NOT NULL, data_json text NOT NULL DEFAULT '{}',
    client_updated_at_ms integer NOT NULL DEFAULT 0, created_at integer, updated_at integer,
    PRIMARY KEY (document_id, user_id)
  )`);
  mocks.db = drizzle(mocks.sqlite);
  return { db: mocks.db };
});
vi.mock('@/lib/server/documents/blobstore', () => ({ documentKey: (id: string) => `documents/${id}` }));
vi.mock('@/lib/server/compute-worker/client', () => ({
  getComputeWorkerClient: () => ({ resolvePdfLayout: mocks.resolve, getOperation: mocks.getOperation }),
}));

import { updateDocumentSettingsRow } from '@/lib/server/documents/settings-row';
import { beginPinnedPdfLayoutReplacement, dismissPdfLayoutUpdate, pinCurrentPdfLayout, recordPinnedPdfLayoutReplacement, resolvePinnedPdfLayout } from '@/lib/server/pdf-parse/layout-pin';

const scope = { documentId: 'a'.repeat(64), storageUserId: 'reader' };
const key = { documentId: scope.documentId, userId: scope.storageUserId };
const row = () => mocks.sqlite!.prepare('SELECT data_json, client_updated_at_ms FROM document_settings').get() as
  { data_json: string; client_updated_at_ms: number } | undefined;
const stored = () => JSON.parse(row()!.data_json);
const seed = (data: object, clientUpdatedAtMs: number) => mocks.sqlite!
  .prepare('INSERT INTO document_settings (document_id, user_id, data_json, client_updated_at_ms, updated_at) VALUES (?, ?, ?, ?, 1)')
  .run(key.documentId, key.userId, JSON.stringify(data), clientUpdatedAtMs);
const layout = (parserVersion: string | null) => ({
  artifact: parserVersion ? { objectKey: `${parserVersion}.json`, layoutRevision: null, parserVersion } : null,
  currentParserVersion: 'parser@2',
  operation: null,
});

beforeEach(() => {
  mocks.sqlite!.exec('DELETE FROM document_settings');
  mocks.resolve.mockReset();
  mocks.getOperation.mockReset();
});
afterAll(() => mocks.sqlite?.close());

test('a reader keeps the layout it first opened and is offered the newer one', async () => {
  seed({ schemaVersion: 1, language: 'en' }, 42);
  mocks.resolve.mockResolvedValue(layout('parser@1'));
  expect(await resolvePinnedPdfLayout(scope)).toMatchObject({ artifact: { parserVersion: 'parser@1' }, updateAvailable: true });
  expect(stored()).toEqual({ schemaVersion: 1, language: 'en', pdfLayout: { parserVersion: 'parser@1' } });
  expect(row()!.client_updated_at_ms).toBe(42);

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

test('a write that lands in between is kept, not overwritten', async () => {
  mocks.resolve.mockResolvedValue(layout('parser@1'));
  seed({ schemaVersion: 1, language: 'en' }, 1);
  let interleaved = false;
  await updateDocumentSettingsRow(key, (current) => {
    if (!interleaved) {
      interleaved = true;
      mocks.sqlite!.prepare("UPDATE document_settings SET data_json = ?, updated_at = 2")
        .run(JSON.stringify({ ...current!.data, pdfLayout: { parserVersion: 'parser@2' } }));
    }
    return { data: { ...current!.data, language: 'fr' }, clientUpdatedAtMs: 5 };
  });
  expect(stored()).toEqual({ schemaVersion: 1, language: 'fr', pdfLayout: { parserVersion: 'parser@2' } });
});

test('a first open that loses the pin to another request serves the winning layout', async () => {
  mocks.resolve.mockImplementation(async ({ parserVersion }: { parserVersion?: string }) => {
    if (!parserVersion) seed({ schemaVersion: 1, pdfLayout: { parserVersion: 'parser@1' } }, 0);
    return layout(parserVersion ?? 'parser@2');
  });
  expect((await resolvePinnedPdfLayout(scope)).artifact?.parserVersion).toBe('parser@1');
  expect(stored().pdfLayout).toEqual({ parserVersion: 'parser@1' });
});

test('a forced redo tracks the authorized replacement even when the base parse has succeeded', async () => {
  seed({ schemaVersion: 1, pdfLayout: { parserVersion: 'parser@2' } }, 42);
  const base = layout('parser@2');
  mocks.resolve.mockResolvedValue(base);
  await beginPinnedPdfLayoutReplacement(scope, 'redo');
  await recordPinnedPdfLayoutReplacement(scope, 'parser@2', 'redo-op', { requestId: 'redo' });
  const replacement = { opId: 'redo-op', status: 'running',
    subject: { kind: 'pdf_layout', documentId: scope.documentId, namespace: null } };
  mocks.getOperation.mockResolvedValue(replacement);
  expect(await resolvePinnedPdfLayout(scope)).toMatchObject({ operation: replacement });
  expect(mocks.getOperation).toHaveBeenCalledWith('redo-op');

  // Publication can race the first artifact read. Resolve it again on success.
  mocks.resolve.mockResolvedValueOnce(base).mockResolvedValue({
    ...base, artifact: { ...base.artifact, objectKey: 'replacement.json' },
  });
  mocks.getOperation.mockResolvedValue({ ...replacement, status: 'succeeded' });
  expect(await resolvePinnedPdfLayout(scope)).toMatchObject({ artifact: { objectKey: 'replacement.json' } });
  expect(stored().pdfLayout).toEqual({ parserVersion: 'parser@2' });
  expect(row()!.client_updated_at_ms).toBe(42);
});

test('the stored replacement must belong to this PDF before it can be followed', async () => {
  seed({ schemaVersion: 1, pdfLayout: { parserVersion: 'parser@2', replacementOperationId: 'wrong-op' } }, 42);
  mocks.resolve.mockResolvedValue(layout('parser@2'));
  mocks.getOperation.mockResolvedValue({ opId: 'wrong-op', status: 'running',
    subject: { kind: 'pdf_layout', documentId: 'other-document', namespace: null } });
  expect(await resolvePinnedPdfLayout(scope)).toMatchObject({ operation: null });
  expect(stored().pdfLayout).toEqual({ parserVersion: 'parser@2' });
});

test('only the newest explicit redo can publish its operation to the pin', async () => {
  mocks.resolve.mockResolvedValue(layout('parser@2'));
  await beginPinnedPdfLayoutReplacement(scope, 'old');
  await beginPinnedPdfLayoutReplacement(scope, 'new');
  expect(await recordPinnedPdfLayoutReplacement(scope, 'parser@2', 'old-op', { requestId: 'old' })).toBe(false);
  expect(await recordPinnedPdfLayoutReplacement(scope, 'parser@2', 'new-op', { requestId: 'new' })).toBe(true);
  expect(await recordPinnedPdfLayoutReplacement(scope, 'parser@2', 'late-op', { requestId: 'old' })).toBe(false);
  expect(stored().pdfLayout).toEqual({ parserVersion: 'parser@2', replacementOperationId: 'new-op' });
});

test('a retry replaces only the failed operation it observed', async () => {
  seed({ schemaVersion: 1, pdfLayout: { parserVersion: 'parser@2', replacementOperationId: 'failed' } }, 42);
  expect(await recordPinnedPdfLayoutReplacement(scope, 'parser@2', 'retry', { failedOperationId: 'failed', previousParserVersion: 'parser@2' })).toBe(true);
  expect(await recordPinnedPdfLayoutReplacement(scope, 'parser@2', 'late', { failedOperationId: 'failed', previousParserVersion: 'parser@2' })).toBe(false);
  expect(stored().pdfLayout).toEqual({ parserVersion: 'parser@2', replacementOperationId: 'retry' });
});

test('a failed redo cannot be retried over a live explicit request, but an abandoned claim expires', async () => {
  seed({ schemaVersion: 1, pdfLayout: { parserVersion: 'parser@2', replacementOperationId: 'failed' } }, 42);
  mocks.resolve.mockResolvedValue(layout('parser@2'));
  mocks.getOperation.mockResolvedValue({ opId: 'failed', status: 'failed',
    subject: { kind: 'pdf_layout', documentId: scope.documentId, namespace: null } });
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
  try {
    await beginPinnedPdfLayoutReplacement(scope, 'explicit');
    expect(await resolvePinnedPdfLayout(scope)).toMatchObject({ replacementPending: true });
    expect(await recordPinnedPdfLayoutReplacement(scope, 'parser@2', 'retry', { failedOperationId: 'failed', previousParserVersion: 'parser@2' })).toBe(false);
    now.mockReturnValue(122_000);
    expect(await resolvePinnedPdfLayout(scope)).toMatchObject({ replacementPending: false });
    expect(await recordPinnedPdfLayoutReplacement(scope, 'parser@2', 'late-explicit', { requestId: 'explicit' })).toBe(false);
    expect(await recordPinnedPdfLayoutReplacement(scope, 'parser@2', 'retry', { failedOperationId: 'failed', previousParserVersion: 'parser@2' })).toBe(true);
    expect(stored().pdfLayout).toEqual({ parserVersion: 'parser@2', replacementOperationId: 'retry' });
  } finally {
    now.mockRestore();
  }
});

test('an automatic pin cannot erase a replacement recorded during its lookup', async () => {
  seed({ schemaVersion: 1, pdfLayout: { parserVersion: 'parser@1' } }, 42);
  mocks.resolve.mockImplementationOnce(async () => {
    await updateDocumentSettingsRow(key, row => ({ data: {
      ...row!.data, pdfLayout: { parserVersion: 'parser@1', replacementOperationId: 'redo-new' },
    }, clientUpdatedAtMs: 42 }));
    return layout('parser@2');
  }).mockResolvedValue(layout('parser@2'));
  mocks.getOperation.mockResolvedValue({ opId: 'redo-new', status: 'running',
    subject: { kind: 'pdf_layout', documentId: scope.documentId, namespace: null } });
  expect(await resolvePinnedPdfLayout(scope)).toMatchObject({ operation: { opId: 'redo-new' } });
  expect(stored().pdfLayout).toMatchObject({ parserVersion: 'parser@1', replacementOperationId: 'redo-new' });
});

test('a forced retry after a parser upgrade moves the pin atomically to the admitted version', async () => {
  seed({ schemaVersion: 1, pdfLayout: { parserVersion: 'parser@1', replacementOperationId: 'failed-old' } }, 42);
  expect(await recordPinnedPdfLayoutReplacement(scope, 'parser@2', 'retry-new', {
    failedOperationId: 'failed-old', previousParserVersion: 'parser@1',
  })).toBe(true);
  expect(stored().pdfLayout).toEqual({ parserVersion: 'parser@2', replacementOperationId: 'retry-new' });
});

test('the published replacement wins if the worker changed parser version during admission', async () => {
  seed({ schemaVersion: 1, pdfLayout: { parserVersion: 'parser@1', replacementOperationId: 'redo' } }, 42);
  mocks.resolve.mockImplementation(async ({ parserVersion }: { parserVersion?: string }) => layout(parserVersion ?? 'parser@2'));
  mocks.getOperation.mockResolvedValue({ opId: 'redo', status: 'succeeded', result: { parsedObjectKey: 'parser@2.json' },
    subject: { kind: 'pdf_layout', documentId: scope.documentId, namespace: null } });
  expect(await resolvePinnedPdfLayout(scope)).toMatchObject({ artifact: { objectKey: 'parser@2.json' } });
  expect(stored().pdfLayout).toEqual({ parserVersion: 'parser@2' });
});
