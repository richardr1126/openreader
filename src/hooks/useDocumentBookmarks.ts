'use client';

import { useCallback, useMemo } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { useTTS } from '@/contexts/TTSContext';
import { useAuthSession } from '@/hooks/useAuthSession';
import {
  createDocumentBookmark,
  deleteDocumentBookmark,
  listReaderMarks,
  renameDocumentBookmark,
  editDocumentHighlights,
} from '@/lib/client/api/bookmarks';
import { queryKeys } from '@/lib/client/query-keys';
import { createClientId } from '@/lib/client/id';
import {
  bookmarkInputForSegment,
  findBookmarkForSegment,
  editHighlightRanges,
  resolveHighlights,
} from '@/lib/client/reader/bookmarks';
import { isHighlight, type CreateDocumentBookmarkInput, type DocumentBookmark, type HighlightEdit, type HighlightSourceText } from '@/types/bookmarks';

function isHighlightInput(input: CreateDocumentBookmarkInput): boolean {
  return input.endSegmentOrdinal !== undefined;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * The document's bookmarks (newest first), its highlights (in reading order)
 * and the bookmark on the current playback sentence. Both live in one cache
 * entry that every reader and panel share; mutations update it optimistically
 * and roll back on failure.
 */
export function useDocumentBookmarks(documentId: string) {
  const { data: session, isPending } = useAuthSession();
  const sessionId = session?.user?.id ?? 'no-session';
  const key = queryKeys.documentBookmarks(sessionId, documentId);
  const queryClient = useQueryClient();
  const saving = useIsMutating({ mutationKey: key }) > 0;
  const { playbackSegments, currentSentenceOrdinal } = useTTS();

  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => listReaderMarks(documentId, { signal }),
    enabled: !isPending && Boolean(documentId),
  });
  const rows = useMemo(() => query.data ?? [], [query.data]);
  const bookmarks = useMemo(() => rows.filter((row) => !isHighlight(row)), [rows]);
  const highlights = useMemo(() => resolveHighlights(playbackSegments, rows), [playbackSegments, rows]);
  // Saved highlights the current text can't place (still preparing, or re-planned).
  const unplacedHighlights = rows.filter(isHighlight).length - highlights.length;
  const isSavedHighlight = (id: string) => rows.some(row => row.id === id && isHighlight(row));

  const snapshot = useCallback(async () => {
    await queryClient.cancelQueries({ queryKey: key });
    return queryClient.getQueryData<DocumentBookmark[]>(key);
  }, [key, queryClient]);
  const restore = (_error: unknown, _input: unknown, context: { previous?: DocumentBookmark[] } | undefined) => {
    queryClient.setQueryData(key, context?.previous);
  };
  const settle = () => queryClient.invalidateQueries({ queryKey: key });

  const create = useMutation({
    mutationKey: key,
    mutationFn: (input: CreateDocumentBookmarkInput) => createDocumentBookmark(documentId, input),
    onMutate: async (input) => {
      const previous = await snapshot();
      const now = Date.now();
      const optimistic: DocumentBookmark = {
        ...input,
        id: input.id ?? '',
        documentId,
        label: input.label ?? null,
        endSegmentKey: input.endSegmentKey ?? null,
        endSegmentOrdinal: input.endSegmentOrdinal ?? null,
        createdAtMs: now,
        updatedAtMs: now,
      };
      queryClient.setQueryData<DocumentBookmark[]>(key, (rows = []) => [optimistic, ...rows]);
      return { previous };
    },
    onError: (error, input, context) => {
      restore(error, input, context);
      toast.error(errorMessage(error, isHighlightInput(input) ? 'Failed to add highlight' : 'Failed to add bookmark'));
    },
    onSettled: settle,
  });

  const rename = useMutation({
    mutationKey: key,
    mutationFn: (input: { id: string; label: string | null }) => renameDocumentBookmark(documentId, input.id, input.label, { highlight: isSavedHighlight(input.id) }),
    onMutate: async (input) => {
      const previous = await snapshot();
      const label = input.label?.trim() || null;
      queryClient.setQueryData<DocumentBookmark[]>(key, (rows = []) => rows.map((row) => (
        row.id === input.id ? { ...row, label } : row
      )));
      return { previous };
    },
    onError: (error, input, context) => {
      restore(error, input, context);
      toast.error(errorMessage(error, 'Failed to rename bookmark'));
    },
    onSettled: settle,
  });

  // A split is one server transaction, not a sequence of creates and deletes.
  const merge = useMutation({
    mutationKey: key,
    mutationFn: (edit: HighlightEdit) => editDocumentHighlights(documentId, edit),
    onMutate: async (edit) => {
      const previous = await snapshot();
      const now = Date.now();
      const optimistic: DocumentBookmark[] = edit.replacements.map((input) => ({
        ...input,
        documentId,
        label: input.label ?? null,
        endSegmentKey: input.endSegmentKey ?? null,
        endSegmentOrdinal: input.endSegmentOrdinal ?? null,
        createdAtMs: edit.expected.find((row) => row.id === (input.sourceId ?? input.id))?.createdAtMs ?? now,
        updatedAtMs: now,
      }));
      queryClient.setQueryData<DocumentBookmark[]>(key, (rows = []) => [
        ...optimistic, ...rows.filter((row) => !isHighlight(row)),
      ]);
      return { previous };
    },
    onSuccess: (stored) => queryClient.setQueryData(key, stored),
    onError: (error, input, context) => {
      restore(error, input, context);
      toast.error(errorMessage(error, 'Failed to save highlight'));
    },
    onSettled: settle,
  });

  const remove = useMutation({
    mutationKey: key,
    mutationFn: ({ id, highlight }: { id: string; highlight: boolean }) => deleteDocumentBookmark(documentId, id, { highlight }),
    onMutate: async ({ id }) => {
      const previous = await snapshot();
      queryClient.setQueryData<DocumentBookmark[]>(key, (rows = []) => rows.filter((row) => row.id !== id));
      return { previous };
    },
    onError: (error, id, context) => {
      restore(error, id, context);
      toast.error(errorMessage(error, 'Failed to delete'));
    },
    onSettled: settle,
  });

  const currentSegment = useMemo(
    () => (currentSentenceOrdinal === null
      ? null
      : playbackSegments.find((segment) => segment.ordinal === currentSentenceOrdinal) ?? null),
    [currentSentenceOrdinal, playbackSegments],
  );
  const currentBookmark = findBookmarkForSegment(bookmarks, currentSegment);

  const { mutate: createMutate } = create;
  const { mutate: removeMutate } = remove;
  const removeMark = useCallback((id: string) => {
    removeMutate({ id, highlight: rows.some(row => row.id === id && isHighlight(row)) });
  }, [removeMutate, rows]);
  const { mutate: mergeMutate } = merge;
  // A toggle while the previous one is in flight would race its request
  // (a delete reaching the server before the create it undoes).
  const toggleBusy = create.isPending || remove.isPending || merge.isPending;
  // Until the saved rows have loaded, a range can't be merged with them.
  const rangeBusy = saving || toggleBusy || rename.isPending || !query.isSuccess;
  const toggleCurrent = useCallback(() => {
    if (rangeBusy) return;
    if (currentBookmark) {
      removeMutate({ id: currentBookmark.id, highlight: false });
      return;
    }
    if (!currentSegment) return;
    createMutate(bookmarkInputForSegment({ segment: currentSegment, id: createClientId() }));
  }, [createMutate, currentBookmark, currentSegment, removeMutate, rangeBusy]);

  const isCurrentBookmarked = Boolean(currentBookmark);
  const sentenceBookmark = useMemo(() => ({
    isBookmarked: isCurrentBookmarked,
    canToggle: !rangeBusy && (isCurrentBookmarked || currentSegment !== null),
    onToggle: toggleCurrent,
  }), [currentSegment, isCurrentBookmarked, toggleCurrent, rangeBusy]);

  /**
   * Highlight the sentences from `from` through `to`. A range that overlaps
   * existing highlights merges with them into one. False when it can't be
   * taken yet, so the caller keeps the reader's selection.
   */
  const highlightRange = useCallback((from: number, to: number, startOffset?: number, endOffset?: number, sourceTexts?: HighlightSourceText[]): boolean => {
    if (rangeBusy) return false;
    let edit;
    try { edit = editHighlightRanges(playbackSegments, rows, { start: from, end: to, startOffset, endOffset, sourceTexts }, 'add'); }
    catch (error) { toast.error(errorMessage(error, 'Unable to merge these highlights')); return false; }
    if (!edit) return false;
    mergeMutate(edit);
    return true;
  }, [rows, mergeMutate, playbackSegments, rangeBusy]);

  /** Subtract only the selected text, retaining both surviving sides. */
  const unhighlightRange = useCallback((from: number, to: number, startOffset?: number, endOffset?: number, sourceTexts?: HighlightSourceText[]): boolean => {
    if (rangeBusy) return false;
    let edit;
    try { edit = editHighlightRanges(playbackSegments, rows, { start: from, end: to, startOffset, endOffset, sourceTexts }, 'remove'); }
    catch (error) { toast.error(errorMessage(error, 'Unable to edit this highlight')); return false; }
    if (!edit) return false;
    mergeMutate(edit);
    return true;
  }, [rows, rangeBusy, playbackSegments, mergeMutate]);

  return {
    bookmarks,
    highlights,
    unplacedHighlights,
    highlightRange,
    unhighlightRange,
    isLoading: isPending || query.isPending,
    isError: query.isError,
    /** The header toggle for the current playback sentence. */
    sentenceBookmark,
    rename: rename.mutate,
    remove: removeMark,
  };
}
