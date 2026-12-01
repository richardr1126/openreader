import { NextRequest, NextResponse } from 'next/server';
import { resolveApiPrincipal } from '@/lib/server/api/principal';
import { apiCatchResponse, apiErrorResponse } from '@/lib/server/api/responses';
import { audiobookCaller } from '@/lib/server/audiobooks/request';
import { isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import { listDocumentChapters } from '@/lib/server/documents/chapters';
import { requireDocument } from '@/lib/server/documents/resources';
import { createRequestLogger } from '@/lib/server/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { logger } = createRequestLogger({ route: '/api/v1/documents/[id]/chapters', request });
  try {
    const principal = await resolveApiPrincipal(request, 'documents:read');
    if (principal instanceof Response) return principal;
    const documentId = (await context.params).id.trim().toLowerCase();
    const document = await requireDocument(principal, documentId);
    const caller = await audiobookCaller(principal, documentId);
    if (caller instanceof Response) return caller;
    if (!isComputeWorkerAvailable()) return apiErrorResponse(503, 'COMPUTE_WORKER_REQUIRED', 'Compute worker is required to read document chapters.');
    return NextResponse.json(await listDocumentChapters(caller, documentId, document.name), { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof Response) return error;
    return apiCatchResponse(error, { logger, event: 'documents.chapters.failed', msg: 'Failed to read document chapters',
      normalize: { code: 'DOCUMENT_CHAPTERS_FAILED', errorClass: 'unknown' } });
  }
}
