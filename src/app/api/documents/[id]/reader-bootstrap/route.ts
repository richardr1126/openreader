import { NextRequest, NextResponse } from 'next/server';
import { isValidDocumentId } from '@/lib/server/documents/blobstore';
import { errorResponse } from '@/lib/server/errors/next-response';
import { createRequestLogger } from '@/lib/server/logger';
import { issueOperationEventTicket } from '@/lib/server/compute-worker/operation-event-ticket';
import { resolveReaderBootstrapState } from '@/lib/server/reader/bootstrap';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { logger } = createRequestLogger({
    route: '/api/documents/[id]/reader-bootstrap',
    request,
  });
  try {
    const { id: rawId } = await context.params;
    const documentId = rawId.trim().toLowerCase();
    if (!isValidDocumentId(documentId)) {
      return NextResponse.json(
        { status: 'error', message: 'Invalid document id.', retryable: false },
        { status: 400 },
      );
    }
    const watching = request.nextUrl.searchParams.get('watch') === 'true';
    const resolution = await resolveReaderBootstrapState(request, documentId, {
      retryPdf: !watching && request.nextUrl.searchParams.get('retry') === 'true',
      preparationOperationId: watching ? request.nextUrl.searchParams.get('operationId') : null,
    });
    if (resolution instanceof Response) return resolution;
    const { result, operationId } = resolution;
    if (watching && result.status === 'pending' && !operationId) {
      throw new Error('Pending reader bootstrap has no worker operation');
    }
    const body = watching && result.status === 'pending' && operationId
      ? { ...result, eventTicket: issueOperationEventTicket(operationId, 'reader-bootstrap') }
      : result;
    return NextResponse.json(body, {
      status: result.status === 'pending' ? 202 : 200,
      headers: {
        'Cache-Control': 'private, no-store',
        Vary: 'Cookie, Authorization',
      },
    });
  } catch (error) {
    return errorResponse(error, {
      logger,
      event: 'reader.bootstrap.failed',
      msg: 'Failed to bootstrap reader',
      apiErrorMessage: 'Failed to prepare reader',
      normalize: { code: 'READER_BOOTSTRAP_FAILED', errorClass: 'unknown' },
    });
  }
}
