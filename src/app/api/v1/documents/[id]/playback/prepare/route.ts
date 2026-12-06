import { NextRequest, NextResponse } from 'next/server';
import { apiRequest } from '@/lib/server/api/request';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { isValidDocumentId } from '@/lib/server/documents/blobstore';
import { issueOperationEventTicket } from '@/lib/server/compute-worker/operation-event-ticket';
import { resolveOwnedReaderBootstrapState } from '@/lib/server/reader/bootstrap';
import { resolveUserDocumentScope } from '@/lib/server/tts/segments-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return apiRequest(request, 'audio:generate', async principal => {
    if (!principal.scopes.includes('documents:read')) {
      return apiErrorResponse(403, 'INSUFFICIENT_SCOPE', 'This request also needs the documents:read scope.');
    }
    const documentId = (await context.params).id.trim().toLowerCase();
    if (!isValidDocumentId(documentId)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid document ID.');
    const scope = await resolveUserDocumentScope(principal, documentId);
    if (!scope) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    const outcome = await resolveOwnedReaderBootstrapState(request, documentId, scope, {
      retryPdf: request.nextUrl.searchParams.get('retry') === 'true',
      throwAdmissionLimit: true,
    });
    if (outcome instanceof Response) return outcome;
    const { result, operationId } = outcome;
    if (result.status === 'error') {
      return apiErrorResponse(result.retryable ? 503 : 409, 'READER_BOOTSTRAP_FAILED', result.message);
    }
    if (result.status === 'pending') {
      if (!operationId) throw new Error('Reader preparation has no event source');
      return NextResponse.json({
        status: 'pending',
        operationId,
        eventTicket: issueOperationEventTicket(operationId, 'reader-bootstrap'),
      }, { status: 202, headers: { 'Referrer-Policy': 'no-referrer' } });
    }
    const { payload } = result;
    return NextResponse.json({
      status: 'ready',
      documentId,
      documentVersion: scope.documentVersion,
      readerType: payload.readerType,
      planId: payload.plan.planId,
      planSignature: payload.plan.planSignature,
      segments: payload.plan.segments,
      initialPosition: payload.initialPosition,
    });
  });
}
