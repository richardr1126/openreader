'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { ConfirmDialog, Button, Section, ToggleRow } from '@openreader/ui';
import { useTTS } from '@/contexts/TTSContext';
import { useAuthSession } from '@/hooks/useAuthSession';
import {
  clearDocumentCache,
  fetchDocumentStorageUsage,
  reclaimUnusedDocumentAudio,
} from '@/lib/client/api/storage';
import { queryKeys } from '@/lib/client/query-keys';
import { formatBytes } from '@/lib/shared/format-bytes';
import type { ReaderBootstrapRestart } from '@/types/reader-bootstrap';

type PendingAction = 'reclaim' | 'clear' | null;

function UsageRow({ label, bytes }: { label: string; bytes: number | undefined }) {
  return (
    <div className="flex items-center justify-between gap-3 text-sm">
      <span className="text-foreground">{label}</span>
      <span className="tabular-nums text-soft">{bytes === undefined ? '—' : formatBytes(bytes)}</span>
    </div>
  );
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.name === 'TimeoutError') {
    return 'Cleanup confirmation timed out. The cache may already be cleared. Reload the reader before trying playback again.';
  }
  return error instanceof Error ? error.message : fallback;
}

/**
 * Per-document storage: audio for the current playback settings, audio left by
 * other settings or older versions of the document, and shared document data.
 * Clearing the cache is the one reset for a document; a PDF can also redo its
 * page layout, which the reader then waits for.
 */
export function DocumentStorageSection({ documentId, onLayoutRedo, onCacheCleared }: {
  documentId: string;
  /** Present for a PDF: restarts the reader on the redone layout. */
  onLayoutRedo?: (restart: ReaderBootstrapRestart) => void;
  /** Startup has no adopted plan to invalidate. Reopen the reader instead. */
  onCacheCleared?: () => void;
}) {
  const { playbackPlanPayload, clearSegmentCaches } = useTTS();
  const { data: session } = useAuthSession();
  const queryClient = useQueryClient();
  const sessionKey = session?.user?.id ?? 'no-session';
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [redoLayout, setRedoLayout] = useState(false);
  const payload = playbackPlanPayload?.documentId === documentId ? playbackPlanPayload : null;

  const usageQuery = useQuery({
    queryKey: queryKeys.documentStorageUsage(sessionKey, documentId, JSON.stringify(payload)),
    queryFn: ({ signal }) => fetchDocumentStorageUsage(payload!, signal),
    enabled: Boolean(payload),
    staleTime: 30_000,
    retry: false,
  });

  const refreshUsage = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.storageUsage(sessionKey) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.computeLimits(sessionKey) }),
  ]);

  const reclaimMutation = useMutation({
    mutationFn: () => reclaimUnusedDocumentAudio(payload!),
    onSuccess: (result) => {
      toast.success(result.reclaimedVariants > 0
        ? `Reclaimed unused audio from ${result.reclaimedVariants} other setting${result.reclaimedVariants === 1 ? '' : 's'}.`
        : 'No unused audio to reclaim.');
    },
    onError: (error) => toast.error(errorMessage(error, 'Failed to reclaim unused audio')),
    onSettled: refreshUsage,
  });

  const clearMutation = useMutation({
    mutationFn: (options: { layout?: 'redo' }) => clearDocumentCache(documentId, options),
    onSuccess: (result) => {
      if (result.layoutRestart && onLayoutRedo) {
        // The restart follows the redo operation and replaces the reader's
        // plan. Refetching the bootstrap as well would race it and adopt a
        // plan built from the layout being replaced.
        onLayoutRedo(result.layoutRestart);
        toast.success('Cache cleared. Redoing the page layout.');
        return;
      }
      // Drop the reader's cached plan so the next play rebuilds against the
      // cleared storage instead of resuming a deleted timeline.
      toast.success('Cache cleared.');
      if (onCacheCleared) onCacheCleared();
      else clearSegmentCaches();
    },
    onError: (error) => {
      // The clear can finish before a later step fails (a rate-limited layout
      // redo), so the reader drops its plan rather than resume deleted audio.
      if (!onCacheCleared) clearSegmentCaches();
      toast.error(errorMessage(error, 'Failed to clear the document cache'));
    },
    onSettled: refreshUsage,
  });

  const busy = reclaimMutation.isPending || clearMutation.isPending;
  const usage = usageQuery.data;
  const confirm = () => {
    const action = pendingAction;
    setPendingAction(null);
    if (action === 'reclaim') reclaimMutation.mutate();
    if (action === 'clear') clearMutation.mutate(onLayoutRedo && redoLayout ? { layout: 'redo' } : {});
  };

  return (
    <Section title="Storage" variant="group">
      {!onCacheCleared && <div className="space-y-1" aria-label="Document storage usage">
        <UsageRow label="Audio for current settings" bytes={usage?.currentAudioBytes} />
        <UsageRow label="Unused audio" bytes={usage?.unusedAudioBytes} />
        <UsageRow label="Document data" bytes={usage?.documentDataBytes} />
      </div>}
      {usageQuery.isFetching && <p role="status" className="text-xs text-soft animate-pulse">Measuring document storage…</p>}
      {usageQuery.isError ? (
        <div role="status" className="space-y-2">
          <p className="text-xs text-danger">{errorMessage(usageQuery.error, 'Failed to load storage usage')}</p>
          <Button size="sm" variant="ghost" onClick={() => void usageQuery.refetch()} disabled={usageQuery.isFetching}>
            {usageQuery.isFetching ? 'Retrying…' : 'Retry measurement'}
          </Button>
        </div>
      ) : null}
      {usage?.truncated ? (
        <p className="text-xs text-soft">Sizes are partial; this document has more stored objects than one scan covers.</p>
      ) : null}
      <div className="flex flex-wrap gap-2 pt-1">
        {!onCacheCleared && <Button
          size="sm"
          onClick={() => setPendingAction('reclaim')}
          disabled={!payload || !usage || busy || usage.unusedAudioBytes === 0}
        >
          {reclaimMutation.isPending ? 'Reclaiming…' : 'Reclaim unused audio'}
        </Button>}
        <Button size="sm" variant="outline" onClick={() => { setRedoLayout(false); setPendingAction('clear'); }} disabled={busy}>
          {clearMutation.isPending ? 'Clearing…' : 'Clear document cache'}
        </Button>
      </div>
      <ConfirmDialog
        isOpen={pendingAction !== null}
        onClose={() => setPendingAction(null)}
        onConfirm={confirm}
        title={pendingAction === 'clear' ? 'Clear document cache?' : 'Reclaim unused audio?'}
        message={pendingAction === 'clear'
          ? 'Deletes this document\'s audio, reading plan and audiobooks. They are rebuilt the next time you play or export. Your document and reading position are kept.'
          : 'Audio generated with other voices or settings, or for older versions of this document, will be deleted. Audio for your current settings is kept.'}
        confirmText={pendingAction === 'clear' ? 'Clear cache' : 'Reclaim'}
        isDangerous={pendingAction === 'clear'}
      >
        {pendingAction === 'clear' && onLayoutRedo ? (
          <ToggleRow
            variant="plain"
            label="Also redo page layout detection"
            description="Can take a while on large PDFs. Others who added this PDF get the new layout too."
            checked={redoLayout}
            onChange={setRedoLayout}
          />
        ) : null}
      </ConfirmDialog>
    </Section>
  );
}
