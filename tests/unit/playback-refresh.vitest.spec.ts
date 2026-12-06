import { describe, expect, test, vi } from 'vitest';
import { createCoalescedPlaybackRefresh, createPlaybackTimelineLoader, createPlaybackOperationSubscription } from '@/lib/client/tts/playback-refresh';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('playback read-model delivery under network delay', () => {
  test('a changed cursor supersedes slow window metadata while retaining the overview', async () => {
    const pending = deferred<string>();
    const session = { timelineUrl: '/timeline' };
    const load = vi.fn((url: string, _signal: AbortSignal) => url.endsWith('limit=64')
      && url.includes('minOrdinal=0') ? pending.promise : Promise.resolve('new-read'));
    const apply = vi.fn();
    const loader = createPlaybackTimelineLoader({ load, apply, getRunId: () => 1, getSession: () => session });
    const oldWindow = loader.refresh('/timeline?minOrdinal=0&limit=64');
    await loader.refresh('/timeline?minOrdinal=8000&limit=64');
    expect(load.mock.calls[0][1].aborted).toBe(true);
    pending.resolve('old-window');
    await oldWindow;
    expect(apply).toHaveBeenCalledExactlyOnceWith('new-read');
  });

  test('a superseding refresh aborts its old read and immediately delivers the trailing cursor', async () => {
    const signals: AbortSignal[] = [];
    const load = vi.fn(async (signal: AbortSignal) => {
      signals.push(signal);
      if (signals.length === 1) await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const refresh = createCoalescedPlaybackRefresh(load);
    refresh.request();
    refresh.request({ supersede: true });
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    refresh.stop();
    expect(signals[1].aborted).toBe(true);
  });
  test('cursor readiness can arrive while an unrelated full overview is blocked', async () => {
    const slow = deferred<string>();
    const session = { timelineUrl: '/timeline' };
    const load = vi.fn((url: string, _signal: AbortSignal) => url === '/timeline' ? slow.promise : Promise.resolve('cursor-ready'));
    const apply = vi.fn();
    const loader = createPlaybackTimelineLoader({ load, apply, getRunId: () => 1, getSession: () => session });
    const overview = loader.refresh('/timeline');
    await expect(loader.refresh('/timeline?minOrdinal=8000&limit=64')).resolves.toBe('cursor-ready');
    expect(load.mock.calls[0][1].aborted).toBe(false);
    expect(apply).toHaveBeenCalledExactlyOnceWith('cursor-ready');
    loader.reset();
    expect(load.mock.calls[0][1].aborted).toBe(true);
    slow.resolve('late-overview');
    await overview;
    expect(apply).toHaveBeenCalledTimes(1);
  });
  test('follows refill operations once and ignores late events after replacement or pause', () => {
    const callbacks = new Map<string, (snapshot: string) => void>();
    const close = vi.fn();
    const subscribe = vi.fn((id: string, onSnapshot: (snapshot: string) => void) => {
      callbacks.set(id, onSnapshot);
      return close;
    });
    const onSnapshot = vi.fn();
    const events = createPlaybackOperationSubscription({ subscribe, onSnapshot });
    events.update('first');
    events.update('first');
    callbacks.get('first')!('initial timing');
    events.update('refill');
    callbacks.get('first')!('stale model download');
    callbacks.get('refill')!('new exact timing');
    events.stop();
    callbacks.get('refill')!('late after pause');
    events.update('after-stop');
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    expect(onSnapshot.mock.calls).toEqual([['initial timing', 'first'], ['new exact timing', 'refill']]);
  });

  test('reopens a disconnected operation once on the existing cursor lifecycle', () => {
    const resets: Array<() => void> = [];
    const subscribe = vi.fn((_id: string, _onSnapshot: (snapshot: string) => void, onError: () => void) => {
      resets.push(onError);
      return vi.fn();
    });
    const onError = vi.fn();
    const events = createPlaybackOperationSubscription({ subscribe, onError, onSnapshot: vi.fn() });
    events.update('same-operation');
    resets[0]();
    events.update('same-operation');
    resets[0]();
    expect(onError).toHaveBeenCalledTimes(1);
    resets[1]();
    events.update('same-operation');
    expect(onError).toHaveBeenCalledTimes(2);
    expect(subscribe).toHaveBeenCalledTimes(2);
    events.stop();
  });

  test('shares slow timeline reads and fetches exact timing on the next refresh', async () => {
    const slow = deferred<string>();
    const session = { timelineUrl: '/timeline' };
    const load = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValue('exact');
    const apply = vi.fn();
    const loader = createPlaybackTimelineLoader({ load, apply, getRunId: () => 1, getSession: () => session });
    const first = loader.refresh('/timeline');
    for (let i = 0; i < 20; i++) expect(loader.refresh('/timeline')).toBe(first);
    expect(load).toHaveBeenCalledTimes(1);
    slow.resolve('proportional');
    await first;
    await loader.refresh('/timeline');
    expect(apply.mock.calls.map(([value]) => value)).toEqual(['proportional', 'exact']);
  });

  test('cannot overwrite a new run with a late response, even if fetch ignores abort', async () => {
    const slow = deferred<string>();
    let runId = 1;
    const session = { timelineUrl: '/timeline' };
    const load = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValue('new-exact');
    const apply = vi.fn();
    const loader = createPlaybackTimelineLoader({ load, apply, getRunId: () => runId, getSession: () => session });
    const old = loader.refresh('/timeline');
    runId = 2;
    await loader.refresh('/timeline');
    expect(load.mock.calls[0][1].aborted).toBe(true);
    slow.resolve('old-proportional');
    await old;
    expect(apply.mock.calls.map(([value]) => value)).toEqual(['new-exact']);
  });

  test('reset prevents pending reads from restoring a cleared timeline', async () => {
    const slow = deferred<string>();
    const session = { timelineUrl: '/timeline' };
    const apply = vi.fn();
    const loader = createPlaybackTimelineLoader({
      load: () => slow.promise, apply, getRunId: () => 1, getSession: () => session,
    });
    const read = loader.refresh('/timeline');
    loader.reset();
    slow.resolve('stale');
    await read;
    expect(apply).not.toHaveBeenCalled();
  });

  test('does not reuse a request whose foreground subscription has already aborted', async () => {
    const slow = deferred<string>();
    const session = { timelineUrl: '/timeline' };
    const load = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValue('resumed');
    const apply = vi.fn();
    const loader = createPlaybackTimelineLoader({ load, apply, getRunId: () => 1, getSession: () => session });
    const controller = new AbortController();
    const old = loader.refresh('/timeline', controller.signal);
    controller.abort();
    await loader.refresh('/timeline');
    slow.resolve('aborted');
    await old;
    expect(apply.mock.calls.map(([value]) => value)).toEqual(['resumed']);
  });

  test('follows an unscoped timing-heal read with the foreground abortable refresh', async () => {
    const slow = deferred<string>();
    const foreground = deferred<string>();
    const session = { timelineUrl: '/timeline' };
    const load = vi.fn().mockReturnValueOnce(slow.promise).mockReturnValueOnce(foreground.promise);
    const apply = vi.fn();
    const loader = createPlaybackTimelineLoader({ load, apply, getRunId: () => 1, getSession: () => session });
    const timingHeal = loader.refresh('/timeline');
    const controller = new AbortController();
    const exact = loader.refresh('/timeline', controller.signal);
    expect(exact).not.toBe(timingHeal);
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0][1].aborted).toBe(false);
    slow.resolve('proportional');
    await timingHeal;
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    controller.abort();
    expect(load.mock.calls[1][1].aborted).toBe(true);
    foreground.resolve('exact');
    await exact;
    expect(apply.mock.calls.map(([value]) => value)).toEqual(['proportional']);
  });

  test('foreground stop cancels a trailing refresh before an unscoped read settles', async () => {
    const slow = deferred<string>();
    const session = { timelineUrl: '/timeline' };
    const load = vi.fn().mockReturnValue(slow.promise);
    const loader = createPlaybackTimelineLoader({
      load, apply: vi.fn(), getRunId: () => 1, getSession: () => session,
    });
    const timingHeal = loader.refresh('/timeline');
    const controller = new AbortController();
    const exact = loader.refresh('/timeline', controller.signal);
    controller.abort(new DOMException('Stopped', 'AbortError'));
    await expect(exact).rejects.toMatchObject({ name: 'AbortError' });
    slow.resolve('proportional');
    await timingHeal;
    expect(load).toHaveBeenCalledTimes(1);
  });

  test('coalesces SSE bursts but preserves a trailing exact-timing refresh', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const refresh = createCoalescedPlaybackRefresh(load);
    expect(refresh.isPending()).toBe(false);
    refresh.request();
    expect(refresh.isPending()).toBe(true);
    for (let i = 0; i < 20; i++) refresh.request();
    expect(load).toHaveBeenCalledTimes(1);
    first.resolve();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(refresh.isPending()).toBe(true);
    second.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(load).toHaveBeenCalledTimes(2);
    expect(refresh.isPending()).toBe(false);
    refresh.stop();
  });

  test('bounds fast SSE refreshes while preserving the latest trailing read', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const load = vi.fn(async () => undefined);
      const refresh = createCoalescedPlaybackRefresh(load, { minIntervalMs: 250 });
      refresh.request();
      await vi.advanceTimersByTimeAsync(0);
      expect(load).toHaveBeenCalledTimes(1);

      vi.setSystemTime(1_100);
      for (let i = 0; i < 20; i++) refresh.request();
      await vi.advanceTimersByTimeAsync(149);
      expect(load).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(load).toHaveBeenCalledTimes(2);
      refresh.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  test('stopping aborts the active refresh and discards queued events', async () => {
    const slow = deferred<void>();
    const load = vi.fn(() => slow.promise);
    const refresh = createCoalescedPlaybackRefresh(load);
    refresh.request();
    refresh.request();
    refresh.stop();
    expect((load.mock.calls[0] as unknown as [AbortSignal])[0].aborted).toBe(true);
    slow.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    refresh.request();
    expect(load).toHaveBeenCalledTimes(1);
  });
});
