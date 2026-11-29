import type { AudiobookCaller } from '@/lib/server/audiobooks/audiobooks';
import { ApiRequestError } from '@/lib/server/api/responses';
import { documentWebUrl } from '@/lib/server/documents/resources';
import { readDocumentPlan } from './plan';
import { BOOK_SEARCH_RESULT_LIMIT, searchBook } from '@/lib/shared/book-search';
import type { BaseDocument } from '@/types/documents';

export const DOCUMENT_SEARCH_QUERY_MAX_LENGTH = 200;
export const DOCUMENT_SEARCH_DEFAULT_LIMIT = 20;

export type DocumentSearchHit = {
  ordinal: number;
  /** Content identity of the sentence the match starts in; null only for an old plan without keys. */
  segmentKey: string | null;
  snippet: string;
  /** Half-open range of the match inside `snippet`. */
  matchStart: number;
  matchEnd: number;
  /** The PDF page the match is on; null for other formats. */
  page: number | null;
  /** Opens the reader at this match. */
  webUrl: string;
};

export type DocumentSearchResult = { data: DocumentSearchHit[]; truncated: boolean };

export function parseDocumentSearchQuery(value: string | null | undefined): string {
  const query = (value ?? '').trim();
  if (!query || query.length > DOCUMENT_SEARCH_QUERY_MAX_LENGTH) {
    throw new ApiRequestError(400, 'REQUEST_INVALID', `q must be 1 to ${DOCUMENT_SEARCH_QUERY_MAX_LENGTH} characters.`);
  }
  return query;
}

export function parseDocumentSearchLimit(value: number | string | null | undefined): number {
  if (value === null || value === undefined || value === '') return DOCUMENT_SEARCH_DEFAULT_LIMIT;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > BOOK_SEARCH_RESULT_LIMIT) {
    throw new ApiRequestError(400, 'REQUEST_INVALID', `limit must be a whole number from 1 to ${BOOK_SEARCH_RESULT_LIMIT}.`);
  }
  return limit;
}

/** A reader link that opens at one sentence; without a key it opens where the user left off. */
export function readerPositionUrl(document: Pick<BaseDocument, 'id' | 'type'>, segmentKey: string | null, page: number | null = null): string {
  const url = new URL(documentWebUrl(document));
  if (segmentKey) url.searchParams.set('at', segmentKey);
  // The reader opens a PDF page when the sentence is unknown or no longer in the plan.
  if (page !== null && document.type === 'pdf') url.searchParams.set('page', String(page));
  return url.toString();
}

/**
 * Full-text search inside one document, over the same reading plan the reader
 * uses, so every hit is a sentence the reader can seek to. A document that has
 * no plan yet gets one, as opening it would, which is admitted against the
 * user's compute limits. The request never waits for that plan: it answers
 * DOCUMENT_PREPARING with a retry time instead.
 */
export async function searchDocument(caller: AudiobookCaller, documentId: string, query: string, limit: number): Promise<DocumentSearchResult> {
  const { scope } = caller;
  const artifact = await readDocumentPlan(caller, documentId);
  const segments = new Map(artifact.segments.map(segment => [segment.ordinal, segment]));
  const { results, truncated } = searchBook(artifact.segments, query, limit);
  // The reader type picks the same reader route as the document type: DOCX opens as HTML.
  const document = { id: documentId, type: scope.readerType };
  return {
    truncated,
    data: results.map((hit) => {
      const segment = segments.get(hit.ordinal);
      const segmentKey = segment?.segmentKey ?? null;
      const page = segment?.locator?.readerType === 'pdf' && typeof segment.locator.page === 'number' ? segment.locator.page : null;
      return { ordinal: hit.ordinal, segmentKey, snippet: hit.snippet, matchStart: hit.matchStart, matchEnd: hit.matchEnd, page,
        webUrl: readerPositionUrl(document, segmentKey, page) };
    }),
  };
}
