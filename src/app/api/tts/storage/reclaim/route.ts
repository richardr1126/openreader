import { NextRequest, NextResponse } from 'next/server';
import { requireAuthContext } from '@/lib/server/auth/auth';
import { deleteDocumentAudiobookRequests } from '@/lib/server/audiobooks/audiobooks';
import { getComputeWorkerClient, isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import { createRequestLogger } from '@/lib/server/logger';
import { errorResponse } from '@/lib/server/errors/next-response';
import { filterOwnedDocumentIds, listOwnedDocumentIds } from '@/lib/server/tts/storage-scope';
import { LIBRARY_RECLAIM_DOCUMENT_BATCH } from '@/lib/server/tts/storage-usage';
import { listAudioDocumentIds } from '@/lib/server/storage/usage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type ReclaimTarget = 'orphaned' | 'all';

function parseTarget(value: unknown): ReclaimTarget | null {
  if (!value || typeof value !== 'object') return null;
  const target = (value as Record<string, unknown>).target;
  return target === 'orphaned' || target === 'all' ? target : null;
}

/**
 * Delete library audio in bounded batches. `orphaned` removes audio left by
 * documents the user no longer has; `all` removes every document's audio and
 * the audiobook requests whose files it deleted. Each document goes through the
 * worker's playback reset boundary, which leaves reading plans and document
 * data alone. Orphaned documents have no requests left: they cascade with the
 * document. The response reports how many
 * documents remain so the client can repeat until done.
 */
export async function POST(request: NextRequest) {
  const { logger } = createRequestLogger({ route: '/api/tts/storage/reclaim', request });
  try {
    const target = parseTarget(await request.json().catch(() => null));
    if (!target) return NextResponse.json({ error: 'Invalid request payload' }, { status: 400 });
    const ctxOrRes = await requireAuthContext(request);
    if (ctxOrRes instanceof Response) return ctxOrRes;
    const userId = ctxOrRes.userId!;
    if (!isComputeWorkerAvailable()) {
      return NextResponse.json({ error: 'Compute worker is required to delete audio.' }, { status: 503 });
    }
    const client = getComputeWorkerClient();
    const signal = AbortSignal.timeout(50_000);
    const measured = await listAudioDocumentIds(userId);
    const owned = target === 'orphaned' ? await listOwnedDocumentIds(userId) : new Set<string>();
    const candidates = target === 'orphaned' ? measured.filter((id) => !owned.has(id)) : measured;
    let batch = candidates.slice(0, LIBRARY_RECLAIM_DOCUMENT_BATCH);
    if (target === 'orphaned') {
      const restored = await filterOwnedDocumentIds(userId, batch);
      batch = batch.filter((documentId) => !restored.has(documentId));
    }

    let deletedObjects = 0;
    let deletedAudiobooks = 0;
    for (const documentId of batch) {
      // Requests go first: the document stays measured, and so selected by the
      // next request, until its audio is gone, so a failure on either step is
      // retried rather than leaving requests for deleted audio behind.
      if (target === 'all') deletedAudiobooks += await deleteDocumentAudiobookRequests(userId, documentId);
      const result = await client.reclaimTtsPlaybackCache({
        storageUserId: userId,
        documentId,
        keep: null,
      }, { signal });
      deletedObjects += result.deletedAudioObjects + result.deletedSidecarObjects + result.deletedExportObjects;
    }

    return NextResponse.json({
      reclaimedDocuments: batch.length,
      remainingDocuments: Math.max(0, candidates.length - LIBRARY_RECLAIM_DOCUMENT_BATCH),
      deletedObjects,
      deletedAudiobooks,
    });
  } catch (error) {
    return errorResponse(error, {
      logger,
      event: 'tts.storage.library_reclaim_failed',
      msg: 'Failed to reclaim library audio',
      apiErrorMessage: 'Failed to delete audio',
      normalize: { code: 'TTS_STORAGE_RECLAIM_FAILED', errorClass: 'storage' },
    });
  }
}
