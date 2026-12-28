'use client';

import { useState } from 'react';
import toast from 'react-hot-toast';
import { Button, ConfirmDialog } from '@openreader/ui';
import { useRuntimeConfig } from '@/contexts/RuntimeConfigContext';
import { computeLocationPhrase } from '@/lib/shared/install-profile';
import { clearDocumentCache } from '@/lib/client/api/storage';
import { ApiError } from '@/lib/client/api/http';
import type { ReaderBootstrapProgress, ReaderBootstrapResult, ReaderCacheRepair } from '@/types/reader-bootstrap';
import styles from './ReaderLoader.module.css';

export function ReaderLoader({ progress }: { progress?: ReaderBootstrapProgress }) {
  const { computeLocation } = useRuntimeConfig();
  const totalPages = progress?.totalPages ?? 0;
  const pagesParsed = Math.min(totalPages, Math.max(0, progress?.pagesParsed ?? 0));
  const percent = totalPages > 0 ? Math.round((pagesParsed / totalPages) * 100) : null;
  const modelTotalBytes = Math.max(0, progress?.totalBytes ?? 0);
  const modelDownloadedBytes = Math.min(modelTotalBytes, Math.max(0, progress?.downloadedBytes ?? 0));
  const modelPercent = modelTotalBytes > 0 ? Math.round((modelDownloadedBytes / modelTotalBytes) * 100) : null;
  const displayedPercent = progress?.phase === 'downloading-model' ? modelPercent : percent;
  const title = progress?.phase === 'downloading-model'
    ? 'Preparing document model'
    : progress?.phase === 'merging'
    ? 'Finishing document structure'
    : progress
      ? 'Understanding document structure'
      : 'Opening document';
  const detail = progress?.phase === 'downloading-model'
    ? `Preparing PDF reading order ${computeLocationPhrase(computeLocation)}`
    : progress
    ? 'Finding the reading order across each page'
    : 'Preparing your reader and saved position';

  return (
    <div className={styles.root} data-testid="reader-loader">
      <div className={styles.ambient} aria-hidden />
      <div className={styles.content} role="status" aria-live="polite">
        <div className={styles.mark} data-parsing={progress ? 'true' : 'false'} aria-hidden>
          <div className={styles.sheet}>
            <span className={styles.fold} />
            <span className={styles.lineOne} />
            <span className={styles.lineTwo} />
            <span className={styles.lineThree} />
            <span className={styles.blockOne} />
            <span className={styles.blockTwo} />
            <span className={styles.cursor} />
            <span className={styles.scan} />
          </div>
        </div>

        <div className={styles.copy}>
          <p className={styles.eyebrow}>{progress ? 'PDF preparation' : 'Reader preparation'}</p>
          <h2>{title}</h2>
          <p>{detail}</p>
        </div>

        <div
          className={styles.progress}
          role="progressbar"
          aria-label={progress ? 'PDF structure progress' : title}
          aria-valuemin={progress && displayedPercent !== null ? 0 : undefined}
          aria-valuemax={progress && displayedPercent !== null ? 100 : undefined}
          aria-valuenow={progress ? displayedPercent ?? undefined : undefined}
        >
          {progress ? (
            <div className={styles.progressLabels}>
              <span>{progress.phase === 'downloading-model'
                ? 'Preparing model'
                : totalPages > 0 ? `Page ${pagesParsed} of ${totalPages}` : 'Preparing the first page'}</span>
              <span>{progress.phase === 'merging'
                ? 'Finishing structure'
                : (displayedPercent === null ? 'Starting' : `${displayedPercent}%`)}</span>
            </div>
          ) : null}
          <div className={styles.track} data-indeterminate={progress && displayedPercent !== null ? 'false' : 'true'}>
            <span style={progress && displayedPercent !== null ? { width: `${displayedPercent}%` } : undefined} />
          </div>
        </div>
      </div>
    </div>
  );
}

type CacheRepairTarget = ReaderCacheRepair & { documentId: string };

function ReaderCacheRepairButton({ target }: { target: CacheRepairTarget }) {
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const repairCache = async () => {
    if (clearing) return;
    setConfirmClear(false);
    setClearing(true);
    try {
      const { documentId, ...repair } = target;
      await clearDocumentCache(documentId, { repair });
      window.location.reload();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to clear the document cache.');
      // A stale repair or uncertain timeout needs a new reader snapshot, not
      // another destructive request from the failed snapshot.
      if (error instanceof ApiError && (error.status === 409 || error.status === 504)) {
        window.location.reload();
        return;
      }
      setClearing(false);
    }
  };
  return <>
    <Button type="button" variant="secondary" size="sm" disabled={clearing} onClick={() => setConfirmClear(true)}>
      {clearing ? 'Clearing…' : 'Clear document cache'}
    </Button>
    <ConfirmDialog isOpen={confirmClear} onClose={() => setConfirmClear(false)} onConfirm={() => void repairCache()}
      title="Clear document cache?" message="This deletes the document's generated audio, reading plan and audiobooks. They are rebuilt next time you play or export. Your document and reading position are kept."
      confirmText="Clear cache" isDangerous />
  </>;
}

export function ReaderError({
  error,
  onRetry,
  retrying = false,
  cacheRepair,
}: {
  error: Error;
  onRetry?: () => void;
  retrying?: boolean;
  cacheRepair?: CacheRepairTarget;
}) {
  return (
    <div className={styles.root}>
      <div className={styles.ambient} aria-hidden />
      <div className={styles.content} role="alert">
        <div className={styles.copy}>
          <p className={styles.eyebrow}>Preparation paused</p>
          <h2>This document is not ready yet</h2>
          <p>{error.message}</p>
        </div>
        {onRetry ? (
          <Button type="button" variant="secondary" size="sm" onClick={onRetry} disabled={retrying}>
            {retrying ? 'Trying again…' : 'Try again'}
          </Button>
        ) : null}
        {cacheRepair ? <ReaderCacheRepairButton target={cacheRepair} /> : null}
      </div>
    </div>
  );
}

/**
 * Non-blocking status for an open reader whose playback plan is being
 * re-prepared after a voice, speed, language, or segmentation change.
 */
export function ReaderReplanStatus({
  error,
  onRetry,
  cacheRepair,
}: {
  error: Extract<ReaderBootstrapResult, { status: 'error' }> | null;
  onRetry: () => void;
  cacheRepair?: CacheRepairTarget;
}) {
  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-40 flex justify-center px-4">
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-auto flex max-w-md items-center gap-2 rounded-full border border-line bg-background px-3 py-1.5 text-xs text-soft shadow-xs"
      >
        {error ? (
          <>
            <span>Couldn&apos;t update playback: {error.message}</span>
            {cacheRepair ? <ReaderCacheRepairButton target={cacheRepair} /> : error.retryable ? <Button type="button" variant="ghost" size="sm" onClick={onRetry}>
              Retry
            </Button> : null}
          </>
        ) : (
          <>
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" aria-hidden />
            <span>Updating playback for new settings…</span>
          </>
        )}
      </div>
    </div>
  );
}
