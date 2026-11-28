import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { deleteDocumentAudiobookRequests } from '@/lib/server/audiobooks/audiobooks';
import { ComputeAdmissionLimitedError, createAdmittedComputeOperation } from '@/lib/server/compute-limits/run-admitted';
import { createOrReuseCurrentPdfParseOperation } from '@/lib/server/pdf-parse/operation';
import { pdfParseSnapshotFromWorkerState } from '@/lib/server/pdf-parse/snapshot';
import { getResolvedRuntimeConfig } from '@/lib/server/runtime-config';
import { resolveSegmentDocumentScope } from '@/lib/server/tts/segments-auth';
import { ComputeWorkerClient, isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import { createRequestLogger } from '@/lib/server/logger';
import { errorResponse } from '@/lib/server/errors/next-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function parseBody(value: unknown): { documentId: string; redoLayout: boolean } | null {
  if (!value || typeof value !== 'object') return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.documentId !== 'string' || !rec.documentId.trim()) return null;
  if (rec.redoLayout !== undefined && typeof rec.redoLayout !== 'boolean') return null;
  return { documentId: rec.documentId.trim().toLowerCase(), redoLayout: rec.redoLayout === true };
}

export async function POST(request: NextRequest) {
  const { logger } = createRequestLogger({
    route: '/api/tts/segments/clear',
    request,
  });
  try {
    const parsed = parseBody(await request.json().catch(() => null));
    if (!parsed) {
      return NextResponse.json({ error: 'Invalid request payload' }, { status: 400 });
    }

    const scope = await resolveSegmentDocumentScope(request, parsed.documentId);
    if (scope instanceof Response) return scope;
    if (parsed.redoLayout && scope.readerType !== 'pdf') {
      return NextResponse.json({ error: 'Only a PDF has a page layout to redo' }, { status: 400 });
    }

    if (!isComputeWorkerAvailable()) {
      return NextResponse.json({ error: 'Compute worker is required to clear playback cache.' }, { status: 503 });
    }
    const client = new ComputeWorkerClient();
    const signal = AbortSignal.timeout(45_000);
    // The current version gets the full playback reset (sessions, plan, audio,
    // exports); audio left from older document versions is then reclaimed
    // without touching the freshly reset version.
    const cleared = await client.clearTtsPlaybackScope({
      storageUserId: scope.storageUserId,
      documentId: parsed.documentId,
      documentVersion: scope.documentVersion,
      readerType: scope.readerType,
      namespace: null,
    }, { signal });
    const previousVersions = await client.reclaimTtsPlaybackCache({
      storageUserId: scope.storageUserId,
      documentId: parsed.documentId,
      keep: { documentVersion: scope.documentVersion },
    }, { signal });
    // Their files are gone, and a request keeps the plan it was built from.
    const deletedAudiobooks = await deleteDocumentAudiobookRequests(scope.storageUserId, parsed.documentId);
    // The layout is shared by everyone who added this PDF. A redo gives it a
    // new revision, which names a new plan and audio cache for every reader,
    // so nobody's audio from the earlier layout is played against it.
    const layout = parsed.redoLayout ? await redoPdfLayout(parsed.documentId, scope) : null;
    const deletedAudioObjects = cleared.deletedAudioObjects + previousVersions.deletedAudioObjects;
    const deletedSidecarObjects = cleared.deletedSidecarObjects + previousVersions.deletedSidecarObjects;
    const deletedExportObjects = cleared.deletedExportObjects + previousVersions.deletedExportObjects;

    return NextResponse.json({
      documentId: parsed.documentId,
      deletedAudioObjects,
      deletedSidecarObjects,
      deletedPlanObjects: cleared.deletedPlanObjects,
      deletedExportObjects,
      deletedPlaybackObjects: deletedAudioObjects + deletedSidecarObjects + cleared.deletedPlanObjects + deletedExportObjects,
      invalidatedPlaybackSessions: cleared.invalidatedPlaybackSessions + previousVersions.invalidatedPlaybackSessions,
      invalidatedJobOperations: cleared.invalidatedJobOperations + previousVersions.invalidatedJobOperations,
      deletedAudiobooks,
      layout,
    });
  } catch (error) {
    if (error instanceof ComputeAdmissionLimitedError) {
      return NextResponse.json({
        error: 'The cache was cleared, but the layout redo is rate limited. Try again shortly.',
        code: error.code,
        retryAfterMs: error.retryAfterMs,
      }, {
        status: 429,
        headers: { 'Retry-After': String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))) },
      });
    }
    if (error instanceof Error && error.name === 'TimeoutError') {
      logger.warn({ event: 'tts.segments.clear_confirmation_timeout' }, 'Cache cleanup confirmation timed out');
      return NextResponse.json({
        error: 'Cleanup confirmation timed out. The cache may already be reset; cleanup may still be running. Reload the reader before trying playback again.',
      }, { status: 504 });
    }
    return errorResponse(error, {
      logger,
      event: 'tts.segments.clear_failed',
      msg: 'Failed to clear TTS segment cache',
      apiErrorMessage: 'Failed to clear TTS segment cache',
      normalize: { code: 'TTS_SEGMENTS_CLEAR_FAILED', errorClass: 'storage' },
    });
  }
}

async function redoPdfLayout(
  documentId: string,
  scope: { userId: string; isAnonymousUser: boolean },
) {
  const runtimeConfig = await getResolvedRuntimeConfig();
  // A fresh token keeps the worker from reusing the parse that wrote the
  // current layout.
  const replaceToken = randomUUID();
  const operation = await createAdmittedComputeOperation({
    policy: runtimeConfig.computeLimitPolicies,
    action: 'pdf_layout',
    requestKey: `${documentId}:replace:${replaceToken}`,
    subject: { userId: scope.userId, isAnonymous: scope.isAnonymousUser },
    create: () => createOrReuseCurrentPdfParseOperation({ documentId, namespace: null, forceToken: replaceToken }),
  });
  return pdfParseSnapshotFromWorkerState(operation);
}
