import { supportsFlacPlayback } from '@/lib/client/tts/flac-playback';
import { supportsNativeNarration } from '@/lib/client/tts/standalone-playback';
import { parseApiError } from '@/lib/client/api/http';
import { subscribeOperationEvents } from '@/lib/client/api/operation-events';
import type { OperationEventTicket } from '@/lib/shared/operation-events';
import type { ReaderBootstrapProgress, ReaderBootstrapResult } from '@/types/reader-bootstrap';

type WatchedBootstrap = ReaderBootstrapResult & { eventTicket?: OperationEventTicket };

async function fetchBootstrap(documentId: string, params: URLSearchParams, signal?: AbortSignal): Promise<WatchedBootstrap> {
  if (supportsFlacPlayback()) params.set('audio', 'flac');
  for (const format of ['wav', 'opus'] as const) if (supportsNativeNarration(format)) params.append('audio', format);
  const response = await fetch(
    `/api/documents/${encodeURIComponent(documentId)}/reader-bootstrap${params.size ? `?${params}` : ''}`,
    { method: 'POST', cache: 'no-store', signal },
  );
  if (response.status === 404) {
    return { status: 'error', message: 'Document not found.', retryable: false, notFound: true };
  }
  if (!response.ok) {
    const error = await parseApiError(response, 'Failed to prepare reader');
    const body = error.body as Partial<ReaderBootstrapResult> | null;
    if (body?.status === 'error' && typeof body.message === 'string') {
      return {
        status: 'error',
        message: body.message,
        retryable: body.retryable !== false,
        ...(body.code ? { code: body.code } : {}),
      };
    }
    throw error;
  }
  return (await response.json()) as WatchedBootstrap;
}

export function getReaderBootstrap(
  documentId: string,
  options?: { retryPdf?: boolean },
): Promise<ReaderBootstrapResult> {
  return fetchBootstrap(documentId, new URLSearchParams(options?.retryPdf ? { retry: 'true' } : {}));
}

type WorkerPdfProgress = {
  phase?: string;
  pagesParsed?: number;
  totalPages?: number;
  downloadedBytes?: number;
  totalBytes?: number;
};

function pdfProgress(status: 'running' | 'queued', progress?: WorkerPdfProgress): ReaderBootstrapProgress {
  const phase = status === 'queued' ? 'queued'
    : progress?.phase === 'download_model' ? 'downloading-model'
      : progress?.phase === 'merge' ? 'merging' : 'parsing';
  return {
    kind: 'pdf-parse', phase,
    pagesParsed: Math.max(0, Number(progress?.pagesParsed) || 0),
    totalPages: Math.max(0, Number(progress?.totalPages) || 0),
    ...(phase === 'downloading-model' ? {
      downloadedBytes: Math.max(0, Number(progress?.downloadedBytes) || 0),
      totalBytes: Math.max(0, Number(progress?.totalBytes) || 0),
    } : {}),
  };
}

/**
 * The worker keeps the long connection. Only an operation boundary or a
 * reconnect asks Next.js for fresh authorized reader state.
 */
export function subscribeReaderBootstrap(
  documentId: string,
  onSnapshot: (result: ReaderBootstrapResult) => void,
): () => void {
  const params = new URLSearchParams({ watch: 'true' });
  let release: (() => void) | undefined;
  let closed = false;
  let followingPdf = false;
  const completed = new Set<string>();
  const fail = (message: string) => {
    closed = true;
    onSnapshot({ status: 'error', message, retryable: true });
  };

  function nextOperation() {
    if (closed) return;
    release = subscribeOperationEvents(async signal => {
      const { eventTicket, ...result } = await fetchBootstrap(documentId, params, signal);
      if (signal.aborted || closed) return null;
      if (result.status !== 'pending') {
        closed = true;
        onSnapshot(result);
        return null;
      }
      if (!eventTicket || completed.has(eventTicket.operationId)) {
        fail('Reader preparation could not advance.');
        return null;
      }
      followingPdf = result.progress?.kind === 'pdf-parse';
      onSnapshot(result);
      return eventTicket;
    }, {
      onSnapshot: (event, snapshot) => {
        if (snapshot.status === 'queued' || snapshot.status === 'running') {
          if (!followingPdf) return;
          const { snapshot: update } = JSON.parse(event.data) as { snapshot: { progress?: WorkerPdfProgress } };
          onSnapshot({ status: 'pending', progress: pdfProgress(snapshot.status, update.progress) });
          return;
        }
        completed.add(snapshot.opId);
        nextOperation();
      },
      onError: () => fail('Lost connection while preparing the reader.'),
    });
  }
  nextOperation();
  return () => { closed = true; release?.(); };
}
