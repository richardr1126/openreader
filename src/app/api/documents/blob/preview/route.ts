import { NextRequest, NextResponse } from 'next/server';
import { ensureDocumentPreview } from '@/lib/server/documents/previews';
import { getDocumentPreviewBuffer, presignDocumentPreviewGet } from '@/lib/server/documents/previews-blobstore';
import { getBrowserStorageTransport } from '@/lib/server/storage/s3';
import { validatePreviewRequest } from './utils';
import { errorResponse } from '@/lib/server/errors/next-response';

export const dynamic = 'force-dynamic';

/**
 * The cover image at a stable address per document version (`v` is the
 * document's lastModified). A matching version is cached by the browser, so a
 * reload shows covers without a request: proxy transport serves the bytes as
 * immutable, presigned transport redirects to one signed address per signing
 * window. A cover still being made answers 202, which an image treats as an
 * error and its tile follows through the preview operation's events.
 */
export async function GET(req: NextRequest) {
  try {
    const validation = await validatePreviewRequest(req);
    if (validation.errorResponse) return validation.errorResponse;
    const { doc } = validation;
    const preview = await ensureDocumentPreview(doc, null);
    if (preview.state !== 'ready') {
      return NextResponse.json({ status: preview.status, opId: preview.opId }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
    }
    const version = String(doc.lastModified);
    const current = req.nextUrl.searchParams.get('v') === version;
    if (getBrowserStorageTransport() === 'presigned') {
      const signed = await presignDocumentPreviewGet(doc.id, null, version);
      return NextResponse.redirect(signed.url, {
        status: 307,
        headers: { 'Cache-Control': current ? `private, max-age=${signed.reusableForSeconds}` : 'no-store' },
      });
    }
    const body = await getDocumentPreviewBuffer(doc.id, null);
    return new NextResponse(body as unknown as BodyInit, {
      headers: {
        'Content-Type': 'image/jpeg',
        'Content-Length': String(body.byteLength),
        'Cache-Control': current ? 'private, max-age=31536000, immutable' : 'no-store',
      },
    });
  } catch (error) {
    return errorResponse(error, { apiErrorMessage: 'Failed to deliver document preview', normalize: { code: 'DOCUMENTS_PREVIEW_GET_FAILED', errorClass: 'storage' } });
  }
}
