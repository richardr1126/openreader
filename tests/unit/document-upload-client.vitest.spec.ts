import { afterEach, describe, expect, test, vi } from 'vitest';

import { DocumentConversionPendingError, uploadDocumentSources } from '@/lib/client/api/documents';

describe('document upload client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test('waits for DOCX conversion SSE before registering the converted PDF', async () => {
    const eventUrls: string[] = [];
    const closedSources: Array<{ closed: boolean }> = [];
    const progressEvents: Array<Record<string, unknown>> = [];
    class MockEventSource {
      static readonly CLOSED = 2;
      readonly state = { closed: false };

      constructor(url: string | URL) {
        eventUrls.push(String(url));
        closedSources.push(this.state);
      }

      addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (type !== 'snapshot') return;
        queueMicrotask(() => {
          const runningEvent = new MessageEvent('snapshot', {
            data: JSON.stringify({
              eventId: 1,
              snapshot: {
                opId: 'op-1',
                status: 'running',
                progress: { phase: 'converting' },
              },
            }),
          });
          const succeededEvent = new MessageEvent('snapshot', {
            data: JSON.stringify({
              eventId: 2,
              snapshot: { opId: 'op-1', status: 'succeeded' },
            }),
          });
          if (typeof listener === 'function') {
            listener(runningEvent);
            listener(succeededEvent);
          } else {
            listener.handleEvent(runningEvent);
            listener.handleEvent(succeededEvent);
          }
        });
      }

      close() {
        this.state.closed = true;
      }
    }

    const id = '123e4567-e89b-12d3-a456-426614174000';
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/uploads') return Response.json({ id, url: 'https://uploads.example/sample.docx', headers: {} });
      if (url === 'https://uploads.example/sample.docx' && init?.method === 'PUT') return new Response(null, { status: 200 });
      if (url === '/api/v1/documents') return Response.json({ id, status: 'processing', statusUrl: `/api/v1/uploads/${id}`,
        eventTicketUrl: `/api/v1/uploads/${id}/event-ticket?opId=op-1`, operationId: 'op-1', document: null }, { status: 202 });
      if (url === `/api/v1/uploads/${id}/event-ticket?opId=op-1`) return Response.json({
        operationId: 'op-1', url: 'https://worker.example/v1/operations/op-1/events?token=ticket', expiresAt: Date.now() + 60_000,
      });
      if (url === `/api/v1/uploads/${id}`) return Response.json({ id, status: 'ready', document: {
        id: 'a'.repeat(64), name: 'sample.pdf', type: 'pdf', size: 42, lastModified: 1, scope: 'user',
      } });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', MockEventSource);

    await expect(uploadDocumentSources([{
      name: 'sample.docx',
      type: 'docx',
      size: 3,
      lastModified: 1,
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      body: new Uint8Array([1, 2, 3]),
    }], {
      folderId: 'reading-list',
      onProgress: (event) => progressEvents.push(event),
    })).resolves.toEqual([expect.objectContaining({
      id: 'a'.repeat(64),
      name: 'sample.pdf',
      type: 'pdf',
    })]);

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(eventUrls).toEqual([
      'https://worker.example/v1/operations/op-1/events?token=ticket',
    ]);
    const finalizationBodies = fetchMock.mock.calls
      .filter(([candidate]) => String(candidate) === '/api/v1/documents')
      .map(([, init]) => JSON.parse(String(init?.body)) as { folderId?: string });
    expect(finalizationBodies).toEqual([
      { folderId: 'reading-list', source: { type: 'upload', uploadId: id } },
    ]);
    expect(closedSources).toEqual([{ closed: true }]);
    expect(progressEvents).toContainEqual({
      phase: 'processing',
      sourceIndex: 0,
      operationStatus: 'running',
      workerPhase: 'converting',
    });
  });

  test.each([
    { mode: 'initial ticket is denied', renew: false, unavailable: false },
    { mode: 'renewal is denied after a disconnect', renew: true, unavailable: false },
    { mode: 'renewal and the final status read both fail', renew: true, unavailable: true },
  ])('reads conversion status once when $mode', async ({ renew, unavailable }) => {
    vi.useFakeTimers();
    const streams: EventTarget[] = [];
    class MockEventSource extends EventTarget {
      constructor() { super(); streams.push(this); }
      close() {}
    }
    vi.stubGlobal('EventSource', MockEventSource);
    const id = '123e4567-e89b-12d3-a456-426614174000';
    const statusUrl = `/api/v1/uploads/${id}`;
    const receipt = { id, status: 'processing', statusUrl, eventTicketUrl: `${statusUrl}/event-ticket?opId=op-1`,
      operationId: 'op-1', document: null };
    let tickets = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/uploads') return Response.json({ id, url: 'https://uploads.example/sample.docx', headers: {} });
      if (init?.method === 'PUT') return new Response(null, { status: 200 });
      if (url === '/api/v1/documents') return Response.json(receipt, { status: 202 });
      if (url === receipt.eventTicketUrl) {
        tickets += 1;
        if (renew && tickets === 1) return Response.json({
          operationId: 'op-1', url: 'https://worker.example/v1/operations/op-1/events?token=ticket', expiresAt: Date.now() + 60_000,
        });
        return Response.json({ error: 'Operation no longer available' }, { status: 404 });
      }
      if (url === statusUrl && unavailable) return Response.json({ error: 'Unavailable' }, { status: 503 });
      if (url === statusUrl) return Response.json({ id, status: 'failed', error: 'Conversion failed.', document: null });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetcher);
    const result = uploadDocumentSources([{
      name: 'sample.docx', type: 'docx', size: 3, lastModified: 1,
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      body: new Uint8Array([1, 2, 3]),
    }]);
    const error = result.catch(reason => reason as unknown);
    await vi.advanceTimersByTimeAsync(0);
    if (renew) {
      expect(streams).toHaveLength(1);
      streams[0].dispatchEvent(new Event('error'));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    if (unavailable) {
      expect(await error).toBeInstanceOf(DocumentConversionPendingError);
      expect(await error).toMatchObject({ uploads: [receipt] });
    } else {
      expect(await error).toMatchObject({ message: 'Conversion failed.' });
    }
    expect(fetcher.mock.calls.filter(([url]) => url === statusUrl)).toHaveLength(1);
    expect(tickets).toBe(renew ? 2 : 1);
  });

  test('reconnects the same conversion beyond the generic retry budget without another upload', async () => {
    vi.useFakeTimers();
    const events: EventTarget[] = [];
    class MockEventSource extends EventTarget {
      constructor() { super(); events.push(this); }
      close() {}
    }
    const id = '123e4567-e89b-12d3-a456-426614174000';
    const statusUrl = `/api/v1/uploads/${id}`;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/uploads') return Response.json({ id, url: 'https://uploads.example/sample.docx', headers: {} });
      if (init?.method === 'PUT') return new Response(null, { status: 200 });
      if (url === '/api/v1/documents') return Response.json({ id, status: 'processing', statusUrl,
        eventTicketUrl: `${statusUrl}/event-ticket?opId=op-1`, operationId: 'op-1', document: null }, { status: 202 });
      if (url.includes('/event-ticket?')) return Response.json({
        operationId: 'op-1', url: 'https://worker.example/v1/operations/op-1/events?token=ticket', expiresAt: Date.now() + 60_000,
      });
      if (url === statusUrl) return Response.json({ id, status: 'ready', document: { name: 'converted.pdf' } });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetcher);
    vi.stubGlobal('EventSource', MockEventSource);
    const result = uploadDocumentSources([{
      name: 'sample.docx', type: 'docx', size: 3, lastModified: 1,
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      body: new Uint8Array([1, 2, 3]),
    }]);
    const assertion = expect(result).resolves.toEqual([{ name: 'converted.pdf' }]);
    await vi.advanceTimersByTimeAsync(0);
    for (const [index, delay] of [1_000, 2_000, 4_000, 8_000, 8_000, 8_000].entries()) {
      events[index].dispatchEvent(new Event('error'));
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(fetcher.mock.calls.filter(([url]) => url === statusUrl)).toHaveLength(0);
    events[6].dispatchEvent(new MessageEvent('snapshot', {
      data: JSON.stringify({ snapshot: { opId: 'op-1', status: 'succeeded' } }),
    }));
    await assertion;
    expect(fetcher.mock.calls.filter(([url]) => url === statusUrl)).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([url]) => url === '/api/v1/uploads')).toHaveLength(1);
  });

  test('reports byte-level storage transfer progress through XMLHttpRequest', async () => {
    const progressEvents: Array<Record<string, unknown>> = [];
    const requestHeaders: Record<string, string> = {};

    class MockXmlHttpRequest {
      status = 200;
      upload: { onprogress: ((event: { loaded: number }) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open(method: string, url: string) {
        expect({ method, url }).toEqual({ method: 'PUT', url: 'https://uploads.example/notes.md' });
      }

      setRequestHeader(name: string, value: string) {
        requestHeaders[name] = value;
      }

      send() {
        queueMicrotask(() => {
          this.upload.onprogress?.({ loaded: 2 });
          this.onload?.();
        });
      }

      abort() {
        this.onabort?.();
      }
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/v1/uploads') return Response.json({ id: '123e4567-e89b-12d3-a456-426614174000',
        url: 'https://uploads.example/notes.md', headers: { 'x-upload-token': 'signed' } });
      if (url === '/api/v1/documents') return Response.json({ id: 'b'.repeat(64), name: 'notes.md', type: 'html', size: 4, lastModified: 1, scope: 'user' }, { status: 201 });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('XMLHttpRequest', MockXmlHttpRequest);

    await uploadDocumentSources([{
      name: 'notes.md',
      type: 'html',
      size: 4,
      lastModified: 1,
      contentType: 'text/markdown',
      body: new Uint8Array([1, 2, 3, 4]),
    }], {
      onProgress: (event) => progressEvents.push(event),
    });

    expect(requestHeaders).toEqual({ 'x-upload-token': 'signed' });
    expect(progressEvents).toEqual([
      { phase: 'preparing' },
      { phase: 'transferring', sourceIndex: 0, loadedBytes: 0, totalBytes: 4 },
      { phase: 'transferring', sourceIndex: 0, loadedBytes: 2, totalBytes: 4 },
      { phase: 'transferring', sourceIndex: 0, loadedBytes: 4, totalBytes: 4 },
      { phase: 'finalizing' },
      { phase: 'source-complete', sourceIndex: 0 },
      { phase: 'complete' },
    ]);
  });
});
