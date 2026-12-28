import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { deleteDocumentAudiobookRequests, withDocumentAudiobookLock } from '@/lib/server/audiobooks/audiobooks';
import { ApiRequestError } from '@/lib/server/api/responses';
import { ComputeAdmissionLimitedError, createAdmittedComputeOperation } from '@/lib/server/compute-limits/run-admitted';
import { createOrReuseCurrentPdfParseOperation } from '@/lib/server/pdf-parse/operation';
import { abandonPinnedPdfLayoutReplacement, beginPinnedPdfLayoutReplacement, pinCurrentPdfLayout, recordPinnedPdfLayoutReplacement, resolvePinnedPdfLayout } from '@/lib/server/pdf-parse/layout-pin';
import { pdfParseSnapshotFromWorkerState } from '@/lib/server/pdf-parse/snapshot';
import { getResolvedRuntimeConfig } from '@/lib/server/runtime-config';
import { resolveSegmentDocumentScope } from '@/lib/server/tts/segments-auth';
import { ComputeWorkerClient, computeWorkerRefusal, isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import type { ReaderCacheRepair } from '@/types/reader-bootstrap';
import { createRequestLogger } from '@/lib/server/logger';
import { errorResponse } from '@/lib/server/errors/next-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** `update` moves the reader to the current parser's layout; `redo` parses it again for everyone. */
type LayoutAction = 'update' | 'redo' | null;

function parseBody(value: unknown): { documentId: string; layout: LayoutAction; repair?: ReaderCacheRepair } | null {
  if (!value || typeof value !== 'object') return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.documentId !== 'string' || !rec.documentId.trim()) return null;
  if (rec.layout !== undefined && rec.layout !== 'update' && rec.layout !== 'redo') return null;
  const repair = rec.repair as Partial<ReaderCacheRepair> | undefined;
  if (rec.repair !== undefined && (!repair || rec.layout !== undefined
    || typeof repair.operationId !== 'string' || !repair.operationId.trim() || repair.operationId.length > 128
    || typeof repair.updatedAt !== 'number' || !Number.isSafeInteger(repair.updatedAt) || repair.updatedAt < 0)) return null;
  return { documentId: rec.documentId.trim().toLowerCase(), layout: rec.layout ?? null,
    ...(repair ? { repair: { operationId: repair.operationId!, updatedAt: repair.updatedAt! } } : {}) };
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
    if (parsed.layout && scope.readerType !== 'pdf') {
      return NextResponse.json({ error: 'Only a PDF has a page layout to redo' }, { status: 400 });
    }

    if (!isComputeWorkerAvailable()) {
      return NextResponse.json({ error: 'Compute worker is required to clear playback cache.' }, { status: 503 });
    }
    return await withDocumentAudiobookLock(scope.storageUserId, parsed.documentId, async () => {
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
        ...(parsed.repair ? { repair: parsed.repair } : {}),
      }, { signal });
      const previousVersions = await client.reclaimTtsPlaybackCache({
        storageUserId: scope.storageUserId,
        documentId: parsed.documentId,
        keep: { documentVersion: scope.documentVersion },
      }, { signal });
      // Hold the same lock as audiobook requests until their old rows are
      // deleted, so a replacement request cannot be removed after admission.
      const deletedAudiobooks = await deleteDocumentAudiobookRequests(scope.storageUserId, parsed.documentId);
      // The layout is shared by everyone who added this PDF. A redo gives it a
      // new revision, which names a new plan and audio cache for every reader,
      // so nobody's audio from the earlier layout is played against it. Either
      // action moves this reader to the current parser version, the only one a
      // parse writes.
      const layout = parsed.layout ? await changePdfLayout(parsed.documentId, parsed.layout, scope) : null;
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
    });
  } catch (error) {
    if (computeWorkerRefusal(error)?.code === 'PLAN_REPAIR_STALE') {
      return NextResponse.json({ error: 'The reading plan has changed. Reload the document before clearing its cache.', code: 'PLAN_REPAIR_STALE' }, { status: 409 });
    }
    if (error instanceof ApiRequestError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof ComputeAdmissionLimitedError) {
      return NextResponse.json({
        error: 'The cache was cleared, but the layout parse is rate limited. Try again shortly.',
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

/**
 * The redo parse the reader waits for. An update only moves the pin: the
 * reader restarts and its bootstrap reads the current layout, or admits its
 * parse, as for any first open.
 */
async function changePdfLayout(
  documentId: string,
  action: 'update' | 'redo',
  scope: { userId: string; storageUserId: string; isAnonymousUser: boolean },
) {
  const layoutScope = { documentId, storageUserId: scope.storageUserId };
  if (action === 'update') {
    await pinCurrentPdfLayout(layoutScope);
    return null;
  }
  const runtimeConfig = await getResolvedRuntimeConfig();
  // A fresh token keeps the worker from reusing the parse that wrote the
  // current layout. Claim it before admission so concurrent redos cannot
  // publish from old requests to this reader's pin.
  const replaceToken = randomUUID();
  const parserVersion = await beginPinnedPdfLayoutReplacement(layoutScope, replaceToken);
  try {
    const operation = await createAdmittedComputeOperation({
      policy: runtimeConfig.computeLimitPolicies,
      action: 'pdf_layout',
      requestKey: `${documentId}:replace:${replaceToken}`,
      subject: {
        userId: scope.userId,
        isAnonymous: scope.isAnonymousUser,
      },
      create: () => createOrReuseCurrentPdfParseOperation({ documentId, namespace: null, forceToken: replaceToken }),
    });
    const recorded = await recordPinnedPdfLayoutReplacement(layoutScope, parserVersion, operation.opId, { requestId: replaceToken });
    const current = recorded ? operation : (await resolvePinnedPdfLayout(layoutScope)).operation;
    return current ? pdfParseSnapshotFromWorkerState(current) : null;
  } catch (error) {
    await abandonPinnedPdfLayoutReplacement(layoutScope, replaceToken);
    throw error;
  }
}
