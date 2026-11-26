import { NextRequest, NextResponse } from 'next/server';
import { apiCatchResponse, apiErrorResponse } from '@/lib/server/api/responses';
import { resolveAudiobookCaller } from '@/lib/server/audiobooks/request';
import { isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import { parseDocumentSearchLimit, parseDocumentSearchQuery, searchDocument } from '@/lib/server/documents/search';
import { createRequestLogger } from '@/lib/server/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { logger } = createRequestLogger({ route: '/api/v1/documents/[id]/search', request });
  try {
    if (!isComputeWorkerAvailable()) {
      return apiErrorResponse(503, 'COMPUTE_WORKER_REQUIRED', 'Compute worker is required to search a document.');
    }
    const documentId = (await context.params).id.trim().toLowerCase();
    const caller = await resolveAudiobookCaller(request, documentId, 'documents:read');
    if (caller instanceof Response) return caller;
    const params = request.nextUrl.searchParams;
    const query = parseDocumentSearchQuery(params.get('q'));
    const limit = parseDocumentSearchLimit(params.get('limit'));
    const result = await searchDocument(caller, documentId, query, limit);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    // A PDF still parsing answers with its own response, such as DOCUMENT_PREPARING.
    if (error instanceof Response) return error;
    return apiCatchResponse(error, {
      logger,
      event: 'documents.search.failed',
      msg: 'Failed to search document',
      normalize: { code: 'DOCUMENT_SEARCH_FAILED', errorClass: 'unknown' },
    });
  }
}
