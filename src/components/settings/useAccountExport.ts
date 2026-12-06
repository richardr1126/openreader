'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { subscribeOperationEvents } from '@/lib/client/api/operation-events';
import { ApiError, parseApiError } from '@/lib/client/api/http';

type AccountExportSnapshot = {
  artifactId: string;
  manifestHash: string;
  schemaVersion: number;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'ready';
  operationId: string | null;
  progress?: {
    phase?: 'assembling' | 'uploading';
    completedFiles?: number;
    plannedFiles?: number;
  } | null;
  downloadUrl: string | null;
};

export function useAccountExport() {
  const [isExporting, setIsExporting] = useState(false);
  const [pausedExport, setPausedExport] = useState<AccountExportSnapshot | null>(null);
  const sourceRef = useRef<(() => void) | null>(null);

  const closeSource = useCallback(() => {
    sourceRef.current?.();
    sourceRef.current = null;
  }, []);

  useEffect(() => closeSource, [closeSource]);

  const resolveExistingExport = useCallback(async (
    snapshot: Pick<AccountExportSnapshot, 'artifactId' | 'manifestHash' | 'schemaVersion'>,
  ) => {
    const response = await fetch('/api/user/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artifactId: snapshot.artifactId, manifestHash: snapshot.manifestHash, schemaVersion: snapshot.schemaVersion }),
    });
    if (!response.ok) {
      throw await parseApiError(response, 'Failed to resolve account export');
    }
    return await response.json() as AccountExportSnapshot;
  }, []);

  const downloadWhenReady = useCallback(async (snapshot: AccountExportSnapshot) => {
    const ready = snapshot.downloadUrl ? snapshot : await resolveExistingExport(snapshot);
    if (!ready.downloadUrl) {
      throw new Error('Account export finished without a download URL');
    }
    window.location.href = ready.downloadUrl;
  }, [resolveExistingExport]);

  const startExport = useCallback(async () => {
    if (isExporting) return;

    closeSource();
    setIsExporting(true);
    const toastId = toast.loading('Preparing account export...');

    try {
      let snapshot: AccountExportSnapshot;
      if (pausedExport) {
        snapshot = await resolveExistingExport(pausedExport);
      } else {
        const response = await fetch('/api/user/export', { method: 'POST' });
        if (!response.ok) throw await parseApiError(response, 'Failed to export account data');
        snapshot = await response.json() as AccountExportSnapshot;
      }
      if (snapshot.status === 'failed') {
        setPausedExport(null);
        throw new Error('Account export failed.');
      }
      if (snapshot.downloadUrl || snapshot.status === 'ready' || snapshot.status === 'succeeded') {
        await downloadWhenReady(snapshot);
        setPausedExport(null);
        toast.success('Account export ready.', { id: toastId });
        setIsExporting(false);
        return;
      }
      if (!snapshot.operationId) {
        setPausedExport(null);
        throw new Error(pausedExport ? 'This export is no longer available. Start a new export.' : 'Account export did not return a worker operation id.');
      }

      setPausedExport(null);
      const operationId = snapshot.operationId;
      const failExport = (error: unknown) => {
        closeSource();
        setIsExporting(false);
        toast.error(
          error instanceof Error ? error.message : 'Failed to monitor account export',
          { id: toastId },
        );
      };

      const finishExport = (ready: AccountExportSnapshot) => {
        closeSource();
        void downloadWhenReady(ready)
          .then(() => toast.success('Account export ready.', { id: toastId }))
          .catch(failExport)
          .finally(() => setIsExporting(false));
      };

      const stop = subscribeOperationEvents(`/api/user/export/event-ticket?opId=${encodeURIComponent(operationId)}`, {
        operationId,
        onSnapshot: (event, header) => {
          const { snapshot: update } = JSON.parse(event.data) as { snapshot: { progress?: AccountExportSnapshot['progress'] } };
          const progress = update.progress;
          if (progress?.plannedFiles && progress.plannedFiles > 0) {
            toast.loading(
              `Preparing account export (${progress.completedFiles ?? 0}/${progress.plannedFiles})...`,
              { id: toastId },
            );
          }
          if (header.status === 'failed') failExport(new Error('Account export failed.'));
          if (header.status === 'succeeded') finishExport(snapshot);
        },
        onError: () => {
          const pause = (pending: AccountExportSnapshot) => {
            if (sourceRef.current !== stop) return;
            closeSource();
            setPausedExport(pending);
            setIsExporting(false);
            toast.error('Lost the connection to export progress. Reconnect to the same export.', { id: toastId });
          };
          // One final status read covers a completed export whose event was lost.
          void resolveExistingExport(snapshot).then(
            refreshed => {
              if (sourceRef.current !== stop) return;
              if (refreshed.status === 'failed') failExport(new Error('Account export failed.'));
              else if (refreshed.downloadUrl || refreshed.status === 'succeeded' || refreshed.status === 'ready') finishExport(refreshed);
              else pause(refreshed);
            },
            () => pause(snapshot),
          );
        },
      });
      sourceRef.current = stop;
    } catch (error) {
      if (pausedExport && error instanceof ApiError && [400, 404, 410].includes(error.status)) setPausedExport(null);
      console.error('Failed to export account data:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to export account data', { id: toastId });
      setIsExporting(false);
    }
  }, [closeSource, downloadWhenReady, isExporting, pausedExport, resolveExistingExport]);

  return { isExporting, canResumeExport: pausedExport !== null, startExport };
}
