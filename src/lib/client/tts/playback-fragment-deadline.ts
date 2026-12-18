const PLAYBACK_FRAGMENT_TIMEOUT_MS = 30_000;

/** Bound the full operation, including response bodies and media readiness. */
export async function withPlaybackFragmentDeadline<T>(
  signal: AbortSignal,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const deadline = new AbortController();
  const combined = AbortSignal.any([signal, deadline.signal]);
  const timeout = setTimeout(() => deadline.abort(
    new DOMException('Timed out loading the playback fragment', 'TimeoutError'),
  ), PLAYBACK_FRAGMENT_TIMEOUT_MS);
  let onAbort: () => void = () => {};
  try {
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(combined.reason);
      combined.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([aborted, operation(combined)]);
  } finally {
    clearTimeout(timeout);
    combined.removeEventListener('abort', onAbort);
  }
}
