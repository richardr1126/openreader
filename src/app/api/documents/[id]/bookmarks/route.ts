import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, count, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@openreader/database';
import { userDocumentBookmarks } from '@openreader/database/schema';
import { isHighlight, type HighlightEdit } from '@/types/bookmarks';
import { resolveOwnedDocumentAccess } from '@/lib/server/documents/access';
import { isValidDocumentId } from '@/lib/server/documents/blobstore';
import {
  MAX_BOOKMARKS_PER_DOCUMENT,
  BOOKMARK_LABEL_MAX_LENGTH,
  editBookmarksAtomically,
  bookmarkSelection,
  parseBookmarkCreateBody,
  toDocumentBookmark,
  type BookmarkRow,
} from '@/lib/server/documents/bookmarks';
import { errorResponse } from '@/lib/server/errors/next-response';
import { errorToLog, serverLogger } from '@/lib/server/logger';
import { nowTimestampMs } from '@/lib/shared/timestamps';

export const dynamic = 'force-dynamic';

function documentIdFrom(id: string | undefined): string | null {
  const documentId = (id || '').trim().toLowerCase();
  return isValidDocumentId(documentId) ? documentId : null;
}

/** A range edit commits all surviving fragments together or changes nothing. */
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const documentId = documentIdFrom((await ctx.params).id);
    if (!documentId) return NextResponse.json({ error: 'Invalid document id' }, { status: 400 });
    const scope = await resolveOwnedDocumentAccess(req, documentId);
    if (scope instanceof Response) return scope;
    const body = await req.json().catch(() => null) as HighlightEdit | null;
    if (!body || !Array.isArray(body.expected) || !Array.isArray(body.replacements)
      || body.expected.length > MAX_BOOKMARKS_PER_DOCUMENT || body.replacements.length > MAX_BOOKMARKS_PER_DOCUMENT) {
      return NextResponse.json({ error: 'Invalid highlight edit' }, { status: 400 });
    }
    if (body.replacements.some((row) => typeof row?.label === 'string' && row.label.length > BOOKMARK_LABEL_MAX_LENGTH)) {
      return NextResponse.json({ error: 'Combined highlight names are too long' }, { status: 400 });
    }
    const parsed = body.replacements.map((row) => parseBookmarkCreateBody(row));
    if (parsed.some((row) => !row.ok || !row.value.id || row.value.endSegmentKey === null)
      || new Set(parsed.map((row) => row.ok ? row.value.id : null)).size !== parsed.length) {
      return NextResponse.json({ error: 'Invalid highlight replacements' }, { status: 400 });
    }
    return await editBookmarksAtomically(documentId, scope.ownerUserId, async (conn) => {
      const where = and(eq(userDocumentBookmarks.userId, scope.ownerUserId), eq(userDocumentBookmarks.documentId, documentId));
      const rows = (await conn.select(bookmarkSelection).from(userDocumentBookmarks).where(where)) as BookmarkRow[];
      const current = rows.map(toDocumentBookmark).filter(isHighlight);
      const comparable = (row: typeof current[number]) => JSON.stringify([
        row.id, row.documentId, row.segmentKey, row.segmentOrdinal, row.endSegmentKey, row.endSegmentOrdinal,
        row.startOffset ?? null, row.endOffset ?? null, row.label, row.snippet, row.createdAtMs, row.updatedAtMs,
        row.sourceTexts ?? null,
      ]);
      const snapshot = (values: typeof current) => values.map(comparable).sort().join('\n');
      if (body.expected.some((row) => !row || typeof row !== 'object') || snapshot(current) !== snapshot(body.expected)) {
        return NextResponse.json({ error: 'Highlights changed. Try the selection again.' }, { status: 409 });
      }
      if (rows.length - current.length + parsed.length > MAX_BOOKMARKS_PER_DOCUMENT) {
        return NextResponse.json({ error: 'This document has too many saved marks' }, { status: 409 });
      }
      const originals = new Map(current.map((row) => [row.id, row]));
      if (body.replacements.some((row) => row.sourceId !== undefined && !originals.has(row.sourceId))) {
        return NextResponse.json({ error: 'Invalid highlight source' }, { status: 400 });
      }
      if (current.length) await conn.delete(userDocumentBookmarks).where(and(where, inArray(userDocumentBookmarks.id, current.map((row) => row.id))));
      const now = nowTimestampMs();
      for (let index = 0; index < parsed.length; index += 1) {
        const result = parsed[index];
        if (!result.ok) throw new Error('Invalid replacement');
        const input = result.value;
        const original = originals.get(input.id!) ?? originals.get(body.replacements[index].sourceId ?? '');
        await conn.insert(userDocumentBookmarks).values({
          ...input, id: input.id!, userId: scope.ownerUserId, documentId,
          createdAt: original?.createdAtMs ?? now, updatedAt: now,
        });
      }
      const stored = (await conn.select(bookmarkSelection).from(userDocumentBookmarks).where(where).orderBy(desc(userDocumentBookmarks.createdAt))) as BookmarkRow[];
      return NextResponse.json({ bookmarks: stored.map(toDocumentBookmark) });
    });
  } catch (error) {
    serverLogger.error({
      event: 'documents.highlights.edit.failed',
      error: errorToLog(error),
    }, 'Failed to save document highlights');
    return errorResponse(error, {
      apiErrorMessage: 'Failed to save highlights',
      normalize: { code: 'DOCUMENTS_HIGHLIGHTS_EDIT_FAILED', errorClass: 'db' },
    });
  }
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const documentId = documentIdFrom((await ctx.params).id);
    if (!documentId) return NextResponse.json({ error: 'Invalid document id' }, { status: 400 });

    const scope = await resolveOwnedDocumentAccess(req, documentId);
    if (scope instanceof Response) return scope;

    const rows = (await db
      .select(bookmarkSelection)
      .from(userDocumentBookmarks)
      .where(and(
        eq(userDocumentBookmarks.userId, scope.ownerUserId),
        eq(userDocumentBookmarks.documentId, documentId),
      ))
      .orderBy(desc(userDocumentBookmarks.createdAt))) as BookmarkRow[];

    return NextResponse.json({ bookmarks: rows.map(toDocumentBookmark) });
  } catch (error) {
    serverLogger.error({
      event: 'documents.bookmarks.list.failed',
      error: errorToLog(error),
    }, 'Failed to load document bookmarks');
    return errorResponse(error, {
      apiErrorMessage: 'Failed to load bookmarks',
      normalize: { code: 'DOCUMENTS_BOOKMARKS_LIST_FAILED', errorClass: 'db' },
    });
  }
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const documentId = documentIdFrom((await ctx.params).id);
    if (!documentId) return NextResponse.json({ error: 'Invalid document id' }, { status: 400 });

    const scope = await resolveOwnedDocumentAccess(req, documentId);
    if (scope instanceof Response) return scope;

    const parsed = parseBookmarkCreateBody(await req.json().catch(() => null));
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const input = parsed.value;

    return await editBookmarksAtomically(documentId, scope.ownerUserId, async (conn) => {
    const ownedBookmark = (id: string) => and(
      eq(userDocumentBookmarks.id, id),
      eq(userDocumentBookmarks.userId, scope.ownerUserId),
    );

    if (input.id) {
      const [existing] = (await conn
        .select(bookmarkSelection)
        .from(userDocumentBookmarks)
        .where(ownedBookmark(input.id))
        .limit(1)) as BookmarkRow[];
      if (existing) {
        if (existing.documentId !== documentId) {
          return NextResponse.json({ error: 'Bookmark id already exists' }, { status: 409 });
        }
        return NextResponse.json({ bookmark: toDocumentBookmark(existing) });
      }
    }

    const [{ value: existingCount }] = await conn
      .select({ value: count() })
      .from(userDocumentBookmarks)
      .where(and(
        eq(userDocumentBookmarks.userId, scope.ownerUserId),
        eq(userDocumentBookmarks.documentId, documentId),
      ));
    if (Number(existingCount) >= MAX_BOOKMARKS_PER_DOCUMENT) {
      return NextResponse.json({ error: 'This document has too many bookmarks' }, { status: 409 });
    }

    const id = input.id ?? randomUUID();
    const now = nowTimestampMs();
    await conn
      .insert(userDocumentBookmarks)
      .values({
        id,
        userId: scope.ownerUserId,
        documentId,
        segmentKey: input.segmentKey,
        segmentOrdinal: input.segmentOrdinal,
        endSegmentKey: input.endSegmentKey,
        endSegmentOrdinal: input.endSegmentOrdinal,
        startOffset: input.startOffset,
        endOffset: input.endOffset,
        sourceTexts: input.sourceTexts,
        label: input.label,
        snippet: input.snippet,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();

    const [stored] = (await conn
      .select(bookmarkSelection)
      .from(userDocumentBookmarks)
      .where(ownedBookmark(id))
      .limit(1)) as BookmarkRow[];
    if (!stored || stored.documentId !== documentId) {
      return NextResponse.json({ error: 'Bookmark id already exists' }, { status: 409 });
    }
    return NextResponse.json({ bookmark: toDocumentBookmark(stored) }, { status: 201 });
    });
  } catch (error) {
    serverLogger.error({
      event: 'documents.bookmarks.create.failed',
      error: errorToLog(error),
    }, 'Failed to create document bookmark');
    return errorResponse(error, {
      apiErrorMessage: 'Failed to create bookmark',
      normalize: { code: 'DOCUMENTS_BOOKMARKS_CREATE_FAILED', errorClass: 'db' },
    });
  }
}
