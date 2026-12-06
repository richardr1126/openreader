import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createDocumentBookmark,
  deleteDocumentBookmark,
  listReaderMarks,
  renameDocumentBookmark,
} from '@/lib/client/api/bookmarks';
import { importGutenbergBook } from '@/lib/client/api/documents';
import { ApiError } from '@/lib/client/api/http';

const DOC = 'a'.repeat(64);
const MARK = '0f8fad5b-d9cb-469f-a165-70867728950e';

function stubFetch(handler: (url: string, init?: RequestInit) => Response) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('bookmarks client API', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('calls the document-scoped routes with the expected methods and bodies', async () => {
    const bookmark = { id: MARK, documentId: DOC, segmentKey: 'k', segmentOrdinal: 0, snippet: 's' };
    const fetchMock = stubFetch((url, init) => {
      if (init?.method === 'DELETE') return Response.json({ deleted: true });
      if (init?.method === 'POST' || init?.method === 'PATCH') return Response.json({ bookmark });
      return Response.json(url.startsWith('/api/v1/') ? { data: [bookmark], nextCursor: null } : { bookmarks: [bookmark] });
    });

    await createDocumentBookmark(DOC, { segmentKey: 'k', segmentOrdinal: 0, snippet: 's' });
    await renameDocumentBookmark(DOC, MARK, 'Named');
    await expect(deleteDocumentBookmark(DOC, MARK)).resolves.toBe(true);
    await expect(listReaderMarks(DOC)).resolves.toEqual([bookmark]);
    await renameDocumentBookmark(DOC, MARK, 'Annotation', { highlight: true });
    await deleteDocumentBookmark(DOC, MARK, { highlight: true });

    expect(fetchMock.mock.calls.map(([url, init]) => [String(url), init?.method ?? 'GET'])).toEqual([
      [`/api/v1/documents/${DOC}/bookmarks`, 'POST'],
      [`/api/v1/documents/${DOC}/bookmarks/${MARK}`, 'PATCH'],
      [`/api/v1/documents/${DOC}/bookmarks/${MARK}`, 'DELETE'],
      [`/api/documents/${DOC}/annotations`, 'GET'],
      [`/api/documents/${DOC}/annotations/${MARK}`, 'PATCH'],
      [`/api/documents/${DOC}/annotations/${MARK}`, 'DELETE'],
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ label: 'Named' });
  });

  test('surfaces the server error message', async () => {
    stubFetch(() => Response.json({ error: { code: 'DOCUMENT_NOT_FOUND', message: 'Not found' } }, { status: 404 }));
    const failure = await renameDocumentBookmark(DOC, MARK, null).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).status).toBe(404);
    expect((failure as ApiError).message).toBe('Not found');
  });
});

describe('import metadata hints', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('a Gutenberg import submits its server-staged upload to document creation', async () => {
    const fetchMock = stubFetch((url) => {
      if (url === '/api/gutenberg/import') {
        return Response.json({
          uploadId: '123e4567-e89b-12d3-a456-426614174000',
          name: 'Pride and Prejudice.epub',
          type: 'epub',
          lastModified: 5,
          author: 'Jane Austen',
          language: 'en',
        });
      }
      return Response.json({ id: DOC, name: 'Pride and Prejudice.epub', type: 'epub' }, { status: 201 });
    });

    await importGutenbergBook(1342);
    const finalize = fetchMock.mock.calls.find(([url]) => String(url) === '/api/v1/documents');
    expect(JSON.parse(String(finalize?.[1]?.body))).toMatchObject({
      source: { type: 'upload', uploadId: '123e4567-e89b-12d3-a456-426614174000' },
    });
  });
});
