import { NextRequest, NextResponse } from 'next/server';
import { createReaderCommandsToken, createReaderStateToken } from '@openreader/tts/playback-token';
import { apiCatchResponse, apiErrorResponse } from '@/lib/server/api/responses';
import { requireAuthContext } from '@/lib/server/auth/auth';
import { getComputeWorkerPublicBaseUrl } from '@/lib/server/compute-worker/client';
import { createRequestLogger } from '@/lib/server/logger';
import { readerSharingApps, readerUserKey } from '@/lib/server/reader/presence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Long enough to open the stream; each reconnect asks for a new one. */
const TOKEN_TTL_MS = 60_000;

/**
 * Where this page opens its stream of what connected apps ask of it: the
 * worker, directly, so an open page holds nothing here.
 */
export async function GET(request: NextRequest) {
  const { logger } = createRequestLogger({ route: '/api/reader/presence/commands', request });
  try {
    const auth = await requireAuthContext(request);
    if (auth instanceof Response) return auth;
    const readerId = request.nextUrl.searchParams.get('readerId') ?? '';
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(readerId)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid reader ID.');
    // A page still open after the last reader app was disconnected stops reconnecting.
    if ((await readerSharingApps(auth.userId!)).length === 0) return apiErrorResponse(409, 'READER_SHARING_OFF', 'No connected app can see your reader.');
    const secret = process.env.TTS_PLAYBACK_TOKEN_SECRET?.trim();
    if (!secret) return apiErrorResponse(503, 'READER_COMMANDS_UNAVAILABLE', 'Reader commands are unavailable.');
    const token = createReaderCommandsToken({ userKey: readerUserKey(auth.userId!), readerId, exp: Date.now() + TOKEN_TTL_MS }, secret);
    const url = new URL('/v1/reader-commands/stream', getComputeWorkerPublicBaseUrl());
    url.searchParams.set('token', token);
    const changeUrl = new URL('/v1/reader-state/changed', url);
    changeUrl.searchParams.set('token', createReaderStateToken({
      userKey: readerUserKey(auth.userId!), role: 'publish', exp: Date.now() + 6 * 60_000,
    }, secret));
    return NextResponse.json({ url: url.toString(), changeUrl: changeUrl.toString() }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return apiCatchResponse(error, { logger, event: 'reader.commands.failed', msg: 'Reader command stream failed', normalize: { code: 'READER_COMMANDS_FAILED', errorClass: 'unknown' } });
  }
}
