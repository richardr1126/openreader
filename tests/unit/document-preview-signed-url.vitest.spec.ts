import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/lib/server/storage/s3', () => ({
  getS3Config: () => ({ bucket: 'covers', prefix: 'openreader' }),
  getS3Client: () => new S3Client({
    region: 'us-east-1',
    endpoint: 'https://storage.example.test',
    forcePathStyle: true,
    credentials: { accessKeyId: 'test-access', secretAccessKey: 'test-secret' },
  }),
  getS3InternalClient: vi.fn(),
}));

const { presignDocumentPreviewGet, DOCUMENT_PREVIEW_SIGNING_WINDOW_SECONDS } = await import('@/lib/server/documents/previews-blobstore');

const documentId = 'a'.repeat(64);
const day = DOCUMENT_PREVIEW_SIGNING_WINDOW_SECONDS * 1000;
const windowStart = Date.UTC(2026, 11, 14);

// Signs at a given wall-clock time, as the route does, so the test follows the real clock.
function signAt(version: string, nowMs: number) {
  vi.setSystemTime(nowMs);
  return presignDocumentPreviewGet(`openreader/${documentId}/card-400.jpg`, version);
}

describe('cover signed address', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  test('is one address for the whole signing window, so the browser keeps the image', async () => {
    const morning = await signAt('100', windowStart + 60_000);
    const evening = await signAt('100', windowStart + day - 60_000);

    expect(evening.url).toBe(morning.url);
    expect(morning.reusableForSeconds).toBe(DOCUMENT_PREVIEW_SIGNING_WINDOW_SECONDS - 60);
    expect(evening.reusableForSeconds).toBe(60);
    expect(new URL(morning.url).searchParams.get('X-Amz-Expires')).toBe(String(2 * DOCUMENT_PREVIEW_SIGNING_WINDOW_SECONDS));
  });

  test('changes with the cover version and with the next window', async () => {
    const current = await signAt('100', windowStart);
    const replaced = await signAt('200', windowStart);
    const tomorrow = await signAt('100', windowStart + day);

    expect(replaced.url).not.toBe(current.url);
    expect(tomorrow.url).not.toBe(current.url);
  });
});
