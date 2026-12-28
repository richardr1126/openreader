import { loadSavedPlayback } from '@/lib/server/audiobooks/request';
import type { AudiobookCaller } from '@/lib/server/audiobooks/audiobooks';
import { ApiRequestError } from '@/lib/server/api/responses';
import type { TtsPlaybackPlanResult } from '@/lib/server/compute-worker/protocol';
import { getResolvedRuntimeConfig } from '@/lib/server/runtime-config';
import { createAdmittedPlaybackPlanOperation, resolveDefaultPlaybackRequest } from '@/lib/server/reader/playback';
import { buildTtsPlaybackPlanningInput } from '@/lib/server/tts/playback-request';
import { readTtsPlaybackPlanArtifact } from '@/lib/server/tts/playback-plans';

/** Shared admitted plan preparation for document search and contents. */
export async function readDocumentPlan(caller: AudiobookCaller, documentId: string) {
  const { scope } = caller;
  const saved = await loadSavedPlayback(caller, documentId);
  if (saved instanceof Response) throw saved;
  const parsed = await resolveDefaultPlaybackRequest(documentId, scope, saved.settings, saved.preferences, saved.language);
  if ('error' in parsed) throw new ApiRequestError(503, 'PROVIDER_UNAVAILABLE', parsed.error, 5_000);
  const planningInput = await buildTtsPlaybackPlanningInput(parsed, scope);
  const runtimeConfig = await getResolvedRuntimeConfig();
  // A failed plan stays failed here: reading search or contents must not restart it. Opening the reader retries.
  const operation = await createAdmittedPlaybackPlanOperation({ parsed, scope, planningInput, policy: runtimeConfig.computeLimitPolicies, retryFailed: false });
  if (operation.status === 'queued' || operation.status === 'running') {
    throw new ApiRequestError(409, 'DOCUMENT_PREPARING', 'This document is still being prepared for reading. Try again shortly.', 3_000);
  }
  const planObjectKey = (operation.result as TtsPlaybackPlanResult | undefined)?.planObjectKey;
  if (operation.status === 'failed' || !planObjectKey) {
    throw new ApiRequestError(422, 'DOCUMENT_UNAVAILABLE', 'This document could not be prepared for reading.');
  }

  const { artifact } = await readTtsPlaybackPlanArtifact(planObjectKey, operation.opId);
  return artifact;
}
