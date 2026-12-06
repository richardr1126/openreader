import { NextRequest, NextResponse } from 'next/server';
import { readApiJson } from '@/lib/server/api/body';
import { apiRequest } from '@/lib/server/api/request';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { isValidDocumentId } from '@/lib/server/documents/blobstore';
import {
  createSentenceBookmark,
  listDocumentMarks,
  parseBookmarkCreateBody,
  toPublicBookmark,
} from '@/lib/server/documents/bookmarks';
import { resolveUserDocumentScope } from '@/lib/server/tts/segments-auth';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return apiRequest(req, 'documents:read', async principal => {
    const documentId = (await ctx.params).id.trim().toLowerCase();
    if (!isValidDocumentId(documentId)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid document ID.');
    const scope = await resolveUserDocumentScope(principal, documentId);
    if (!scope) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    const rows = await listDocumentMarks(documentId, scope.userId, 'bookmark');
    return NextResponse.json({ data: rows.map(toPublicBookmark), nextCursor: null });
  });
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return apiRequest(req, 'documents:write', async principal => {
    const documentId = (await ctx.params).id.trim().toLowerCase();
    if (!isValidDocumentId(documentId)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid document ID.');
    const scope = await resolveUserDocumentScope(principal, documentId);
    if (!scope) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    const body = await readApiJson(req, 12 * 1024);
    if (['endSegmentKey', 'endSegmentOrdinal', 'startOffset', 'endOffset', 'sourceTexts'].some(key => key in body)) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'This API saves sentence bookmarks, not highlight ranges.');
    }
    const parsed = parseBookmarkCreateBody(body);
    if (!parsed.ok) return apiErrorResponse(400, 'REQUEST_INVALID', parsed.error);
    const result = await createSentenceBookmark(documentId, scope.userId, parsed.value);
    if (result.status === 'limit') {
      return apiErrorResponse(409, 'BOOKMARK_LIMIT_REACHED', 'This document has too many saved marks.');
    }
    if (result.status === 'conflict') {
      return apiErrorResponse(409, 'BOOKMARK_ID_CONFLICT', 'Bookmark ID already exists.');
    }
    return NextResponse.json({ bookmark: toPublicBookmark(result.row) }, { status: result.status === 'created' ? 201 : 200 });
  });
}
