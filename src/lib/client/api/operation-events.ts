import { ApiError, requestJson } from '@/lib/client/api/http';
import type { OperationEventTicket } from '@/lib/shared/operation-events';

const MAX_FAILURES = 5;
const STABLE_CONNECTION_MS = 30_000;
type TicketSource = string | ((signal: AbortSignal) => Promise<OperationEventTicket | null>);

type SnapshotHeader = {
  opId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
};

/**
 * A reconnect gets a fresh capability through the short app request. The
 * cursor belongs to the authorized operation, never to the view or resource.
 */
export function subscribeOperationEvents(
  ticket: TicketSource,
  handlers: {
    operationId?: string;
    /** Only for callers that stop the subscription at their own deadline. */
    retryUntilStopped?: boolean;
    onSnapshot: (event: MessageEvent, snapshot: SnapshotHeader) => void;
    onReconnecting?: () => void;
    onError?: (error: unknown) => void;
  },
): () => void {
  const controller = new AbortController();
  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let operationId: string | undefined;
  let lastEventId = 0;
  let failures = 0;
  const stop = () => {
    controller.abort();
    clearTimeout(retry);
    source?.close();
    source = undefined;
  };
  const retryOrStop = (error: unknown) => {
    if (controller.signal.aborted) return;
    source?.close();
    source = undefined;
    failures += 1;
    if ((error instanceof ApiError && [400, 401, 403, 404, 409].includes(error.status))
      || (!handlers.retryUntilStopped && failures > MAX_FAILURES)) {
      stop();
      handlers.onError?.(error);
      return;
    }
    handlers.onReconnecting?.();
    retry = setTimeout(() => void connect(), Math.min(1_000 * 2 ** (failures - 1), 8_000));
  };
  async function connect() {
    try {
      const next = typeof ticket === 'string'
        ? await requestJson<OperationEventTicket>(ticket, { signal: controller.signal, cache: 'no-store' }, 'Could not authorize live progress')
        : await ticket(controller.signal);
      if (controller.signal.aborted) return;
      if (!next) { stop(); return; }
      if (!next.operationId || (handlers.operationId && handlers.operationId !== next.operationId)) {
        throw new ApiError('The worker operation changed.', 409);
      }
      if (operationId !== next.operationId) {
        operationId = next.operationId;
        lastEventId = 0;
        failures = 0;
      }
      const url = new URL(next.url);
      if (lastEventId > 0) url.searchParams.set('sinceEventId', String(lastEventId));
      const current = new EventSource(url.toString());
      source = current;
      let firstSnapshotAt: number | undefined;
      current.addEventListener('snapshot', event => {
        if (source !== current || controller.signal.aborted) return;
        const message = event as MessageEvent;
        let snapshot: SnapshotHeader;
        try {
          snapshot = JSON.parse(message.data)?.snapshot;
        } catch { return; }
        if (snapshot?.opId !== operationId
          || !['queued', 'running', 'succeeded', 'failed'].includes(snapshot?.status)) return;
        const cursor = Number(message.lastEventId);
        firstSnapshotAt ??= performance.now();
        // An immediate replay of the same snapshot is not new progress.
        if (Number.isSafeInteger(cursor) && cursor > lastEventId) {
          lastEventId = cursor;
          failures = 0;
        }
        // A completed operation won't emit more frames. Do not reconnect to it.
        if (snapshot.status === 'succeeded' || snapshot.status === 'failed') stop();
        handlers.onSnapshot(message, snapshot);
      });
      current.addEventListener('error', () => {
        if (source !== current) return;
        // Renew normally after a healthy stream reaches its worker lifetime.
        if (firstSnapshotAt !== undefined && performance.now() - firstSnapshotAt >= STABLE_CONNECTION_MS) {
          failures = 0;
        }
        retryOrStop(new Error('Lost connection to live progress.'));
      });
    } catch (error) {
      retryOrStop(error);
    }
  }
  void connect();
  return stop;
}
