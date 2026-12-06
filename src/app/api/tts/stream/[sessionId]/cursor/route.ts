import { NextRequest, NextResponse } from 'next/server';
import { resolveTtsPlaybackSession } from '@/lib/server/tts/playback-sessions';
import { updateCanonicalPlaybackCursor } from '@/lib/server/tts/canonical-playback-cursor';
import { computeWorkerRefusal } from '@/lib/server/compute-worker/client';
import { createRequestLogger } from '@/lib/server/logger';
import { errorResponse } from '@/lib/server/errors/next-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Heartbeat the client's playback cursor for a playback session. The compute
 * worker uses this to enqueue bounded generation runs as playback advances.
 * Also rolls the session TTL so an actively-read session does not expire
 * mid-playback.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ sessionId: string }> },
) {
  const { logger } = createRequestLogger({
    route: '/api/tts/stream/[sessionId]/cursor',
    request,
  });
  try {
    const { sessionId } = await context.params;
    const session = await resolveTtsPlaybackSession(request, sessionId);
    if (session instanceof Response) return session;

    return await updateCanonicalPlaybackCursor(session, await request.json().catch(() => null));
  } catch (error) {
    const refusal = computeWorkerRefusal(error);
    if (refusal?.status === 404 || refusal?.status === 409) {
      // Another prepare replaced this session, or a cache clear removed it.
      // The tab must start a new session rather than keep writing to this one.
      return NextResponse.json({ error: 'Playback session is no longer active', code: 'TTS_PLAYBACK_SESSION_GONE' },
        { status: refusal.status });
    }
    return errorResponse(error, {
      logger,
      event: 'tts.playback.cursor_failed',
      msg: 'Failed to update TTS playback cursor',
      apiErrorMessage: 'Failed to update TTS playback cursor',
      normalize: { code: 'TTS_PLAYBACK_CURSOR_FAILED', errorClass: 'unknown' },
    });
  }
}
