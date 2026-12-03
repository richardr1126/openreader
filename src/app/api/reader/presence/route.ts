import { NextRequest, NextResponse } from 'next/server';
import { readApiJson } from '@/lib/server/api/body';
import { apiCatchResponse, apiErrorResponse } from '@/lib/server/api/responses';
import { requireAuthContext } from '@/lib/server/auth/auth';
import { getComputeWorkerClient, isComputeWorkerInvalidRequestError } from '@/lib/server/compute-worker/client';
import type { ReaderAnswer, ReaderOutcomeReport } from '@/lib/server/compute-worker/protocol';
import { createRequestLogger } from '@/lib/server/logger';
import { readerSharingApps, readerSharingDefault, readerUserKey, sharedDocument } from '@/lib/server/reader/presence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 16 * 1024;
const noStore = { 'Cache-Control': 'private, no-store' };

/**
 * An open page's replies to what its stream asked: what it shows, and what it
 * did with a command. Only a signed-in session reaches it; connected apps ask
 * through `/api/v1/reader`.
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

/** Which connected apps can see this reader. With none, the page opens no stream. */
export async function GET(request: NextRequest) {
  return withUser(request, 'reader.presence.apps_failed', async userId =>
    NextResponse.json({ apps: await readerSharingApps(userId) }, { headers: noStore }));
}

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
const noContent = () => new NextResponse(null, { status: 204, headers: noStore });

/**
 * Answers one question with what this page shows. A page that shares nothing
 * answers null, and so does one refused here, so the question ends without it.
 */
export async function PUT(request: NextRequest) {
  return withUser(request, 'reader.presence.answer_failed', async (userId) => {
    const { queryId, ...record } = await readApiJson(request, MAX_BODY_BYTES);
    const state = record.state as Record<string, unknown> | null | undefined;
    // The worker validates every field; the sharing check below needs these first.
    if (!isId(queryId) || !isId(record.readerId) || typeof state !== 'object'
      || (state !== null && typeof state.documentId !== 'string' && state.documentId !== null)) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid reader state.');
    }
    const answer = (body: ReaderAnswer) => getComputeWorkerClient().answerReaderQuery(readerUserKey(userId), queryId, body);
    const readerId = record.readerId;
    const refuse = async (status: 404 | 409, code: string, message: string) => {
      await answer({ readerId, state: null });
      return apiErrorResponse(status, code, message);
    };
    if (state === null) {
      await answer({ readerId, state: null });
      return noContent();
    }
    // Disconnecting the last reader app stops sharing, whatever a page still has open.
    if ((await readerSharingApps(userId)).length === 0) return refuse(409, 'READER_SHARING_OFF', 'No connected app can see your reader.');
    // Settings saved on another device apply here too: a document kept from apps never reaches the worker.
    // A tab away from any book is shown to apps only when the user shares by default.
    const document = state.documentId === null ? { shared: (await readerSharingDefault(userId)) === 'share' }
      : await sharedDocument(userId, state.documentId as string);
    if (!document) return refuse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    if (!document.shared) return refuse(409, 'DOCUMENT_NOT_SHARED', 'This document is kept from connected apps.');
    await answer(record as ReaderAnswer);
    return noContent();
  });
}

/** What this page did with a command. */
export async function POST(request: NextRequest) {
  return withUser(request, 'reader.presence.outcome_failed', async (userId) => {
    const { commandId, ...report } = await readApiJson(request, MAX_BODY_BYTES);
    if (!isId(commandId)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid command outcome.');
    await getComputeWorkerClient().reportReaderOutcome(readerUserKey(userId), commandId, report as ReaderOutcomeReport);
    return noContent();
  });
}
