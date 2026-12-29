'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient, type Query, type QueryClient } from '@tanstack/react-query';
import { useAuthSession } from '@/hooks/useAuthSession';
import {
  getReaderBootstrap,
  subscribeReaderBootstrap,
} from '@/lib/client/api/reader-bootstrap';
import { ensureCachedDocument } from '@/lib/client/cache/documents';
import { putDocumentSettings, type DocumentAppearancePatch } from '@/lib/client/api/documents';
import { putDocumentProgress } from '@/lib/client/api/user-state';
import { queryKeys } from '@/lib/client/query-keys';
import type { DocumentSettings } from '@/types/document-settings';
import type {
  ReaderBootstrapRestart,
  ReaderBootstrapResult,
} from '@/types/reader-bootstrap';
import type { ReaderDocument } from '@/types/documents';
import type { DocumentProgressPayload } from '@/types/user-state';

export type ReaderDocumentSourceResult =
  | { status: 'idle' | 'pending' }
  | { status: 'ready'; document: ReaderDocument }
  | { status: 'error'; error: Error };

type SettingsCommits = {
  latest: DocumentSettings | null;
  bootstrapStart: DocumentSettings | null;
};

// Store reconciliation metadata on the exact account/book bootstrap Query,
// not the mounted reader. A PATCH from a departed reader can complete while
// its replacement is still reading an older snapshot. Weak keys follow the
// existing Query cache lifetime rather than retaining one entry per book.
const settingsCommits = new WeakMap<Query, SettingsCommits>();

function commitsForQuery(queryClient: QueryClient, key: ReturnType<typeof queryKeys.readerBootstrap>) {
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
  if (!query) return undefined;
  let commits = settingsCommits.get(query);
  if (!commits) {
    commits = { latest: null, bootstrapStart: null };
    settingsCommits.set(query, commits);
  }
  return commits;
}

export function useReaderBootstrap(documentId: string | undefined) {
  const { data: session, isPending: sessionPending } = useAuthSession();
  const sessionId = session?.user?.id ?? 'no-session';
  const key = queryKeys.readerBootstrap(sessionId, documentId ?? '');
  const queryClient = useQueryClient();
  const progressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingProgress = useRef<DocumentProgressPayload | null>(null);
  const lastProgressTimestamp = useRef(0);
  const progressPersistenceEnabled = useRef(false);
  const surfaceOwner = `${sessionId}:${documentId ?? ''}`;
  const settingsState = useCallback(() => commitsForQuery(queryClient,
    queryKeys.readerBootstrap(sessionId, documentId ?? '')), [documentId, queryClient, sessionId]);
  const readerSettingsWrites = useRef<Promise<unknown>>(Promise.resolve());
  const preserveNewerPresentation = useCallback((snapshot: ReaderBootstrapResult, atStart: DocumentSettings | null): ReaderBootstrapResult => {
    const commit = settingsState()?.latest;
    if (snapshot.status !== 'ready' || !commit || commit === atStart) return snapshot;
    return { ...snapshot, payload: { ...snapshot.payload, settings: { ...snapshot.payload.settings,
      typography: commit.typography, highlightAppearance: commit.highlightAppearance,
      presentation: commit.presentation, shareWithApps: commit.shareWithApps,
      playbackEq: commit.playbackEq } } };
  }, [settingsState]);
  const loadBootstrap = useCallback(async (retryPdf = false) => {
    const commits = settingsState();
    const atStart = commits?.latest ?? null;
    if (commits) commits.bootstrapStart = atStart;
    return preserveNewerPresentation(await getReaderBootstrap(documentId!, { retryPdf }), atStart);
  }, [documentId, preserveNewerPresentation, settingsState]);
  const query = useQuery({
    queryKey: key,
    // Bootstrap ensures durable server work. Development Strict Mode may
    // briefly remove every observer, but that must not abort the request that
    // creates/reconnects the operation or surface an ECONNRESET on the server.
    queryFn: () => loadBootstrap(),
    enabled: !sessionPending && Boolean(documentId),
    retry: false,
    gcTime: 0,
  });
  // Each save names its document: one queued before a document change still saves to its own.
  const settingsMutation = useMutation({
    mutationFn: ({ target, settings, appearanceOnly, expectedOwnerUserId }: { target: string; settings: DocumentSettings | DocumentAppearancePatch; appearanceOnly?: true; expectedOwnerUserId?: string }) =>
      putDocumentSettings(target, settings, appearanceOnly ? { appearanceOnly, ...(expectedOwnerUserId ? { expectedOwnerUserId } : {}) } : undefined),
  });
  const progressMutation = useMutation({ mutationFn: putDocumentProgress });
  const mutateProgress = progressMutation.mutate;

  const currentResult: ReaderBootstrapResult = !documentId
    ? { status: 'error', message: 'Document not found.', retryable: false }
    : query.error
      ? {
        status: 'error',
        message: query.error instanceof Error ? query.error.message : 'Failed to prepare reader.',
        retryable: true,
      }
      : query.data ?? { status: 'pending' };
  // A plan-affecting settings change re-plans on the server. The open reader
  // keeps its last ready surface meanwhile instead of returning to the loader;
  // only an explicit restart (such as a PDF reparse) hides it.
  const [settled, setSettled] = useState<{
    owner: string;
    result: Extract<ReaderBootstrapResult, { status: 'ready' }>;
    version: number;
  } | null>(null);
  if (query.data?.status === 'ready' && (settled?.result !== query.data
    || settled.owner !== surfaceOwner || settled.version !== query.dataUpdatedAt)) {
    setSettled({ owner: surfaceOwner, result: query.data, version: query.dataUpdatedAt });
  }
  const settledForSurface = settled?.owner === surfaceOwner ? settled : null;
  const replanning = Boolean(settledForSurface) && currentResult.status === 'pending';
  const replanError = settledForSurface && currentResult.status === 'error'
    ? currentResult
    : null;
  const result: ReaderBootstrapResult = settledForSurface && currentResult.status !== 'ready'
    ? settledForSurface.result
    : currentResult;
  /** Changes whenever a new ready result arrives, even for an identical plan. */
  const readyVersion = currentResult.status === 'ready'
    ? query.dataUpdatedAt
    : settledForSurface?.version ?? 0;
  const sourceMetadata = result.status === 'ready' ? result.payload.document : null;
  const sourceQuery = useQuery({
    queryKey: queryKeys.readerDocumentSource(
      sessionId,
      sourceMetadata?.id ?? '',
      sourceMetadata?.contentVersion ?? sourceMetadata?.id ?? '',
    ),
    // Do not consume the observer-lifetime AbortSignal. React development
    // Strict Mode briefly unsubscribes and resubscribes; useful immutable
    // same-key work must be allowed to finish and populate the shared query.
    queryFn: () => ensureCachedDocument(sourceMetadata!),
    enabled: Boolean(sourceMetadata),
    retry: false,
    gcTime: 0,
  });

  const flushProgress = useCallback(() => {
    if (progressTimer.current) clearTimeout(progressTimer.current);
    progressTimer.current = null;
    const payload = pendingProgress.current;
    pendingProgress.current = null;
    if (payload) mutateProgress(payload);
  }, [mutateProgress]);

  const scheduleProgress = useCallback((
    payload: DocumentProgressPayload,
    debounceMs = 1_000,
  ) => {
    if (!progressPersistenceEnabled.current) return;
    if (progressTimer.current) clearTimeout(progressTimer.current);
    const clientUpdatedAtMs = Math.max(Date.now(), lastProgressTimestamp.current + 1);
    lastProgressTimestamp.current = clientUpdatedAtMs;
    pendingProgress.current = { ...payload, clientUpdatedAtMs };
    progressTimer.current = setTimeout(flushProgress, debounceMs);
  }, [flushProgress]);

  const enableProgressPersistence = useCallback(() => {
    progressPersistenceEnabled.current = true;
  }, []);
  const disableProgressPersistence = useCallback(() => {
    progressPersistenceEnabled.current = false;
    flushProgress();
  }, [flushProgress]);
  /** Records a complete settings write; a voice-only save does not own this snapshot. */
  const acknowledgeSettings = useCallback((settings: DocumentSettings) => {
    const commits = settingsState();
    if (commits) commits.latest = settings;
  }, [settingsState]);
  const updateSettings = useCallback(async (settings: DocumentSettings) => {
    const saved = await settingsMutation.mutateAsync({ target: documentId!, settings });
    acknowledgeSettings(saved.settings);
    await query.refetch({ throwOnError: true });
  }, [documentId, query, settingsMutation, acknowledgeSettings]);
  // Presentation, sharing and listening EQ edits update the existing ready snapshot.
  // Bootstrapping again would needlessly resolve audio work for them. They run
  // one at a time, so a slower save can't undo a newer one such as turning
  // sharing off.
  const updateReaderSettings = (patch: DocumentAppearancePatch) => {
    const target = documentId;
    if (!target) return Promise.reject(new Error('Reader settings are not ready.'));
    const write = readerSettingsWrites.current.then(async () => {
      const saved = await settingsMutation.mutateAsync({
        target, appearanceOnly: true, settings: patch,
        expectedOwnerUserId: sessionId,
      });
      acknowledgeSettings(saved.settings);
      queryClient.setQueryData<ReaderBootstrapResult>(key, (latest) => latest?.status === 'ready'
        ? { ...latest, payload: { ...latest.payload, settings: saved.settings } }
        : latest);
      // While a replan runs, the reader shows the retained result.
      setSettled(previous => previous?.owner === surfaceOwner
        ? { ...previous, result: { ...previous.result, payload: { ...previous.result.payload, settings: saved.settings } } }
        : previous);
      if (saved.applied === false && patch.playbackEq !== undefined) throw new Error('Playback EQ was changed elsewhere.');
    });
    readerSettingsWrites.current = write.catch(() => undefined);
    return write;
  };
  const restart = useCallback((input: ReaderBootstrapRestart) => {
    const operationId = input.operationId?.trim();
    const pending: ReaderBootstrapResult = {
      status: 'pending',
      ...(operationId ? { operationId } : {}),
      ...(input.progress ? { progress: input.progress } : {}),
    };
    setSettled(null);
    const commits = settingsState();
    if (commits) commits.bootstrapStart = commits.latest;
    queryClient.setQueryData<ReaderBootstrapResult>(key, pending);
  }, [key, queryClient, settingsState]);
  const { mutateAsync: retryBootstrap, isPending: retrying, error: retryError, variables: retryOwner } = useMutation({
    mutationFn: (_request: { owner: string; key: typeof key; dataUpdateCount: number }) => loadBootstrap(true),
    onSuccess: (snapshot, request) => {
      const state = queryClient.getQueryState(request.key);
      if ((state?.dataUpdateCount ?? 0) === request.dataUpdateCount) {
        queryClient.setQueryData<ReaderBootstrapResult>(request.key, snapshot);
      }
    },
  });
  const retry = useCallback(async () => {
    if (!documentId) return;
    if (currentResult.status === 'error') {
      await retryBootstrap({ owner: surfaceOwner, key, dataUpdateCount: queryClient.getQueryState(key)?.dataUpdateCount ?? 0 })
        .catch(() => undefined);
    } else {
      await query.refetch();
    }
  }, [currentResult.status, documentId, key, query, queryClient, retryBootstrap, surfaceOwner]);
  const retryDocumentSource = useCallback(async () => {
    await sourceQuery.refetch();
  }, [sourceQuery]);

  useEffect(() => {
    progressPersistenceEnabled.current = false;
  }, [documentId]);
  useEffect(() => () => flushProgress(), [flushProgress]);
  const pendingOperationId = query.data?.status === 'pending'
    ? query.data.operationId
    : undefined;
  useEffect(() => {
    if (!documentId || query.data?.status !== 'pending') return;
    const operationId = pendingOperationId;
    const atStart = settingsState()?.bootstrapStart ?? null;
    return subscribeReaderBootstrap(documentId, (snapshot) => {
      queryClient.setQueryData<ReaderBootstrapResult>(
        queryKeys.readerBootstrap(sessionId, documentId),
        snapshot.status === 'pending' && operationId
          ? { ...snapshot, operationId }
          : preserveNewerPresentation(snapshot, atStart),
      );
    });
  }, [documentId, pendingOperationId, query.data?.status, queryClient, sessionId, preserveNewerPresentation, settingsState]);

  const documentSource: ReaderDocumentSourceResult = result.status !== 'ready'
    ? { status: 'idle' }
    : sourceQuery.error
      ? {
        status: 'error',
        error: sourceQuery.error instanceof Error
          ? sourceQuery.error
          : new Error('Failed to load document source.'),
      }
      : sourceQuery.data
        ? { status: 'ready', document: sourceQuery.data }
        : { status: 'pending' };

  return {
    result,
    replanning,
    replanError,
    readyVersion,
    documentSource,
    restart,
    retry,
    retrying: retryOwner?.owner === surfaceOwner && retrying,
    retryError: retryOwner?.owner === surfaceOwner ? retryError : null,
    retryDocumentSource,
    updateSettings,
    updateReaderSettings,
    acknowledgeSettings,
    scheduleProgress,
    enableProgressPersistence,
    disableProgressPersistence,
  };
}
