import { NextRequest, NextResponse } from 'next/server';
import { readApiJson } from '@/lib/server/api/body';
import { apiRequest } from '@/lib/server/api/request';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { computeWorkerRefusal } from '@/lib/server/compute-worker/client';
import { isValidDocumentId } from '@/lib/server/documents/blobstore';
import { resolveOwnedReaderPreparation } from '@/lib/server/reader/bootstrap';
import { prepareCanonicalPlaybackSession } from '@/lib/server/tts/canonical-playback-session';
import { parseTtsPlaybackRequestBody, validateTtsPlaybackSessionStartOrdinal } from '@/lib/server/tts/playback-request';
import { resolveUserDocumentScope } from '@/lib/server/tts/segments-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return apiRequest(request, 'audio:generate', async principal => {
    if (!principal.scopes.includes('documents:read')) {
      return apiErrorResponse(403, 'INSUFFICIENT_SCOPE', 'This request also needs the documents:read scope.');
    }
    const documentId = (await context.params).id.trim().toLowerCase();
    if (!isValidDocumentId(documentId)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid document ID.');
    const scope = await resolveUserDocumentScope(principal, documentId);
    if (!scope) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    const { planId, planSignature, ordinal } = await readApiJson(request, 4 * 1024);
    if (typeof planId !== 'string' || typeof planSignature !== 'string' || typeof ordinal !== 'number'
        || !Number.isSafeInteger(ordinal) || ordinal < 0) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'A plan ID, signature, and start ordinal are required.');
    }
    const preparation = await resolveOwnedReaderPreparation(request, documentId, scope, { throwAdmissionLimit: true });
    if (preparation instanceof Response) return preparation;
    if ('result' in preparation) {
      if (preparation.result.status === 'error') {
        return apiErrorResponse(preparation.result.retryable ? 503 : 409, 'READER_BOOTSTRAP_FAILED', preparation.result.message);
      }
      return apiErrorResponse(409, 'PLAYBACK_PLAN_CHANGED', 'Prepare the current reading plan before starting playback.');
    }
    const { plan, request: playbackRequest } = preparation.readyPlan;
    if (plan.planId !== planId || plan.planSignature !== planSignature || !plan.planObjectKey) {
      return apiErrorResponse(409, 'PLAYBACK_PLAN_CHANGED', 'Prepare the current reading plan before starting playback.');
    }
    if (!plan.segments.some(segment => segment.ordinal === ordinal)) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'The start ordinal is not in the reading plan.');
    }
    const parsed = parseTtsPlaybackRequestBody({
      ...playbackRequest, documentId, planId, planSignature, planObjectKey: plan.planObjectKey,
      startIntent: { selectedOrdinal: ordinal },
    });
    if (!parsed) throw new Error('Canonical playback preparation has invalid settings');
    const validation = validateTtsPlaybackSessionStartOrdinal(parsed);
    if (validation) return apiErrorResponse(400, 'REQUEST_INVALID', validation);
    let started;
    try {
      started = await prepareCanonicalPlaybackSession({ ...parsed, planObjectKey: plan.planObjectKey }, scope, ordinal, request.signal);
    } catch (error) {
      if (computeWorkerRefusal(error)?.code === 'PLAN_LAYOUT_CHANGED') {
        return apiErrorResponse(409, 'PLAYBACK_PLAN_CHANGED', 'Prepare the current reading plan before starting playback.');
      }
      throw error;
    }
    if (!started.session) return apiErrorResponse(429, 'COMPUTE_ADMISSION_RATE_LIMITED', 'Playback is temporarily limited.',
      { retryAfterMs: started.retryAfterMs });
    const { sessionId, sessionInstanceId, expiresAt, audioUrl } = started.session;
    if (!sessionInstanceId) throw new Error('The worker did not prepare an active playback instance');
    const base = `/api/v1/documents/${documentId}/playback/sessions/${encodeURIComponent(sessionId)}`;
    const format = parsed.settings.audioStorageFormat;
    return NextResponse.json({
      sessionId, sessionInstanceId, expiresAt, audioUrl,
      ...(format === 'wav' || format === 'opus' ? { nativeAudioFormat: format } : {}),
      timelineUrl: base + '/timeline',
      eventTicketUrl: base + '/event-ticket',
      cursorUrl: base + '/cursor',
    }, { status: 202, headers: { 'Referrer-Policy': 'no-referrer' } });
  });
}
