/**
 * A bookmarked sentence, or a highlight over a run of sentences, positioned
 * exactly like reading progress: the segment key is its content identity in
 * the canonical playback plan and survives re-planning; the ordinal is a hint.
 * Both ends resolve through `resolveReadingPositionOrdinal`. A highlight is a
 * row with an end; a bookmark has none.
 */
export type HighlightSourceText = { key: string; ordinal: number; text: string };

export type DocumentBookmark = {
  id: string;
  documentId: string;
  segmentKey: string;
  segmentOrdinal: number;
  /** The last sentence a highlight covers; both null on a bookmark. */
  endSegmentKey: string | null;
  endSegmentOrdinal: number | null;
  /** Half-open UTF-16 offsets in endpoint text; null means the full endpoint. */
  startOffset?: number | null;
  endOffset?: number | null;
  /** Display text only where speech preprocessing changed a segment. */
  sourceTexts?: HighlightSourceText[] | null;
  /** Optional user-given name; null shows the snippet instead. */
  label: string | null;
  /** The bookmarked sentence or the start of the highlight, for list display. */
  snippet: string;
  createdAtMs: number;
  updatedAtMs: number;
};

/** An ordinary sentence bookmark. Highlight range metadata stays in the reader. */
export type PublicDocumentBookmark = Pick<DocumentBookmark,
  'id' | 'documentId' | 'segmentKey' | 'segmentOrdinal' | 'label' | 'snippet' | 'createdAtMs' | 'updatedAtMs'>;

export type CreateDocumentBookmarkInput = {
  /** Optional client-generated UUID, making a retried create idempotent. */
  id?: string;
  segmentKey: string;
  segmentOrdinal: number;
  /** Given together, and only for a highlight. */
  endSegmentKey?: string;
  endSegmentOrdinal?: number;
  startOffset?: number;
  endOffset?: number;
  sourceTexts?: HighlightSourceText[];
  label?: string | null;
  snippet: string;
};

export function isHighlight(bookmark: Pick<DocumentBookmark, 'endSegmentOrdinal'>): boolean {
  return bookmark.endSegmentOrdinal !== null;
}

/** Replace highlights atomically, rejecting edits based on an old snapshot. */
export type HighlightEdit = {
  expected: DocumentBookmark[];
  replacements: (CreateDocumentBookmarkInput & { id: string; sourceId?: string })[];
};
