import { NextRequest, NextResponse } from 'next/server';
import { dismissPdfLayoutUpdate } from '@/lib/server/pdf-parse/layout-pin';
import { resolveSegmentDocumentScope } from '@/lib/server/tts/segments-auth';
import { isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import { errorResponse } from '@/lib/server/errors/next-response';

export const dynamic = 'force-dynamic';

/** "Not now" for a newer PDF layout: the reader is not offered that version again. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const documentId = (await ctx.params).id.trim().toLowerCase();
    const scope = await resolveSegmentDocumentScope(req, documentId);
    if (scope instanceof Response) return scope;
    if (scope.readerType !== 'pdf') {
      return NextResponse.json({ error: 'Only a PDF has a page layout' }, { status: 400 });
    }
    if (!isComputeWorkerAvailable()) {
      return NextResponse.json({ error: 'Compute worker is required to read the PDF layout.' }, { status: 503 });
    }
    await dismissPdfLayoutUpdate({ documentId, storageUserId: scope.storageUserId });
    return NextResponse.json({ dismissed: true });
  } catch (error) {
    return errorResponse(error, {
      apiErrorMessage: 'Failed to dismiss the layout update',
      normalize: { code: 'PDF_LAYOUT_DISMISS_FAILED', errorClass: 'db' },
    });
  }
}
