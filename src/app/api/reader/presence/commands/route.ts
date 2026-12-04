import { NextRequest, NextResponse } from 'next/server';
import { apiCatchResponse, apiErrorResponse } from '@/lib/server/api/responses';
import { requireAuthContext } from '@/lib/server/auth/auth';
import { getComputeWorkerClient } from '@/lib/server/compute-worker/client';
import { createRequestLogger } from '@/lib/server/logger';
import { readerSharingApps, readerUserKey } from '@/lib/server/reader/presence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// The reader reconnects when the platform ends the stream.
export const maxDuration = 300;

/** What connected apps ask of this page: questions and commands, proxied from the worker. */
export async function GET(request: NextRequest) {
  const { logger } = createRequestLogger({ route: '/api/reader/presence/commands', request });
  try {
    const auth = await requireAuthContext(request);
    if (auth instanceof Response) return auth;
    const readerId = request.nextUrl.searchParams.get('readerId') ?? '';
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(readerId)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid reader ID.');
    // A page still open after the last reader app was disconnected stops reconnecting.
    if ((await readerSharingApps(auth.userId!)).length === 0) return apiErrorResponse(409, 'READER_SHARING_OFF', 'No connected app can see your reader.');
    const upstream = await getComputeWorkerClient().openReaderCommands(readerUserKey(auth.userId!), readerId, request.signal);
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel().catch(() => undefined);
      return apiErrorResponse(upstream.status >= 500 ? 503 : upstream.status || 502, 'READER_COMMANDS_UNAVAILABLE', 'Reader commands are unavailable.');
    }
    return new NextResponse(upstream.body, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  } catch (error) {
    return apiCatchResponse(error, { logger, event: 'reader.commands.failed', msg: 'Reader command stream failed', normalize: { code: 'READER_COMMANDS_FAILED', errorClass: 'unknown' } });
  }
}
