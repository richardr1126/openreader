import { describe, expect, test } from 'vitest';
import { isCurrentPdfParseOperationAuthoritative } from '../../src/lib/server/pdf-parse/snapshot';
import type { PdfLayoutResolution } from '../../src/lib/server/compute-worker/protocol';

describe('pdf parse snapshot', () => {
  test('treats a replacement operation as newer than the previous artifact', () => {
    const resolution = (status: 'queued' | 'running' | 'succeeded' | 'failed'): PdfLayoutResolution => ({
      artifact: { objectKey: 'parsed/existing.json', layoutRevision: null, parserVersion: 'parser@1' },
      currentParserVersion: 'parser@1',
      operation: { status } as NonNullable<PdfLayoutResolution['operation']>,
    });

    expect(isCurrentPdfParseOperationAuthoritative(resolution('queued'))).toBe(true);
    expect(isCurrentPdfParseOperationAuthoritative(resolution('running'))).toBe(true);
    expect(isCurrentPdfParseOperationAuthoritative(resolution('failed'))).toBe(true);
    expect(isCurrentPdfParseOperationAuthoritative(resolution('succeeded'))).toBe(false);
    expect(isCurrentPdfParseOperationAuthoritative({
      artifact: { objectKey: 'parsed/existing.json', layoutRevision: null, parserVersion: 'parser@1' },
      currentParserVersion: 'parser@1',
      operation: null,
    })).toBe(false);
  });
});
