import { NextResponse, type NextRequest } from 'next/server';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { readApiJson } from '@/lib/server/api/body';
import { buildWorkerPlaybackAudioUrl } from '@/lib/server/tts/canonical-playback-session';
import { updateCanonicalPlaybackCursor } from '@/lib/server/tts/canonical-playback-cursor';
import { publicPlaybackSession, type PublicPlaybackSessionRoute } from '@/lib/server/tts/public-playback-session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function POST(request: NextRequest, context: PublicPlaybackSessionRoute) {
  return publicPlaybackSession(request, context, async session => {
    const body = await readApiJson(request, 4 * 1024);
    if (typeof body.ordinal !== 'number' || !Number.isSafeInteger(body.ordinal) || body.ordinal < 0) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'A nonnegative integer cursor ordinal is required.');
    }
    if (body.renewAudio !== undefined && typeof body.renewAudio !== 'boolean') {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'renewAudio must be a boolean.');
    }
    const updated = await updateCanonicalPlaybackCursor(session, body);
    if (!updated.ok || body.renewAudio !== true) return updated;
    const result = await updated.json() as { expiresAt: number };
    const { sessionId, userId, storageUserId, documentId } = session;
    return NextResponse.json({ ...result, audioUrl: buildWorkerPlaybackAudioUrl({
      sessionId, userId, storageUserId, documentId, expiresAt: result.expiresAt,
    }) }, { headers: { 'Referrer-Policy': 'no-referrer' } });
  });
}
