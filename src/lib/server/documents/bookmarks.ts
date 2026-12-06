import { randomUUID } from 'node:crypto';
import { db } from '@openreader/database';
import { documents, userDocumentBookmarks } from '@openreader/database/schema';
import { runInDbTransaction } from '@openreader/database/run-in-transaction';
import { and, count, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import type { DocumentBookmark, HighlightSourceText } from '@/types/bookmarks';
import { nowTimestampMs } from '@/lib/shared/timestamps';
import { parseReadingPositionInput } from '@/lib/shared/reading-position';

export const BOOKMARK_LABEL_MAX_LENGTH = 200;
export const BOOKMARK_SNIPPET_MAX_LENGTH = 500;
export const MAX_BOOKMARKS_PER_DOCUMENT = 1000;

/** Every mark writer shares this lock, including rename and whole-item delete. */
export async function editBookmarksAtomically<T>(documentId: string, userId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  edit: (conn: any) => Promise<T>): Promise<T> {
  return runInDbTransaction(async (conn) => {
    const owned = await conn.update(documents).set({ id: documentId }).where(and(eq(documents.id, documentId), eq(documents.userId, userId))).returning({ id: documents.id });
    if (owned.length === 0) throw new Error('Document is no longer available to this reader');
    return edit(conn);
  });
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type BookmarkRow = {
  id: string;
  documentId: string;
  segmentKey: string;
  segmentOrdinal: number;
  endSegmentKey: string | null;
  endSegmentOrdinal: number | null;
  startOffset: number | null;
  endOffset: number | null;
  sourceTexts: string | null;
  label: string | null;
  snippet: string;
  createdAt: number | null;
  updatedAt: number | null;
};

/** Column selection matching {@link BookmarkRow}, for selects and `returning`. */
export const bookmarkSelection = {
  id: userDocumentBookmarks.id,
  documentId: userDocumentBookmarks.documentId,
  segmentKey: userDocumentBookmarks.segmentKey,
  segmentOrdinal: userDocumentBookmarks.segmentOrdinal,
  endSegmentKey: userDocumentBookmarks.endSegmentKey,
  endSegmentOrdinal: userDocumentBookmarks.endSegmentOrdinal,
  startOffset: userDocumentBookmarks.startOffset,
  endOffset: userDocumentBookmarks.endOffset,
  sourceTexts: userDocumentBookmarks.sourceTexts,
  label: userDocumentBookmarks.label,
  snippet: userDocumentBookmarks.snippet,
  createdAt: userDocumentBookmarks.createdAt,
  updatedAt: userDocumentBookmarks.updatedAt,
};

export type ParsedBookmarkCreate = {
  id: string | null;
  segmentKey: string;
  segmentOrdinal: number;
  endSegmentKey: string | null;
  endSegmentOrdinal: number | null;
  startOffset: number | null;
  endOffset: number | null;
  sourceTexts: string | null;
  label: string | null;
  snippet: string;
};

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function isValidBookmarkId(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

/**
 * `undefined` means "not provided"; null or a blank string clears the label.
 * Returns `false` for a value that is not a label at all.
 */
export function normalizeBookmarkLabel(value: unknown): string | null | undefined | false {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return false;
  const label = collapseWhitespace(value).slice(0, BOOKMARK_LABEL_MAX_LENGTH);
  return label || null;
}

export function parseBookmarkCreateBody(body: unknown): ParseResult<ParsedBookmarkCreate> {
  if (!body || typeof body !== 'object') return { ok: false, error: 'Invalid request body' };
  const record = body as Record<string, unknown>;

  let id: string | null = null;
  if (record.id !== undefined && record.id !== null) {
    const candidate = typeof record.id === 'string' ? record.id.trim().toLowerCase() : '';
    if (!isValidBookmarkId(candidate)) return { ok: false, error: 'Invalid bookmark id' };
    id = candidate;
  }

  const position = parseReadingPositionInput(record);
  if (!position) return { ok: false, error: 'Invalid segment position' };

  // A highlight names its last sentence too, at or after its first.
  let end: { endSegmentKey: string | null; endSegmentOrdinal: number | null } = { endSegmentKey: null, endSegmentOrdinal: null };
  if (record.endSegmentKey !== undefined || record.endSegmentOrdinal !== undefined) {
    const endPosition = parseReadingPositionInput({ segmentKey: record.endSegmentKey, segmentOrdinal: record.endSegmentOrdinal });
    if (!endPosition || endPosition.segmentOrdinal < position.segmentOrdinal) {
      return { ok: false, error: 'Invalid highlight end' };
    }
    end = { endSegmentKey: endPosition.segmentKey, endSegmentOrdinal: endPosition.segmentOrdinal };
  }

  const label = normalizeBookmarkLabel(record.label);
  const startOffset = record.startOffset ?? null;
  const endOffset = record.endOffset ?? null;
  const sourceTexts = record.sourceTexts ?? null;
  if (sourceTexts !== null && (end.endSegmentKey === null || !Array.isArray(sourceTexts) || sourceTexts.length > 1000
    || sourceTexts.some((source) => !source || typeof source !== 'object' || typeof source.key !== 'string'
      || !source.key || source.key.length > 1000 || !Number.isSafeInteger(source.ordinal) || source.ordinal < 0
      || typeof source.text !== 'string' || source.text.length > 100_000)
    || JSON.stringify(sourceTexts).length > 1_000_000)) {
    return { ok: false, error: 'Invalid highlight source text' };
  }
  if ((startOffset === null) !== (endOffset === null)
    || (startOffset !== null && (!Number.isSafeInteger(startOffset) || (startOffset as number) < 0
      || !Number.isSafeInteger(endOffset) || (endOffset as number) < 0 || end.endSegmentKey === null
      || (end.endSegmentOrdinal === position.segmentOrdinal && (endOffset as number) <= (startOffset as number))))) {
    return { ok: false, error: 'Invalid highlight offsets' };
  }
  if (label === false) return { ok: false, error: 'Invalid label' };

  if (typeof record.snippet !== 'string') return { ok: false, error: 'Invalid snippet' };
  const snippet = collapseWhitespace(record.snippet).slice(0, BOOKMARK_SNIPPET_MAX_LENGTH);

  return {
    ok: true,
    value: { id, ...position, ...end, startOffset: startOffset as number | null, endOffset: endOffset as number | null,
      sourceTexts: sourceTexts === null ? null : JSON.stringify((sourceTexts as HighlightSourceText[]).map(({ key, ordinal, text }) => ({ key, ordinal, text }))), label: label ?? null, snippet },
  };
}

/** Maps a stored row to the API shape. */
export function toDocumentBookmark(row: BookmarkRow): DocumentBookmark {
  return {
    id: row.id,
    documentId: row.documentId,
    segmentKey: row.segmentKey,
    segmentOrdinal: Number(row.segmentOrdinal),
    endSegmentKey: row.endSegmentOrdinal === null ? null : row.endSegmentKey,
    endSegmentOrdinal: row.endSegmentOrdinal === null ? null : Number(row.endSegmentOrdinal),
    startOffset: row.startOffset ?? null,
    endOffset: row.endOffset ?? null,
    sourceTexts: row.sourceTexts ? JSON.parse(row.sourceTexts) as HighlightSourceText[] : null,
    label: row.label ?? null,
    snippet: row.snippet ?? '',
    createdAtMs: Number(row.createdAt ?? 0),
    updatedAtMs: Number(row.updatedAt ?? 0),
  };
}


type MarkKind = 'bookmark' | 'highlight';

function markWhere(documentId: string, userId: string, kind?: MarkKind, id?: string) {
  return and(eq(userDocumentBookmarks.userId, userId), eq(userDocumentBookmarks.documentId, documentId),
    id === undefined ? undefined : eq(userDocumentBookmarks.id, id),
    kind === 'bookmark' ? isNull(userDocumentBookmarks.endSegmentOrdinal)
      : kind === 'highlight' ? isNotNull(userDocumentBookmarks.endSegmentOrdinal) : undefined);
}

/** Public bookmarks never read private highlight rows. The reader's private view combines both in one read. */
export async function listDocumentMarks(documentId: string, userId: string, kind?: MarkKind) {
  return await db.select(bookmarkSelection).from(userDocumentBookmarks)
    .where(markWhere(documentId, userId, kind))
    .orderBy(desc(userDocumentBookmarks.createdAt), desc(userDocumentBookmarks.id)) as BookmarkRow[];
}

export function renameDocumentMark(documentId: string, userId: string, id: string, kind: MarkKind, label: string | null) {
  return editBookmarksAtomically(documentId, userId, async conn => {
    const [row] = (await conn.update(userDocumentBookmarks).set({ label, updatedAt: nowTimestampMs() })
      .where(markWhere(documentId, userId, kind, id)).returning(bookmarkSelection)) as BookmarkRow[];
    return row ?? null;
  });
}

export function deleteDocumentMark(documentId: string, userId: string, id: string, kind: MarkKind) {
  return editBookmarksAtomically(documentId, userId, async conn => {
    const rows = await conn.delete(userDocumentBookmarks)
      .where(markWhere(documentId, userId, kind, id)).returning({ id: userDocumentBookmarks.id });
    return rows.length > 0;
  });
}

export function toPublicBookmark(row: BookmarkRow) {
  return {
    id: row.id, documentId: row.documentId, segmentKey: row.segmentKey, segmentOrdinal: Number(row.segmentOrdinal),
    label: row.label ?? null, snippet: row.snippet ?? '',
    createdAtMs: Number(row.createdAt ?? 0), updatedAtMs: Number(row.updatedAt ?? 0),
  };
}


type SentenceBookmarkInput = Pick<ParsedBookmarkCreate, 'id' | 'segmentKey' | 'segmentOrdinal' | 'label' | 'snippet'>;

type CreateSentenceBookmarkResult = { status: 'created' | 'existing'; row: BookmarkRow } | { status: 'conflict' } | { status: 'limit' };

export function createSentenceBookmark(documentId: string, userId: string, input: SentenceBookmarkInput): Promise<CreateSentenceBookmarkResult> {
  return editBookmarksAtomically(documentId, userId, async conn => {
    const findById = async (id: string): Promise<BookmarkRow | undefined> => {
      const [row] = await conn.select(bookmarkSelection).from(userDocumentBookmarks)
        .where(and(eq(userDocumentBookmarks.id, id), eq(userDocumentBookmarks.userId, userId))).limit(1) as BookmarkRow[];
      return row;
    };
    const existing = input.id ? await findById(input.id) : undefined;
    if (existing) return existing.documentId === documentId && existing.endSegmentOrdinal === null
      ? { status: 'existing', row: existing } : { status: 'conflict' };

    // Highlights and bookmarks share the same storage cap and document lock.
    const [{ value }] = await conn.select({ value: count() }).from(userDocumentBookmarks)
      .where(markWhere(documentId, userId));
    if (Number(value) >= MAX_BOOKMARKS_PER_DOCUMENT) return { status: 'limit' };

    const id = input.id ?? randomUUID();
    const now = nowTimestampMs();
    const [stored] = await conn.insert(userDocumentBookmarks).values({
      id, documentId, userId, segmentKey: input.segmentKey, segmentOrdinal: input.segmentOrdinal,
      label: input.label, snippet: input.snippet, createdAt: now, updatedAt: now,
    }).onConflictDoNothing().returning(bookmarkSelection) as BookmarkRow[];
    return stored ? { status: 'created', row: stored } : { status: 'conflict' };
  });
}
