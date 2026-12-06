import { NextRequest, NextResponse } from 'next/server';
import { createReaderStateToken } from '@openreader/tts/playback-token';
import { apiRequest } from '@/lib/server/api/request';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { getComputeWorkerPublicBaseUrl } from '@/lib/server/compute-worker/client';
import { readerUserKey } from '@/lib/server/reader/presence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request: NextRequest) {
  return apiRequest(request, 'reader:read', async principal => {
    const secret = process.env.TTS_PLAYBACK_TOKEN_SECRET?.trim();
    if (!secret) return apiErrorResponse(503, 'READER_STATE_UNAVAILABLE', 'Live reader updates are unavailable.');
    const url = new URL('/v1/reader-state/stream', getComputeWorkerPublicBaseUrl());
    url.searchParams.set('token', createReaderStateToken({
      userKey: readerUserKey(principal.userId), role: 'observe', exp: Date.now() + 60_000,
    }, secret));
    return NextResponse.json({ url: url.toString() }, { headers: { 'Referrer-Policy': 'no-referrer' } });
  });
}
