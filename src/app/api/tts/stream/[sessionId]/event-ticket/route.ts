import { NextRequest, NextResponse } from 'next/server';
import { resolveTtsPlaybackSession } from '@/lib/server/tts/playback-sessions';
import { isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import { operationEventTicketResponse } from '@/lib/server/compute-worker/operation-event-ticket';
import { createRequestLogger } from '@/lib/server/logger';
import { errorResponse } from '@/lib/server/errors/next-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Authorize a worker subscription for the current playback operation. */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ sessionId: string }> },
) {
  const { logger } = createRequestLogger({
    route: '/api/tts/stream/[sessionId]/event-ticket',
    request,
  });
  try {
    if (!isComputeWorkerAvailable()) {
      return NextResponse.json(
        { error: 'Compute worker is required for progressive TTS playback.' },
        { status: 503 },
      );
    }

    const { sessionId } = await context.params;
    const session = await resolveTtsPlaybackSession(request, sessionId);
    if (session instanceof Response) return session;

    if (!session.workerOpId) {
      return NextResponse.json({ error: 'Playback session has no worker operation yet' }, { status: 409 });
    }
    const operationId = request.nextUrl.searchParams.get('operationId');
    if (operationId && operationId !== session.workerOpId) {
      // Event IDs belong to an operation. Never replay an old operation's
      // Last-Event-ID against its successor; the cursor response retargets SSE.
      return NextResponse.json({ error: 'Playback operation was replaced' }, { status: 409 });
    }

    return operationEventTicketResponse(session.workerOpId);
  } catch (error) {
    return errorResponse(error, {
      logger,
      event: 'tts.playback.events_failed',
      msg: 'Failed to authorize TTS playback events',
      apiErrorMessage: 'Failed to authorize TTS playback events',
      normalize: { code: 'TTS_PLAYBACK_EVENTS_FAILED', errorClass: 'upstream' },
    });
  }
}
