import type { NextRequest } from 'next/server';
import { readApiJson } from '@/lib/server/api/body';
import { updateCanonicalPlaybackCursor } from '@/lib/server/tts/canonical-playback-cursor';
import { publicPlaybackSession, type PublicPlaybackSessionRoute } from '@/lib/server/tts/public-playback-session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function POST(request: NextRequest, context: PublicPlaybackSessionRoute) {
  return publicPlaybackSession(request, context, async session => {
    return updateCanonicalPlaybackCursor(session, await readApiJson(request, 4 * 1024));
  });
}
