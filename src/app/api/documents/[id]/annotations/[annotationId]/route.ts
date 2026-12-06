import { NextRequest, NextResponse } from 'next/server';
import { resolveOwnedDocumentAccess } from '@/lib/server/documents/access';
import { isValidDocumentId } from '@/lib/server/documents/blobstore';
import {
  deleteDocumentMark,
  isValidBookmarkId,
  renameDocumentMark,
  normalizeBookmarkLabel,
  toDocumentBookmark,
} from '@/lib/server/documents/bookmarks';
import { errorResponse } from '@/lib/server/errors/next-response';
import { errorToLog, serverLogger } from '@/lib/server/logger';

export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string; annotationId: string }> };

async function resolveTarget(req: NextRequest, ctx: RouteContext) {
  const params = await ctx.params;
  const documentId = (params.id || '').trim().toLowerCase();
  const annotationId = (params.annotationId || '').trim().toLowerCase();
  if (!isValidDocumentId(documentId)) {
    return NextResponse.json({ error: 'Invalid document id' }, { status: 400 });
  }
  if (!isValidBookmarkId(annotationId)) {
    return NextResponse.json({ error: 'Invalid annotation id' }, { status: 400 });
  }
  const scope = await resolveOwnedDocumentAccess(req, documentId);
  if (scope instanceof Response) return scope;
  return { annotationId, documentId, userId: scope.ownerUserId };
}

/** Renames a private highlight. Body: `{ label: string | null }`; null or blank clears it. */
export async function PATCH(req: NextRequest, ctx: RouteContext) {
  try {
    const target = await resolveTarget(req, ctx);
    if (target instanceof Response) return target;

    const body = (await req.json().catch(() => null)) as { label?: unknown } | null;
    const label = normalizeBookmarkLabel(body?.label);
    if (label === false || label === undefined) {
      return NextResponse.json({ error: 'Invalid label' }, { status: 400 });
    }

    const updated = await renameDocumentMark(target.documentId, target.userId, target.annotationId, 'highlight', label);
    if (!updated) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ bookmark: toDocumentBookmark(updated) });
  } catch (error) {
    serverLogger.error({
      event: 'documents.bookmarks.update.failed',
      error: errorToLog(error),
    }, 'Failed to update document bookmark');
    return errorResponse(error, {
      apiErrorMessage: 'Failed to update bookmark',
      normalize: { code: 'DOCUMENTS_BOOKMARKS_UPDATE_FAILED', errorClass: 'db' },
    });
  }
}

/** Hard-deletes a private highlight. Idempotent: `{ deleted: false }` when it was already gone. */
export async function DELETE(req: NextRequest, ctx: RouteContext) {
  try {
    const target = await resolveTarget(req, ctx);
    if (target instanceof Response) return target;

    const deleted = await deleteDocumentMark(target.documentId, target.userId, target.annotationId, 'highlight');
    return NextResponse.json({ deleted });
  } catch (error) {
    serverLogger.error({
      event: 'documents.bookmarks.delete.failed',
      error: errorToLog(error),
    }, 'Failed to delete document bookmark');
    return errorResponse(error, {
      apiErrorMessage: 'Failed to delete bookmark',
      normalize: { code: 'DOCUMENTS_BOOKMARKS_DELETE_FAILED', errorClass: 'db' },
    });
  }
}
