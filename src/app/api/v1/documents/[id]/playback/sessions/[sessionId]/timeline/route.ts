import type { NextRequest } from 'next/server';
import { createRequestLogger } from '@/lib/server/logger';
import { readCanonicalPlaybackTimeline } from '@/lib/server/tts/canonical-playback-timeline';
import { publicPlaybackSession, type PublicPlaybackSessionRoute } from '@/lib/server/tts/public-playback-session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request: NextRequest, context: PublicPlaybackSessionRoute) {
  const { logger } = createRequestLogger({ route: '/api/v1/documents/[id]/playback/sessions/[sessionId]/timeline', request });
  return publicPlaybackSession(request, context, session => readCanonicalPlaybackTimeline(session, request.nextUrl.searchParams, logger));
}
