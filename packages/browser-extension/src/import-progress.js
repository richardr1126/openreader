const receiptId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function importReceiptPath(id) {
  if (typeof id !== 'string' || !receiptId.test(id)) throw new Error('OpenReader returned an invalid import receipt.');
  return '/uploads/' + id;
}

export function importEventTicketPath(id, operationId) {
  if (typeof operationId !== 'string' || !receiptId.test(operationId)) throw new Error('OpenReader returned an invalid import operation.');
  return importReceiptPath(id) + '/event-ticket?opId=' + encodeURIComponent(operationId);
}

/** Never pass bearer credentials or follow a server-supplied API path. The
 * signed ticket opens only this operation's read-only worker stream. */
export function checkedImportTicket(operationId, ticket) {
  const url = new URL(ticket?.url);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (ticket?.operationId !== operationId || url.username || url.password || url.hash ||
      !(url.protocol === 'https:' || (loopback && url.protocol === 'http:')) ||
      url.pathname !== '/v1/operations/' + encodeURIComponent(operationId) + '/events') {
    throw new Error('OpenReader returned an invalid worker event ticket.');
  }
  return ticket;
}

export function finishImport(receipt, { readStatus, readTicket, subscribe, signal, timeoutMs = 5 * 60_000 }) {
  function terminal(status) {
    if (status?.status === 'ready' && status.document?.id) return status.document;
    if (status?.status === 'failed') throw new Error(status.error || 'OpenReader couldn’t finish importing this document.');
    return null;
  }
  return (async () => {
    if (signal?.aborted) throw signal.reason;
    const direct = terminal(receipt);
    if (direct) return direct;
    const { id, operationId } = receipt;
    importReceiptPath(id);
    if (!operationId) throw new Error('The import hasn’t started yet. Check its status to continue.');
    importEventTicketPath(id, operationId);
    return new Promise((resolve, reject) => {
      let stop;
      let settled = false;
      let finishing = false;
      function disconnect() { const disconnectStream = stop; stop = undefined; disconnectStream?.(); }
      function cleanup() {
        clearTimeout(deadline);
        signal?.removeEventListener('abort', cancel);
        disconnect();
      }
      function cancel() { settled = true; cleanup(); reject(signal.reason); }
      async function finish() {
        if (settled || finishing) return;
        finishing = true;
        clearTimeout(deadline);
        disconnect();
        try {
          const result = terminal(await readStatus(id));
          if (settled) return; // A popup close during the final read must stay cancelled.
          if (!result) throw new Error('The import is still processing. Check its status to reconnect without submitting it again.');
          resolve(result);
        } catch (error) { if (!settled) reject(error); }
        finally { settled = true; cleanup(); }
      }
      const deadline = setTimeout(() => void finish(), timeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        stop = subscribe(async () => checkedImportTicket(operationId, await readTicket(id, operationId)), {
          operationId,
          onSnapshot: (_, snapshot) => {
            if (snapshot.status === 'succeeded' || snapshot.status === 'failed') void finish();
          },
          onError: finish,
        });
        if (settled || finishing) disconnect();
      } catch { void finish(); }
    });
  })();
}
