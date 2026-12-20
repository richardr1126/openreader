import { NextRequest, NextResponse } from 'next/server';
import { ensureDocumentPreview } from '@/lib/server/documents/previews';
import { validatePreviewRequest } from '../utils';
import { errorResponse } from '@/lib/server/errors/next-response';

export const dynamic = 'force-dynamic';

/** Whether a document's cover is ready, or the operation making it. */
export async function GET(req: NextRequest) {
  try {
    const validation = await validatePreviewRequest(req);
    if (validation.errorResponse) return validation.errorResponse;
    const preview = await ensureDocumentPreview(validation.doc, null);
    return preview.state === 'ready'
      ? NextResponse.json({ status: 'ready' }, { headers: { 'Cache-Control': 'no-store' } })
      : NextResponse.json({ status: preview.status, opId: preview.opId }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error, {
      apiErrorMessage: 'Failed to ensure document preview',
      normalize: { code: 'DOCUMENTS_PREVIEW_ENSURE_FAILED', errorClass: 'storage' },
    });
  }
}
