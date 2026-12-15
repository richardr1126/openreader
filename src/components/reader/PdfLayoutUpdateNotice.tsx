'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Button, floatingPane } from '@openreader/ui';
import { useTTS } from '@/contexts/TTSContext';
import { clearDocumentCache, dismissPdfLayoutUpdate } from '@/lib/client/api/storage';
import type { ReaderBootstrapRestart } from '@/types/reader-bootstrap';

/**
 * Offers a PDF's newer page layout. The reader keeps its own layout, and the
 * audio recorded for it, until it updates here or redoes the layout from the
 * document's storage settings.
 */
export function PdfLayoutUpdateNotice({ documentId, onUpdate }: {
  documentId: string;
  onUpdate: (restart: ReaderBootstrapRestart) => void;
}) {
  const { clearSegmentCaches } = useTTS();
  const [hidden, setHidden] = useState(false);
  const update = useMutation({
    mutationFn: () => clearDocumentCache(documentId, { layout: 'update' }),
    onSuccess: (result) => {
      setHidden(true);
      if (result.layoutRestart) onUpdate(result.layoutRestart);
    },
    onError: (error) => {
      // The cache can be cleared before a later step fails.
      clearSegmentCaches();
      toast.error(error instanceof Error ? error.message : 'Failed to update the page layout');
    },
  });
  const dismiss = useMutation({
    mutationFn: () => dismissPdfLayoutUpdate(documentId),
    onMutate: () => setHidden(true),
    onError: () => toast.error('Could not save your choice; the update will be offered again.'),
  });
  if (hidden) return null;
  const busy = update.isPending || dismiss.isPending;

  return (
    <div
      role="region"
      aria-label="Page layout update"
      className={`${floatingPane} pointer-events-auto absolute! inset-x-4 top-[calc(var(--header-inset,0px)+0.75rem)] z-10 mx-auto flex max-w-md flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2`}
    >
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">Improved page layout available</p>
        <p className="text-xs text-soft">Updating clears this book&apos;s saved audio.</p>
      </div>
      <div className="flex gap-2">
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => dismiss.mutate()}>Not now</Button>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => update.mutate()}>
          {update.isPending ? 'Updating…' : 'Update'}
        </Button>
      </div>
    </div>
  );
}
