import { NextRequest, NextResponse } from 'next/server';
import { readApiJson } from '@/lib/server/api/body';
import { type ApiPrincipal } from '@/lib/server/api/principal';
import { apiRequest } from '@/lib/server/api/request';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { resolveUserDocumentScope } from '@/lib/server/tts/segments-auth';
import { isValidDocumentId } from '@/lib/server/documents/blobstore';
import {
  deleteDocumentMark,
  isValidBookmarkId,
  renameDocumentMark,
  normalizeBookmarkLabel,
  toPublicBookmark,
} from '@/lib/server/documents/bookmarks';

export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string; bookmarkId: string }> };

async function resolveTarget(principal: ApiPrincipal, ctx: RouteContext) {
  const params = await ctx.params;
  const documentId = (params.id || '').trim().toLowerCase();
  const bookmarkId = (params.bookmarkId || '').trim().toLowerCase();
  if (!isValidDocumentId(documentId)) {
    return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid document ID.');
  }
  if (!isValidBookmarkId(bookmarkId)) {
    return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid bookmark ID.');
  }
  const scope = await resolveUserDocumentScope(principal, documentId);
  if (!scope) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
  return { bookmarkId, documentId, userId: scope.userId };
}

/** Renames a bookmark. Body: `{ label: string | null }`; null or blank clears it. */
export async function PATCH(req: NextRequest, ctx: RouteContext) {
  return apiRequest(req, 'documents:write', async principal => {
    const target = await resolveTarget(principal, ctx);
    if (target instanceof Response) return target;

    const body = await readApiJson(req, 4 * 1024);
    const label = normalizeBookmarkLabel(body.label);
    if (label === false || label === undefined) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid label.');
    }

    const updated = await renameDocumentMark(target.documentId, target.userId, target.bookmarkId, 'bookmark', label);
    if (!updated) return apiErrorResponse(404, 'BOOKMARK_NOT_FOUND', 'Bookmark not found.');
    return NextResponse.json({ bookmark: toPublicBookmark(updated) });
  });
}

/** Hard-deletes a bookmark. Idempotent: `{ deleted: false }` when it was already gone. */
export async function DELETE(req: NextRequest, ctx: RouteContext) {
  return apiRequest(req, 'documents:write', async principal => {
    const target = await resolveTarget(principal, ctx);
    if (target instanceof Response) return target;

    const deleted = await deleteDocumentMark(target.documentId, target.userId, target.bookmarkId, 'bookmark');
    return NextResponse.json({ deleted });
  });
}
