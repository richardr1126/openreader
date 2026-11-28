import { NextRequest, NextResponse } from 'next/server';
import { apiCatchResponse, apiErrorResponse } from '@/lib/server/api/responses';
import { requireAuthContext } from '@/lib/server/auth/auth';
import { getComputeWorkerClient, isComputeWorkerInvalidRequestError } from '@/lib/server/compute-worker/client';
import type { ReaderPresenceInput } from '@/lib/server/compute-worker/protocol';
import { createRequestLogger } from '@/lib/server/logger';
import { readerSharingApps, readerSharingDefault, readerUserKey, sharedDocument } from '@/lib/server/reader/presence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 16 * 1024;
const noStore = { 'Cache-Control': 'private, no-store' };

/**
 * The reader view's own channel to its live state. Only a signed-in session
 * reaches it; connected apps read the state through `/api/v1/reader`.
 */
async function withUser(request: NextRequest, event: string, run: (userId: string) => Promise<Response>): Promise<Response> {
  const { logger } = createRequestLogger({ route: '/api/reader/presence', request });
  try {
    const auth = await requireAuthContext(request);
    if (auth instanceof Response) return auth;
    return await run(auth.userId!);
  } catch (error) {
    if (isComputeWorkerInvalidRequestError(error)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid reader state.');
    return apiCatchResponse(error, { logger, event, msg: 'Reader presence request failed', normalize: { code: 'READER_PRESENCE_FAILED', errorClass: 'unknown' } });
  }
}

/** Which connected apps can see this reader. With none, the reader publishes nothing. */
export async function GET(request: NextRequest) {
  return withUser(request, 'reader.presence.apps_failed', async userId =>
    NextResponse.json({ apps: await readerSharingApps(userId) }, { headers: noStore }));
}

export async function PUT(request: NextRequest) {
  return withUser(request, 'reader.presence.publish_failed', async (userId) => {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return apiErrorResponse(413, 'REQUEST_TOO_LARGE', 'Reader state is too large.');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid reader state.');
    }
    // The worker validates every field; the sharing check below needs these two first.
    const record = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    if (!record || (typeof record.documentId !== 'string' && record.documentId !== null) || typeof record.readerId !== 'string') {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid reader state.');
    }
    const body = record as ReaderPresenceInput;
    // Disconnecting the last reader app stops sharing, whatever a reader view still has open.
    if ((await readerSharingApps(userId)).length === 0) {
      return apiErrorResponse(409, 'READER_SHARING_OFF', 'No connected app can see your reader.');
    }
    // Settings saved on another device apply here too: a document kept from apps never reaches the worker.
    // A tab away from any book is shown to apps only when the user shares by default.
    const document = body.documentId === null ? { shared: (await readerSharingDefault(userId)) === 'share' }
      : await sharedDocument(userId, body.documentId);
    if (!document) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    if (!document.shared) {
      await getComputeWorkerClient().removeReaderPresence(readerUserKey(userId), body.readerId);
      return apiErrorResponse(409, 'DOCUMENT_NOT_SHARED', 'This document is kept from connected apps.');
    }
    await getComputeWorkerClient().publishReaderPresence(readerUserKey(userId), body);
    return new NextResponse(null, { status: 204, headers: noStore });
  });
}

/** With `readerId`, removes only that view's state; without, sharing stops for every view. */
export async function DELETE(request: NextRequest) {
  return withUser(request, 'reader.presence.remove_failed', async (userId) => {
    const readerId = request.nextUrl.searchParams.get('readerId');
    await getComputeWorkerClient().removeReaderPresence(readerUserKey(userId), readerId);
    return new NextResponse(null, { status: 204, headers: noStore });
  });
}
