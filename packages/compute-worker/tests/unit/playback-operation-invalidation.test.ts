import { describe, expect, test, vi } from 'vitest';
import type { StreamedOperationState } from '../../src/operations/recovery';
import {
  buildTtsPlaybackOperationKey,
  buildTtsPlaybackPlanOperationKey,
} from '../../src/operations/keys';
import { claimMissingPlanRepair, invalidatePlaybackOperationsForScope } from '../../src/api/playback/operation-invalidation';
import type { OrchestratorLike, OperationStateStoreLike } from '../../src/api/route-context';

function state(input: { opId: string; kind: StreamedOperationState['kind']; opKey: string }): StreamedOperationState {
  return {
    ...input,
    jobId: `job-${input.opId}`,
    status: 'running',
    queuedAt: 1,
    updatedAt: 1,
  } as StreamedOperationState;
}

describe('playback operation invalidation', () => {
  test('a missing plan repair is conditional on the exact current owned operation revision', async () => {
    const scope = { storageUserId: 'storage-1', documentId: 'doc-1', documentVersion: 2 };
    const original = { ...state({ opId: 'plan', kind: 'tts_playback_plan',
      opKey: buildTtsPlaybackPlanOperationKey({ ...scope, readerType: 'pdf', settingsHash: 'settings', planSignature: 'signature' }) }),
      status: 'failed' as const, error: { code: 'PLAN_CACHE_MISSING', message: 'lost' } };
    let current: StreamedOperationState = original;
    let index = 'plan';
    let revision = 1;
    const operationStateStore = {
      getOpState: async () => current,
      getOpStateRecord: async () => ({ state: current, revision }),
      getOpIndex: async () => ({ opId: index }),
    };
    const markFailedIfUnchanged = vi.fn(async (input: Parameters<NonNullable<OrchestratorLike['markFailedIfUnchanged']>>[0]) => {
      if (input.expectedRevision !== revision) return null;
      revision++;
      current = { ...current, updatedAt: current.updatedAt + 1 };
      return current;
    });
    const objectExists = vi.fn(async () => true);
    const args = { scope, repair: { operationId: 'plan', updatedAt: 1 }, operationStateStore,
      orchestrator: { markFailedIfUnchanged } as unknown as OrchestratorLike, storage: { objectExists } };
    expect(await claimMissingPlanRepair({ ...args, scope: { ...scope, storageUserId: 'other' } })).toBe(false);
    expect(await claimMissingPlanRepair({ ...args, scope: { ...scope, documentVersion: 3 } })).toBe(false);
    index = 'replacement';
    expect(await claimMissingPlanRepair(args)).toBe(false);
    index = 'plan';
    const succeeded: StreamedOperationState = { ...original, status: 'succeeded', error: undefined,
      result: { planObjectKey: 'plan.json', planSignature: 'signature', startOrdinal: 0, plannedCount: 1 } };
    current = succeeded;
    expect(await claimMissingPlanRepair(args)).toBe(false);
    objectExists.mockResolvedValue(false);
    expect(await claimMissingPlanRepair(args)).toBe(true);
    expect(await claimMissingPlanRepair(args)).toBe(false);
    expect(markFailedIfUnchanged).toHaveBeenCalledOnce();
    current = { ...original, updatedAt: 5 };
    expect(await claimMissingPlanRepair({ ...args, repair: { operationId: 'plan', updatedAt: 5 } })).toBe(true);
    expect(markFailedIfUnchanged).toHaveBeenCalledTimes(2);
  });
  test('uses operation-key subjects for live sessions and reset scopes for derived operations', async () => {
    const scope = {
      storageUserId: 'storage-1',
      documentId: 'document-1',
      documentVersion: 2,
      settingsHash: 'settings-1',
    };
    const live = state({
      opId: 'live',
      kind: 'tts_playback',
      opKey: buildTtsPlaybackOperationKey({
        sessionId: 'session-1',
        storageUserId: scope.storageUserId,
        documentId: scope.documentId,
        documentVersion: scope.documentVersion,
        readerType: 'pdf',
        settingsHash: scope.settingsHash,
        planObjectKey: 'plan.json',
      }),
    });
    const plan = state({
      opId: 'plan',
      kind: 'tts_playback_plan',
      opKey: buildTtsPlaybackPlanOperationKey({
        storageUserId: scope.storageUserId,
        documentId: scope.documentId,
        documentVersion: scope.documentVersion,
        readerType: 'pdf',
        settingsHash: scope.settingsHash,
        planSignature: 'signature-1',
      }),
    });
    const unrelated = state({
      opId: 'unrelated',
      kind: 'tts_playback_plan',
      opKey: buildTtsPlaybackPlanOperationKey({
        storageUserId: scope.storageUserId,
        documentId: 'other-document',
        documentVersion: scope.documentVersion,
        readerType: 'pdf',
        settingsHash: scope.settingsHash,
        planSignature: 'signature-2',
      }),
    });
    const unrelatedLive = state({
      opId: 'unrelated-live', kind: 'tts_playback',
      opKey: buildTtsPlaybackOperationKey({
        sessionId: 'other-session', storageUserId: scope.storageUserId,
        documentId: 'other-document', documentVersion: scope.documentVersion,
        readerType: 'pdf', settingsHash: scope.settingsHash, planObjectKey: 'other-plan.json',
      }),
    });
    const foreignPlan = state({
      opId: 'foreign-plan', kind: 'tts_playback_plan',
      opKey: buildTtsPlaybackPlanOperationKey({
        storageUserId: 'other-user', documentId: scope.documentId,
        documentVersion: scope.documentVersion, readerType: 'pdf',
        settingsHash: scope.settingsHash, planSignature: 'foreign-signature',
      }),
    });
    const lostPlan = { ...plan, opId: 'lost-plan', status: 'failed' as const, error: { code: 'PLAN_CACHE_MISSING', message: 'Clear document cache' } };
    const otherFailure = { ...plan, opId: 'other-failure', status: 'failed' as const, error: { code: 'UPSTREAM_ERROR', message: 'Other failure' } };
    const rows = [live, plan, lostPlan, otherFailure, unrelated, unrelatedLive, foreignPlan];
    type InvalidationInput = Parameters<NonNullable<OrchestratorLike['markFailedIfUnchanged']>>[0];
    const markFailedIfUnchanged = vi.fn(async (_input: InvalidationInput) => ({ status: 'failed' }));
    const operationStateStore = {
      async listOpStates() { return rows; },
      async getOpStateRecord(opId: string) {
        const row = rows.find((candidate) => candidate.opId === opId);
        return row ? { state: row, revision: 1 } : null;
      },
    } as OperationStateStoreLike;
    const orchestrator = { markFailedIfUnchanged } as unknown as OrchestratorLike;
    const readSession = vi.fn(async () => ({ storageUserId: scope.storageUserId }));

    await expect(invalidatePlaybackOperationsForScope({
      scope,
      now: 100,
      operationStateStore,
      orchestrator,
      readSession: readSession as never,
    })).resolves.toBe(3);
    expect(readSession).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(markFailedIfUnchanged).toHaveBeenCalledTimes(3);
    expect(markFailedIfUnchanged.mock.calls.map(([call]) => call.current.opId).sort()).toEqual(['live', 'lost-plan', 'plan']);
    expect(markFailedIfUnchanged.mock.calls.find(([call]) => call.current.opId === 'lost-plan')?.[0].error).toMatchObject({ code: 'TTS_PLAYBACK_CACHE_CLEARED' });
  });

  test('bounds concurrent invalidation reads and shares session ownership lookups', async () => {
    const scope = { storageUserId: 'user-1', documentId: 'doc-1' };
    const rows = Array.from({ length: 40 }, (_, i) => state({
      opId: `op-${i}`, kind: 'tts_playback',
      opKey: buildTtsPlaybackOperationKey({
        ...scope, sessionId: 'session-1', documentVersion: 1, readerType: 'html',
        settingsHash: 'settings', planObjectKey: 'plan', generationRunId: `run-${i}`,
      }),
    }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let active = 0;
    let maximum = 0;
    const getOpStateRecord = vi.fn(async (opId: string) => {
      active++;
      maximum = Math.max(active, maximum);
      await gate;
      active--;
      return { state: rows.find((row) => row.opId === opId)!, revision: 1 };
    });
    const readSession = vi.fn(async () => ({ storageUserId: 'user-1' }));
    const run = invalidatePlaybackOperationsForScope({
      scope, now: 100,
      operationStateStore: { listOpStates: async () => rows, getOpStateRecord } as unknown as OperationStateStoreLike,
      orchestrator: { markFailedIfUnchanged: async () => ({ status: 'failed' }) } as unknown as OrchestratorLike,
      readSession: readSession as never,
    });
    await vi.waitFor(() => expect(getOpStateRecord).toHaveBeenCalledTimes(16));
    release();
    expect(await run).toBe(40);
    expect(maximum).toBe(16);
    expect(readSession).toHaveBeenCalledTimes(1);
  });

  test('reports a session ownership read failure instead of claiming cleanup succeeded', async () => {
    const scope = { storageUserId: 'user-1', documentId: 'doc-1' };
    const live = state({
      opId: 'live', kind: 'tts_playback',
      opKey: buildTtsPlaybackOperationKey({
        ...scope, sessionId: 'session-1', documentVersion: 1, readerType: 'epub',
        settingsHash: 'settings', planObjectKey: 'plan', generationRunId: 'run-1',
      }),
    });
    const markFailedIfUnchanged = vi.fn();
    await expect(invalidatePlaybackOperationsForScope({
      scope,
      now: 100,
      operationStateStore: {
        listOpStates: async () => [live],
        getOpStateRecord: async () => ({ state: live, revision: 1 }),
      } as unknown as OperationStateStoreLike,
      orchestrator: { markFailedIfUnchanged } as unknown as OrchestratorLike,
      readSession: async () => { throw new Error('session store unavailable'); },
    })).rejects.toThrow('session store unavailable');
    expect(markFailedIfUnchanged).not.toHaveBeenCalled();
  });
});
