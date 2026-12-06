import { NextRequest, NextResponse } from 'next/server';
import { computeWorkerRefusal, isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import { resolveSegmentDocumentScope } from '@/lib/server/tts/segments-auth';
import { parseTtsPlaybackRequestBody, validateTtsPlaybackSessionStartOrdinal } from '@/lib/server/tts/playback-request';
import { prepareCanonicalPlaybackSession } from '@/lib/server/tts/canonical-playback-session';
import { createRequestLogger } from '@/lib/server/logger';
import { errorResponse } from '@/lib/server/errors/next-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const { logger } = createRequestLogger({
    route: '/api/tts/stream/sessions',
    request,
  });
  try {
    if (!isComputeWorkerAvailable()) {
      return NextResponse.json(
        { error: 'Compute worker is required for progressive TTS playback.' },
        { status: 503 },
      );
    }

    const parsed = parseTtsPlaybackRequestBody(await request.json().catch(() => null));
    if (!parsed) {
      return NextResponse.json({ error: 'Invalid request payload' }, { status: 400 });
    }

    const scope = await resolveSegmentDocumentScope(request, parsed.documentId);
    if (scope instanceof Response) return scope;
    const startOrdinalError = validateTtsPlaybackSessionStartOrdinal(parsed);
    if (startOrdinalError) return NextResponse.json({ error: startOrdinalError }, { status: 400 });
    const selectedOrdinal = parsed.startIntent?.selectedOrdinal;
    if (typeof selectedOrdinal !== 'number') {
      return NextResponse.json({ error: 'TTS playback session requires a worker-plan ordinal' }, { status: 400 });
    }
    if (!parsed.planObjectKey) {
      return NextResponse.json({ error: 'TTS playback session requires a canonical planObjectKey' }, { status: 400 });
    }
    const planObjectKey = parsed.planObjectKey;

    const result = await prepareCanonicalPlaybackSession({ ...parsed, planObjectKey }, scope, selectedOrdinal, request.signal);
    if (!result.session) {
      const retryAfterMs = result.retryAfterMs;
      return NextResponse.json({
        error: 'Compute work is temporarily limited. Please try again shortly.',
        code: 'COMPUTE_ADMISSION_RATE_LIMITED',
        retryAfterMs,
      }, { status: 429, headers: { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) } });
    }
    const { session } = result;
    const encoded = encodeURIComponent(session.sessionId);
    return NextResponse.json({
      ...session,
      timelineUrl: `/api/tts/stream/${encoded}/timeline`,
      eventTicketUrl: `/api/tts/stream/${encoded}/event-ticket`,
      seekLayoutUrl: parsed.planId
        ? `/api/tts/playback/plans/${encodeURIComponent(parsed.planId)}/seek-layout?sessionId=${encoded}`
        : '',
    }, { status: 202 });
  } catch (error) {
    if (computeWorkerRefusal(error)?.code === 'PLAN_LAYOUT_CHANGED') {
      // This tab holds a plan from before a PDF layout redo. It re-plans and retries.
      return NextResponse.json({
        error: 'This reading plan belongs to an earlier PDF layout.',
        code: 'PLAN_LAYOUT_CHANGED',
      }, { status: 409 });
    }
    return errorResponse(error, {
      logger,
      event: 'tts.playback.session_create_failed',
      msg: 'Failed to create TTS playback session',
      apiErrorMessage: 'Failed to create TTS playback session',
      normalize: { code: 'TTS_PLAYBACK_SESSION_CREATE_FAILED', errorClass: 'unknown' },
    });
  }
}
