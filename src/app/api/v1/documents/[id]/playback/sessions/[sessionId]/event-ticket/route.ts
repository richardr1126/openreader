import type { NextRequest } from 'next/server';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { operationEventTicketResponse } from '@/lib/server/compute-worker/operation-event-ticket';
import { publicPlaybackSession, type PublicPlaybackSessionRoute } from '@/lib/server/tts/public-playback-session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request: NextRequest, context: PublicPlaybackSessionRoute) {
  return publicPlaybackSession(request, context, session => {
    const expected = request.nextUrl.searchParams.get('operationId');
    if (!session.workerOpId || (expected && session.workerOpId !== expected)) {
      return apiErrorResponse(409, 'PLAYBACK_OPERATION_CHANGED', 'The current playback operation is not available.');
    }
    return operationEventTicketResponse(session.workerOpId);
  });
}
