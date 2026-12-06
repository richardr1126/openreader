import type { CreateDocumentBookmarkInput, DocumentBookmark, HighlightEdit, PublicDocumentBookmark } from '@/types/bookmarks';
import { requestJson } from '@/lib/client/api/http';

function bookmarksUrl(documentId: string, bookmarkId?: string, readerOnly = false): string {
  const base = readerOnly ? `/api/documents/${encodeURIComponent(documentId)}/annotations`
    : `/api/v1/documents/${encodeURIComponent(documentId)}/bookmarks`;
  return bookmarkId ? `${base}/${encodeURIComponent(bookmarkId)}` : base;
}

export async function editDocumentHighlights(documentId: string, edit: HighlightEdit): Promise<DocumentBookmark[]> {
  const data = await requestJson<{ bookmarks: DocumentBookmark[] }>(bookmarksUrl(documentId, undefined, true), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(edit),
  }, 'Failed to save highlights');
  return data.bookmarks;
}

/** The web reader loads its bookmarks and private highlights together. */
export async function listReaderMarks(documentId: string, options?: { signal?: AbortSignal }): Promise<DocumentBookmark[]> {
  const result = await requestJson<{ bookmarks: DocumentBookmark[] }>(bookmarksUrl(documentId, undefined, true), {
    signal: options?.signal, cache: 'no-store',
  }, 'Failed to load bookmarks and highlights');
  return result.bookmarks;
}

/** Creating with a client-supplied `id` is idempotent, so a retry returns the stored bookmark. */
export async function createDocumentBookmark(
  documentId: string,
  input: CreateDocumentBookmarkInput,
  options?: { signal?: AbortSignal },
): Promise<PublicDocumentBookmark> {
  const data = await requestJson<{ bookmark: PublicDocumentBookmark }>(
    bookmarksUrl(documentId),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: options?.signal,
    },
    'Failed to create bookmark',
  );
  return data.bookmark;
}

/** A null or blank label clears it. */
export async function renameDocumentBookmark(
  documentId: string,
  bookmarkId: string,
  label: string | null,
  options?: { signal?: AbortSignal; highlight?: boolean },
): Promise<PublicDocumentBookmark> {
  const data = await requestJson<{ bookmark: PublicDocumentBookmark }>(
    bookmarksUrl(documentId, bookmarkId, options?.highlight),
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
      signal: options?.signal,
    },
    'Failed to rename bookmark',
  );
  return data.bookmark;
}

/** Resolves `false` when the bookmark was already gone. */
export async function deleteDocumentBookmark(
  documentId: string,
  bookmarkId: string,
  options?: { signal?: AbortSignal; highlight?: boolean },
): Promise<boolean> {
  const data = await requestJson<{ deleted: boolean }>(
    bookmarksUrl(documentId, bookmarkId, options?.highlight),
    { method: 'DELETE', signal: options?.signal },
    'Failed to delete bookmark',
  );
  return data.deleted;
}
