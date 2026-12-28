import {
  ttsPlaybackResetScopeFromOperationKey,
  ttsPlaybackSubjectFromOperationKey,
} from '../../operations/keys';
import type { StreamedOperationState } from '../../operations/recovery';
import type { OrchestratorLike, OperationStateStoreLike } from '../route-context';
import type { PlaybackScope, PlaybackSessionRow } from './session-read-model';
import type { ArtifactStorage } from '../../infrastructure/storage';
import type { TtsPlaybackPlanJobResult } from '../../operations/contracts';

export function operationMatchesPlaybackResetScope(
  state: StreamedOperationState,
  scope: PlaybackScope,
): boolean {
  const keyScope = ttsPlaybackResetScopeFromOperationKey(state.opKey);
  if (!keyScope) return false;
  if (keyScope.storageUserId !== null && keyScope.storageUserId !== scope.storageUserId) return false;
  return keyScope.documentId === scope.documentId
    && (scope.documentVersion === undefined
      || keyScope.documentVersion === Math.max(0, Math.floor(scope.documentVersion)))
    && (scope.settingsHash === undefined || keyScope.settingsHash === scope.settingsHash);
}

/** Claim only the missing plan observed by the reader. A duplicate request or
 * a request from an earlier cache incarnation must not clear replacement work. */
export async function claimMissingPlanRepair(input: {
  scope: PlaybackScope;
  repair: { operationId: string; updatedAt: number };
  operationStateStore: OperationStateStoreLike;
  orchestrator: OrchestratorLike;
  storage: Pick<ArtifactStorage, 'objectExists'>;
}): Promise<boolean> {
  const { scope, repair, operationStateStore, orchestrator, storage } = input;
  if (!operationStateStore.getOpStateRecord || !operationStateStore.getOpIndex || !orchestrator.markFailedIfUnchanged) return false;
  const record = await operationStateStore.getOpStateRecord(repair.operationId);
  if (!record) return false;
  const { state, revision } = record;
  if (state.kind !== 'tts_playback_plan' || state.updatedAt !== repair.updatedAt
    || ttsPlaybackResetScopeFromOperationKey(state.opKey)?.storageUserId !== scope.storageUserId
    || !operationMatchesPlaybackResetScope(state, scope)) return false;
  if ((await operationStateStore.getOpIndex(state.opKey))?.opId !== state.opId) return false;
  const result = state.result as TtsPlaybackPlanJobResult | undefined;
  const missing = state.status === 'failed' && state.error?.code === 'PLAN_CACHE_MISSING';
  if (!missing && !(state.status === 'succeeded' && result?.planObjectKey
    && !await storage.objectExists(result.planObjectKey))) return false;
  // Update the exact revision before attempting cleanup. If the connection
  // times out, the stale confirmation cannot be submitted again. A new
  // bootstrap may offer repair again if cleanup never reached invalidation.
  const claimed = await orchestrator.markFailedIfUnchanged({
    current: state, expectedRevision: revision,
    error: { code: 'PLAN_CACHE_MISSING', message: 'The reading plan is missing. Clear the document cache to rebuild it safely.' },
  });
  return Boolean(claimed) && (await operationStateStore.getOpIndex(state.opKey))?.opId === state.opId;
}

export async function invalidatePlaybackOperationsForScope(input: {
  scope: PlaybackScope;
  now: number;
  operationStateStore: OperationStateStoreLike;
  orchestrator: OrchestratorLike;
  readSession: (sessionId: string) => Promise<PlaybackSessionRow | null>;
}): Promise<number> {
  const { scope, now, operationStateStore, orchestrator, readSession } = input;
  if (
    typeof operationStateStore.listOpStates !== 'function'
    || typeof operationStateStore.getOpStateRecord !== 'function'
    || typeof orchestrator.markFailedIfUnchanged !== 'function'
  ) {
    return 0;
  }

  const sessions = new Map<string, Promise<PlaybackSessionRow | null>>();
  const belongsToScope = async (state: StreamedOperationState): Promise<boolean> => {
    if (!operationMatchesPlaybackResetScope(state, scope)) return false;
    if (state.kind !== 'tts_playback') return true;
    const subject = ttsPlaybackSubjectFromOperationKey(state.opKey);
    if (!subject) return false;
    let pending = sessions.get(subject.sessionId);
    if (!pending) {
      pending = readSession(subject.sessionId);
      sessions.set(subject.sessionId, pending);
    }
    const session = await pending;
    return session?.storageUserId === scope.storageUserId;
  };

  const states = await operationStateStore.listOpStates();
  let invalidated = 0;
  // The reader deliberately holds a failed missing-plan operation until an
  // explicit cache clear. Replace its error as well so the next boot may retry.
  const canInvalidate = (state: StreamedOperationState) => state.status !== 'failed'
    || state.error?.code === 'PLAN_CACHE_MISSING';
  const candidates = states.filter((state) => canInvalidate(state)
    && operationMatchesPlaybackResetScope(state, scope));
  for (let index = 0; index < candidates.length; index += 16) {
    await Promise.all(candidates.slice(index, index + 16).map(async (state) => {
      if (!await belongsToScope(state)) return;
      const record = await operationStateStore.getOpStateRecord!(state.opId);
      if (!record || !canInvalidate(record.state) || !await belongsToScope(record.state)) return;
      const updated = await orchestrator.markFailedIfUnchanged!({
        current: record.state,
        expectedRevision: record.revision,
        error: {
          message: 'TTS playback cache was cleared',
          code: 'TTS_PLAYBACK_CACHE_CLEARED',
        },
        updatedAt: now,
      });
      if (updated) invalidated += 1;
    }));
  }
  return invalidated;
}
