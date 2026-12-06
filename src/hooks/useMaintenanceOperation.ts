'use client';

import { ApiError } from '@/lib/client/api/http';
import { subscribeOperationEvents } from '@/lib/client/api/operation-events';
import { useEffect, useRef, useState } from 'react';
import type { ComputeOperation, ComputeOperationEvent, MaintenanceResult } from '@/lib/server/compute-worker/protocol';

export type MaintenanceOperation = ComputeOperation<MaintenanceResult>;
/** `expired`: the worker no longer has the operation. `disconnected`: the stream kept failing. */
export type MaintenanceUnavailableReason = 'expired' | 'disconnected';

/** Reconnect to durable snapshots; the worker continues when the panel closes. */
export function useMaintenanceOperation(opId: string | null, onSettled: (operation: MaintenanceOperation) => void, onUnavailable?: (reason: MaintenanceUnavailableReason) => void) {
  const [operation, setOperation] = useState<MaintenanceOperation | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const callback = useRef({ onSettled, onUnavailable });
  useEffect(() => { callback.current = { onSettled, onUnavailable }; });
  useEffect(() => {
    if (!opId) return;
    return subscribeOperationEvents(`/api/admin/maintenance/event-ticket?opId=${encodeURIComponent(opId)}`, {
      operationId: opId,
      onSnapshot: event => {
        const frame = JSON.parse(event.data) as ComputeOperationEvent<MaintenanceResult>;
        if (frame.snapshot.subject.kind !== 'maintenance') return;
        setOperation(frame.snapshot);
        setReconnecting(false);
        if (frame.snapshot.status === 'succeeded' || frame.snapshot.status === 'failed') {
          callback.current.onSettled(frame.snapshot);
        }
      },
      onReconnecting: () => setReconnecting(true),
      onError: error => {
        setReconnecting(false);
        callback.current.onUnavailable?.(error instanceof ApiError && error.status === 404 ? 'expired' : 'disconnected');
      },
    });
  }, [opId]);
  const current = operation?.opId === opId ? operation : null;
  const progress = current?.progress && 'completed' in current.progress ? current.progress : null;
  return { operation: current, progress, reconnecting };
}
