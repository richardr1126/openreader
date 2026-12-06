/** Read-only live invalidations from the worker. The public API rechecks
 * sharing only when the panel opens, reconnects, or something changed. */
export function watchReaderState(getTicket, onChange) {
  let stopped = false;
  let source;
  let retry;
  let failures = 0;
  const reconnect = () => {
    const previous = source;
    source = null;
    previous?.close();
    if (stopped) return;
    if (++failures > 5) return; // Manual refresh remains available when offline.
    retry = setTimeout(connect, Math.min(1000 * 2 ** (failures - 1), 8000));
  };
  async function connect() {
    try {
      const ticket = await getTicket();
      if (stopped) return;
      const url = new URL(ticket?.url);
      const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (!(url.protocol === 'https:' || (isLoopback && url.protocol === 'http:'))
        || url.username || url.password || url.pathname !== '/v1/reader-state/stream') return;
      const next = new EventSource(url);
      source = next;
      let opened = 0;
      next.onopen = () => {
        if (source !== next || stopped) return;
        if (opened === 0) onChange(); // Close the gap before the stream was ready.
        opened = Date.now();
      };
      next.addEventListener('changed', () => { if (!stopped && source === next) onChange(); });
      next.onerror = () => {
        if (source !== next) return;
        if (opened && Date.now() - opened > 30_000) failures = 0;
        reconnect();
      };
    } catch (error) {
      if (![401, 403, 404].includes(error?.status)) reconnect();
    }
  }
  void connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    source?.close();
    source = null;
  };
}
