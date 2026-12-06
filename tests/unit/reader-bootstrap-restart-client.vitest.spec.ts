import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { subscribeReaderBootstrap } from '@/lib/client/api/reader-bootstrap';

class MockEventSource extends EventTarget {
  static instances: MockEventSource[] = [];
  closed = false;
  constructor(readonly url: string) {
    super();
    MockEventSource.instances.push(this);
  }
  emit(snapshot: Record<string, unknown>, lastEventId = '') {
    this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify({ snapshot }), lastEventId }));
  }
  close() { this.closed = true; }
}

const pending = (operationId: string) => ({
  status: 'pending',
  eventTicket: {
    url: `https://worker.example/v1/operations/${operationId}/events?token=new`,
    expiresAt: 100_000,
    operationId,
  },
});

beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal('EventSource', MockEventSource);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('an explicit PDF reparse switches from direct parse progress to plan and completes through a short app read', async () => {
  const progress = { kind: 'pdf-parse', phase: 'queued', pagesParsed: 0, totalPages: 0 };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...pending('parse-op'), progress }, { status: 202 }))
    .mockResolvedValueOnce(Response.json(pending('plan-op'), { status: 202 }))
    .mockResolvedValueOnce(Response.json({ status: 'ready', payload: {} }));
  vi.stubGlobal('fetch', fetcher);

  const onSnapshot = vi.fn();
  const unsubscribe = subscribeReaderBootstrap('doc-1', onSnapshot);
  await vi.waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
  const [parse] = MockEventSource.instances;
  expect(fetcher).toHaveBeenCalledWith('/api/documents/doc-1/reader-bootstrap?watch=true',
    expect.objectContaining({ method: 'POST' }));
  expect(parse.url).toContain('https://worker.example/v1/operations/parse-op/events');
  parse.emit({ opId: 'parse-op', status: 'running', progress: { phase: 'infer', pagesParsed: 1, totalPages: 2 } }, '12');
  expect(onSnapshot).toHaveBeenLastCalledWith({ status: 'pending', progress: {
    kind: 'pdf-parse', phase: 'parsing', pagesParsed: 1, totalPages: 2,
  } });
  expect(fetcher).toHaveBeenCalledTimes(1);
  parse.emit({ opId: 'parse-op', status: 'succeeded' }, '13');
  await vi.waitFor(() => expect(MockEventSource.instances).toHaveLength(2));
  const plan = MockEventSource.instances[1];
  expect(parse.closed).toBe(true);
  expect(plan.url).toContain('/plan-op/events');
  expect(plan.url).not.toContain('sinceEventId');
  plan.emit({ opId: 'plan-op', status: 'succeeded' }, '2');
  await vi.waitFor(() => expect(onSnapshot).toHaveBeenLastCalledWith({ status: 'ready', payload: {} }));
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(plan.closed).toBe(true);
  unsubscribe();
});

test('reconnects on the worker with a fresh ticket and the last ID for this operation only', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async () => Response.json(pending('parse-op'), { status: 202 }));
  vi.stubGlobal('fetch', fetcher);
  const onSnapshot = vi.fn();
  const unsubscribe = subscribeReaderBootstrap('doc', onSnapshot);
  await vi.advanceTimersByTimeAsync(0);
  const first = MockEventSource.instances[0];
  first.emit({ opId: 'other', status: 'running' }, '90');
  first.emit({ opId: 'parse-op', status: 'running' }, '8');
  first.dispatchEvent(new Event('error'));
  await vi.advanceTimersByTimeAsync(1000);
  const second = MockEventSource.instances[1];
  expect(first.closed).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(new URL(second.url).searchParams.get('sinceEventId')).toBe('8');
  unsubscribe();
  expect(second.closed).toBe(true);
  await vi.advanceTimersByTimeAsync(100_000);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test('a terminal worker event cannot keep requesting an unchanged pending bootstrap', async () => {
  const fetcher = vi.fn(async () => Response.json(pending('parse-op'), { status: 202 }));
  vi.stubGlobal('fetch', fetcher);
  const onSnapshot = vi.fn();
  subscribeReaderBootstrap('doc', onSnapshot);
  await vi.waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
  MockEventSource.instances[0].emit({ opId: 'parse-op', status: 'succeeded' });
  await vi.waitFor(() => expect(onSnapshot).toHaveBeenLastCalledWith({
    status: 'error', message: 'Reader preparation could not advance.', retryable: true,
  }));
  expect(MockEventSource.instances).toHaveLength(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test('repeated unchanged snapshots do not keep an interrupted stream reconnecting forever', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async () => Response.json(pending('parse-op'), { status: 202 }));
  vi.stubGlobal('fetch', fetcher);
  const onSnapshot = vi.fn();
  const unsubscribe = subscribeReaderBootstrap('doc', onSnapshot);
  await vi.advanceTimersByTimeAsync(0);

  for (const [index, wait] of [1_000, 2_000, 4_000, 8_000, 8_000, 0].entries()) {
    const connection = MockEventSource.instances[index];
    connection.emit({ opId: 'parse-op', status: 'running' }, '8');
    connection.dispatchEvent(new Event('error'));
    expect(connection.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(wait);
  }
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fetcher).toHaveBeenCalledTimes(6);
  expect(onSnapshot.mock.lastCall?.[0]).toMatchObject({ status: 'error', retryable: true });
  unsubscribe();
});
