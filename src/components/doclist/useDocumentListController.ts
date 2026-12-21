'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useDocuments } from '@/contexts/DocumentContext';
import { useAuthSession } from '@/hooks/useAuthSession';
import { useFolders } from '@/hooks/useFolders';
import { useUserPreferences } from '@/hooks/useUserPreferences';
import { putUserPreferences, type PreferencesResponse } from '@/lib/client/api/user-state';
import { queryKeys } from '@/lib/client/query-keys';
import { createClientId } from '@/lib/client/id';
import { combineQueryStates, deriveQueryState } from '@/lib/client/query/query-state';
import { fetchLibraryPage } from '@/lib/client/api/documents';
import type { DocumentListDocument, ReadingStatusFilter } from '@/types/documents';
import { useDocumentSelection } from './dnd/DocumentSelectionContext';
import type { DocumentDragItem } from './dnd/dndTypes';
import { documentIdentityKey } from './dnd/dndTypes';
import { useIsNarrow } from './window/FinderWindow';
import {
  deriveDocumentListModel,
  suggestFolderName,
} from './document-list-model';
import {
  normalizeDocumentListState,
  serializeDocumentListState,
  type NormalizedDocumentListState,
} from './document-list-preferences';

type PendingMerge = {
  sources: DocumentListDocument[];
  target: DocumentListDocument;
};

/** Opens the upload dialog once, into this folder when it exists, as the /app/upload link asks. */
export type UploadRequest = { folderId: string | null };

export function useDocumentListController({ uploadTo }: { uploadTo?: UploadRequest } = {}) {
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  // Like the search query, the status filter is session-only (see ReadingStatusFilter).
  const [statusFilter, setStatusFilter] = useState<ReadingStatusFilter>('any');
  const [isUploadDialogOpen, setIsUploadDialogOpen] = useState(false);
  const [documentsToDelete, setDocumentsToDelete] = useState<DocumentListDocument[]>([]);
  const [pendingMerge, setPendingMerge] = useState<PendingMerge | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [manualFolderPrompt, setManualFolderPrompt] = useState(false);
  /** Documents to file into the folder the manual prompt creates (a selection's "New folder…"). */
  const [manualFolderDocs, setManualFolderDocs] = useState<DocumentListDocument[]>([]);
  const [clearFoldersPrompt, setClearFoldersPrompt] = useState(false);
  const preferenceWriteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isNarrow = useIsNarrow();
  const selection = useDocumentSelection();
  const queryClient = useQueryClient();
  const {
    deleteDocuments,
    refreshDocuments,
    uploadSummary,
    cancelUploads,
    retryFailedUploads,
    dismissUploadStatus,
  } = useDocuments();
  const { data: session, isPending: isSessionPending } = useAuthSession();
  const sessionId = session?.user?.id ?? 'no-session';
  const { query: preferencesQuery, saveInBackground: persistPreferences } = useUserPreferences(
    sessionId,
    !isSessionPending,
  );
  const folderState = useFolders();
  const preferencesKey = queryKeys.preferences(sessionId);

  /**
   * Choices made while the saved ones load, which would otherwise replace them. They belong to the
   * account that made them, or to the one about to load (null) when made before the session was known.
   */
  const [pendingChoices, setPendingChoices] = useState<{ owner: string | null; patch: Partial<NormalizedDocumentListState> } | null>(null);
  const choiceOwner = isSessionPending ? null : sessionId;
  /** The waiting choices already applied, which a later handover must not apply again. */
  const spentChoices = useRef<Partial<NormalizedDocumentListState> | null>(null);
  const earlyChoices = pendingChoices && (pendingChoices.owner === null || pendingChoices.owner === sessionId)
    ? pendingChoices.patch
    : null;
  const listState = useMemo(
    () => ({ ...normalizeDocumentListState(preferencesQuery.data?.preferences.documentListState), ...earlyChoices }),
    [earlyChoices, preferencesQuery.data?.preferences.documentListState],
  );

  useEffect(() => {
    const timer = setTimeout(() => setSearchTerm(query.trim().slice(0, 512)), 180);
    return () => clearTimeout(timer);
  }, [query]);
  const libraryQuery = { q: searchTerm, sidebar: listState.sidebarFilter, sort: listState.sortBy,
    direction: listState.sortDirection, status: statusFilter };
  const documentsQuery = useInfiniteQuery({
    queryKey: [...queryKeys.documents(sessionId), 'finder', libraryQuery],
    queryFn: ({ pageParam, signal }) => fetchLibraryPage(libraryQuery, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: page => libraryQuery.sidebar === 'recents' ? undefined : page.nextCursor ?? undefined,
    enabled: !isSessionPending && !preferencesQuery.isPending,
  });
  const documentsQueryState = deriveQueryState({
    hasData: documentsQuery.data !== undefined,
    // The end of the list shows a next page loading or failing. Neither is a refresh.
    isFetching: isSessionPending || preferencesQuery.isPending || (documentsQuery.isFetching && !documentsQuery.isFetchingNextPage),
    isError: documentsQuery.isError && !documentsQuery.isFetchNextPageError,
    error: documentsQuery.error,
  });

  const persistLatestListState = useCallback(() => {
    const latest = queryClient.getQueryData<PreferencesResponse>(preferencesKey);
    persistPreferences({
      documentListState: serializeDocumentListState(
        normalizeDocumentListState(latest?.preferences?.documentListState),
      ),
    });
  }, [persistPreferences, preferencesKey, queryClient]);

  const persistLatestListStateOnUnmount = useCallback(() => {
    const latest = queryClient.getQueryData<PreferencesResponse>(preferencesKey);
    const patch = {
      documentListState: serializeDocumentListState(
        normalizeDocumentListState(latest?.preferences?.documentListState),
      ),
    };
    // A scoped React Query mutation created during unmount can remain paused
    // after its observer disappears, which blocks the next route's preference
    // writes behind it. Start this final best-effort write directly and let the
    // server timestamp ordering resolve it against newer changes.
    void putUserPreferences(patch, {
      clientUpdatedAtMs: Math.max(Date.now(), Number(latest?.clientUpdatedAtMs ?? 0) + 1),
      expectedAccountId: sessionId,
      keepalive: true,
    }).catch((error) => {
      console.error('Failed to persist document-list preferences during navigation:', error);
    });
  }, [preferencesKey, queryClient, sessionId]);

  const sidebarNavigation = useRef(0);
  useEffect(() => () => { sidebarNavigation.current++; }, []);
  const updateListState = useCallback((
    patch: Partial<NormalizedDocumentListState>,
    persistImmediately = false,
  ) => {
    if (patch.sidebarFilter !== undefined) sidebarNavigation.current++;
    if (!queryClient.getQueryData(preferencesKey)) {
      setPendingChoices((current) => {
        const kept = current && (current.owner === null || current.owner === choiceOwner) ? current : null;
        return { owner: kept?.owner ?? choiceOwner, patch: { ...kept?.patch, ...patch } };
      });
      return;
    }
    // A choice still waiting goes in beneath this newer one, and is spent so a handover not yet run skips it.
    if (earlyChoices && spentChoices.current !== earlyChoices) {
      spentChoices.current = earlyChoices;
      patch = { ...earlyChoices, ...patch };
      setPendingChoices(null);
    }
    // A refresh already on its way would put the old choice back.
    void queryClient.cancelQueries({ queryKey: preferencesKey });
    queryClient.setQueryData<PreferencesResponse>(preferencesKey, (previous) => ({
      preferences: {
        ...(previous?.preferences ?? {}),
        documentListState: serializeDocumentListState({
          ...normalizeDocumentListState(previous?.preferences?.documentListState),
          ...patch,
        }),
      },
      clientUpdatedAtMs: Date.now(),
      hasStoredPreferences: true,
    }));
    if (preferenceWriteTimer.current) clearTimeout(preferenceWriteTimer.current);
    if (persistImmediately) {
      preferenceWriteTimer.current = null;
      persistLatestListState();
      return;
    }
    preferenceWriteTimer.current = setTimeout(() => {
      preferenceWriteTimer.current = null;
      persistLatestListState();
    }, 250);
  }, [choiceOwner, earlyChoices, persistLatestListState, preferencesKey, queryClient]);

  useEffect(() => {
    if (!pendingChoices) return;
    // Another account's choices are dropped; this one's are handed over once, with the saved state they are added to.
    if (!earlyChoices) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPendingChoices(null);
      return;
    }
    if (!preferencesQuery.data) return;
    setPendingChoices(null);
    if (spentChoices.current !== earlyChoices) updateListState(earlyChoices);
  }, [earlyChoices, pendingChoices, preferencesQuery.data, updateListState]);

  useEffect(() => () => {
    if (!preferenceWriteTimer.current) return;
    clearTimeout(preferenceWriteTimer.current);
    preferenceWriteTimer.current = null;
    persistLatestListStateOnUnmount();
  }, [persistLatestListStateOnUnmount]);

  // Narrowing the window closes the mobile sidebar.
  const [wasNarrow, setWasNarrow] = useState(isNarrow);
  if (wasNarrow !== isNarrow) {
    setWasNarrow(isNarrow);
    if (isNarrow) setMobileSidebarOpen(false);
  }

  const pages = documentsQuery.data?.pages;
  const model = useMemo(() => deriveDocumentListModel(
    pages?.flatMap(page => page.data) ?? [],
    folderState.query.data ?? [],
    pages?.[0]?.summary,
  ), [pages, folderState.query.data]);

  const requestDeleteDocuments = useCallback((documents: DocumentListDocument[]) => {
    if (documents.length > 0) setDocumentsToDelete(documents);
  }, []);
  const confirmDeleteDocuments = useCallback(async () => {
    if (documentsToDelete.length === 0) return;
    try {
      await deleteDocuments(documentsToDelete.map((document) => document.id));
      setDocumentsToDelete([]);
      selection.clear();
    } catch (error) {
      console.error('Failed to remove documents:', error);
    }
  }, [deleteDocuments, documentsToDelete, selection]);

  const moveDocuments = useCallback((documents: DocumentListDocument[], folderId: string | null) => {
    folderState.move.mutate({ documentIds: documents.map((document) => document.id), folderId });
    selection.clear();
  }, [folderState.move, selection]);

  const dropOnFolder = useCallback(async (folderId: string, item: DocumentDragItem) => {
    const navigation = ++sidebarNavigation.current;
    selection.clear();
    try {
      await folderState.move.mutateAsync({ documentIds: item.docs.map((document) => document.id), folderId });
      if (navigation === sidebarNavigation.current) updateListState({ sidebarFilter: `folder:${folderId}` });
    } catch (error) {
      console.error('Failed to move documents:', error);
    }
  }, [folderState.move, selection, updateListState]);

  const requestMergeIntoFolder = useCallback((
    sources: DocumentListDocument[],
    target: DocumentListDocument,
  ) => {
    if (target.folderId) return;
    const targetKey = documentIdentityKey(target);
    const eligibleSources = sources.filter((source) =>
      documentIdentityKey(source) !== targetKey && !source.folderId,
    );
    if (eligibleSources.length === 0) return;
    setPendingMerge({ sources: eligibleSources, target });
    setNewFolderName('');
  }, []);

  const confirmPendingFolder = useCallback(async () => {
    if (!pendingMerge) return;
    const name = newFolderName.trim()
      || suggestFolderName(pendingMerge.sources[0], pendingMerge.target);
    const documentIds = [...pendingMerge.sources, pendingMerge.target].map((document) => document.id);
    const folderId = createClientId();
    const navigation = ++sidebarNavigation.current;
    setPendingMerge(null);
    setNewFolderName('');
    selection.clear();
    try {
      // Fetch the destination only after the folder and its documents are committed.
      await folderState.create.mutateAsync({ id: folderId, name, documentIds });
      if (navigation === sidebarNavigation.current) updateListState({ sidebarFilter: `folder:${folderId}` });
    } catch (error) {
      console.error('Failed to create folder:', error);
    }
  }, [folderState.create, newFolderName, pendingMerge, selection, updateListState]);

  const openManualFolderPrompt = useCallback((documents: DocumentListDocument[] = []) => {
    setNewFolderName('');
    setManualFolderDocs(documents);
    setManualFolderPrompt(true);
  }, []);
  const cancelManualFolder = useCallback(() => {
    setManualFolderPrompt(false);
    setManualFolderDocs([]);
    setNewFolderName('');
  }, []);
  const confirmManualFolder = useCallback(async () => {
    const name = newFolderName.trim() || 'New Folder';
    const documentIds = manualFolderDocs.map((document) => document.id);
    cancelManualFolder();
    if (documentIds.length === 0) {
      folderState.create.mutate({ name });
      updateListState({ sidebarFilter: 'all' });
      return;
    }
    const folderId = createClientId();
    const navigation = ++sidebarNavigation.current;
    selection.clear();
    try {
      // Fetch the destination only after the folder and its documents are committed.
      await folderState.create.mutateAsync({ id: folderId, name, documentIds });
      if (navigation === sidebarNavigation.current) updateListState({ sidebarFilter: `folder:${folderId}` });
    } catch (error) {
      console.error('Failed to create folder:', error);
    }
  }, [cancelManualFolder, folderState.create, manualFolderDocs, newFolderName, selection, updateListState]);
  const deleteFolder = useCallback((folderId: string) => {
    // Cancel delayed folder selection, including a destination not yet selected.
    sidebarNavigation.current++;
    folderState.remove.mutate(folderId);
    if (listState.sidebarFilter === `folder:${folderId}`) {
      updateListState({ sidebarFilter: 'all' });
    }
  }, [folderState.remove, listState.sidebarFilter, updateListState]);
  const confirmClearFolders = useCallback(() => {
    sidebarNavigation.current++;
    folderState.clear.mutate();
    if (listState.sidebarFilter.startsWith('folder:')) {
      updateListState({ sidebarFilter: 'all' });
    }
    setClearFoldersPrompt(false);
    selection.clear();
  }, [folderState.clear, listState.sidebarFilter, selection, updateListState]);

  const retryQueries = useCallback(() => {
    void Promise.allSettled([
      refreshDocuments(),
      folderState.query.refetch(),
      preferencesQuery.refetch(),
    ]);
  }, [folderState.query, preferencesQuery, refreshDocuments]);

  // Waits for saved list state, which would otherwise replace the folder chosen here.
  const [uploadRequest, setUploadRequest] = useState(uploadTo);
  const folders = folderState.query.data;
  const preferencesReady = preferencesQuery.data !== undefined;
  useEffect(() => {
    if (!uploadRequest || !preferencesReady || !folders) return;
    // The upload link is consumed once, together with the URL rewrite below.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUploadRequest(undefined);
    // A link to the library, or to a folder that is gone, files into the library itself.
    const folderId = uploadRequest.folderId;
    updateListState({ sidebarFilter: folderId && folders.some((folder) => folder.id === folderId) ? `folder:${folderId}` : 'all' });
    setIsUploadDialogOpen(true);
    window.history.replaceState(null, '', '/app');
  }, [folders, preferencesReady, updateListState, uploadRequest]);
  // A pending upload link needs folders and preferences too, and a choice waiting to be saved needs
  // preferences, so their failure shows the retry.
  const waitsForPreferences = Boolean(uploadRequest || earlyChoices);
  const listQueryState = useMemo(() => waitsForPreferences
    ? combineQueryStates([
      documentsQueryState,
      ...(uploadRequest
        ? [deriveQueryState({ hasData: Boolean(folders), isFetching: folderState.query.isFetching, isError: folderState.query.isError, error: folderState.query.error })]
        : []),
      deriveQueryState({ hasData: preferencesReady, isFetching: preferencesQuery.isFetching, isError: preferencesQuery.isError, error: preferencesQuery.error }),
    ])
    : documentsQueryState, [documentsQueryState, folderState.query.error, folderState.query.isError, folderState.query.isFetching, folders,
    preferencesQuery.error, preferencesQuery.isError, preferencesQuery.isFetching, preferencesReady, uploadRequest, waitsForPreferences]);

  const activeFolderId = listState.sidebarFilter.startsWith('folder:')
    ? listState.sidebarFilter.slice('folder:'.length)
    : undefined;
  return {
    listState,
    // Saved list state is unknown until preferences load; dismissible UI such
    // as the iOS beta banner waits for it instead of flashing the defaults.
    preferencesLoaded: preferencesQuery.data !== undefined,
    model,
    query,
    setQuery,
    statusFilter,
    setStatusFilter,
    updateListState,
    isNarrow,
    effectiveSidebarOpen: isNarrow ? mobileSidebarOpen : !listState.sidebarCollapsed,
    toggleSidebar: () => {
      if (isNarrow) setMobileSidebarOpen((open) => !open);
      else updateListState({ sidebarCollapsed: !listState.sidebarCollapsed });
    },
    closeMobileSidebar: () => {
      if (isNarrow) setMobileSidebarOpen(false);
    },
    documentsQueryState: listQueryState,
    paging: documentsQuery.hasNextPage ? {
      busy: documentsQuery.isFetching,
      failed: documentsQuery.isFetchNextPageError,
      load: () => { if (!documentsQuery.isFetching) void documentsQuery.fetchNextPage(); },
    } : null,
    retryQueries,
    requestDeleteDocuments,
    documentsToDelete,
    cancelDeleteDocuments: () => setDocumentsToDelete([]),
    confirmDeleteDocuments,
    moveDocuments,
    dropOnFolder,
    requestMergeIntoFolder,
    pendingMerge,
    cancelPendingFolder: () => {
      setPendingMerge(null);
      setNewFolderName('');
    },
    confirmPendingFolder,
    newFolderName,
    setNewFolderName,
    manualFolderPrompt,
    openManualFolderPrompt,
    cancelManualFolder,
    confirmManualFolder,
    deleteFolder,
    clearFoldersPrompt,
    requestClearFolders: () => setClearFoldersPrompt(true),
    cancelClearFolders: () => setClearFoldersPrompt(false),
    confirmClearFolders,
    uploadSummary,
    cancelUploads,
    retryFailedUploads,
    dismissUploadStatus,
    activeFolderId,
    isUploadDialogOpen,
    openUploadDialog: () => setIsUploadDialogOpen(true),
    closeUploadDialog: () => setIsUploadDialogOpen(false),
  };
}
