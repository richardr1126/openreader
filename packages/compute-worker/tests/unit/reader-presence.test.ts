import Fastify from 'fastify';
import { NoRespondersError, TimeoutError, type NatsConnection } from '@nats-io/transport-node';
import { createReaderCommandsToken, createReaderStateToken, createTtsPlaybackToken } from '@openreader/tts/playback-token';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { READER_STREAM_LIFETIME_MS, registerReaderPresenceRoutes } from '../../src/api/routes/reader-presence';
import type { ComputeWorkerRouteContext } from '../../src/api/route-context';
import { createReaderPresenceStore, type ReaderAnswer, type ReaderCommand, type ReaderPresenceStore, type ReaderStreamHandlers } from '../../src/reader/presence';

const USER = 'a'.repeat(64);
const SECRET = 'playback-secret';
const streamUrl = (claims: { userKey?: string; readerId?: string; exp?: number } = {}, secret = SECRET) =>
  `/v1/reader-commands/stream?token=${createReaderCommandsToken({ userKey: USER, readerId: 'reader-one', exp: Date.now() + 60_000, ...claims }, secret)}`;

type Message = { json: () => unknown; string: () => string; headers?: { code: number }; respond: (data: string) => void };
type Subscriber = { subject: string; queue?: string; push: (message: Message) => void };

/** Core NATS in memory: subjects, queue groups, replies and no-responders. Each `connection` is one worker's. */
function fakeNats() {
  const subscribers = new Set<Subscriber>();
  const deliver = (subject: string, data: string, reply?: string, code?: number): number => {
    const queues = new Set<string>();
    const targets = [...subscribers].filter(({ subject: own, queue }) => {
      if (own !== subject || (queue && queues.has(queue))) return false;
      if (queue) queues.add(queue);
      return true;
    });
    for (const target of targets) {
      queueMicrotask(() => target.push({ json: () => JSON.parse(data) as unknown, string: () => data,
        ...(code ? { headers: { code } } : {}), respond: (answer) => { if (reply) deliver(reply, answer); } }));
    }
    return targets.length;
  };
  const connection = (faults: { flush?: () => Promise<void>; refuse?: string } = {}) => {
    const nc = {
      subscribe: (subject: string, options: { queue?: string; max?: number; callback?: (error: Error | null, message: Message) => void } = {}) => {
        const pending: Message[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        let received = 0;
        let resolveClosed!: () => void;
        const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
        const unsubscribe = () => { done = true; subscribers.delete(subscriber); resolveClosed(); wake?.(); };
        const subscriber: Subscriber = { subject, queue: options.queue, push: (message) => {
          if (done) return;
          if (options.callback) options.callback(null, message);
          else pending.push(message);
          received += 1;
          wake?.();
        } };
        subscribers.add(subscriber);
        // As the client does when the server denies a subscription.
        if (faults.refuse && subject.endsWith(faults.refuse)) {
          options.callback?.(new Error('refused'), {} as Message);
          unsubscribe();
        }
        return { unsubscribe, closed, isClosed: () => done, async *[Symbol.asyncIterator]() {
          while (!done || pending.length > 0) {
            const next = pending.shift();
            if (!next) await new Promise<void>((resolve) => { wake = resolve; });
            else {
              yield next;
              if (options.max && received >= options.max) unsubscribe();
            }
          }
        } };
      },
      publish: (subject: string, data = '', options: { reply?: string } = {}) => {
        if (deliver(subject, data, options.reply) === 0 && options.reply) deliver(options.reply, '', undefined, 503);
      },
      flush: faults.flush ?? (async () => undefined),
      request: (subject: string, data: string, { timeout }: { timeout: number }) => new Promise((resolve, reject) => {
        const inbox = `_INBOX.${Math.random()}`;
        const timer = setTimeout(() => { subscribers.delete(subscriber); reject(new TimeoutError()); }, timeout);
        const subscriber: Subscriber = { subject: inbox, push: (message) => {
          clearTimeout(timer);
          subscribers.delete(subscriber);
          resolve(message);
        } };
        subscribers.add(subscriber);
        if (deliver(subject, data, inbox) > 0) return;
        clearTimeout(timer);
        subscribers.delete(subscriber);
        reject(new NoRespondersError(subject));
      }),
    };
    return nc as unknown as NatsConnection;
  };
  return { connection, open: () => subscribers.size };
}

const worker = (nats: ReturnType<typeof fakeNats>, now = () => 42) => {
  const nc = nats.connection();
  return createReaderPresenceStore({ connection: async () => nc, now });
};

const state = (overrides: Partial<NonNullable<ReaderAnswer['state']>> = {}): NonNullable<ReaderAnswer['state']> => ({
  documentId: 'doc-1', readerType: 'epub', segmentKey: 'seg-1', segmentOrdinal: 3, page: null,
  sentence: 'It was a dark and stormy night.', selection: null, playback: 'paused', idleMs: 0, ...overrides,
});

/** An open tab whose stream is on `store`; its replies go through `via`, which may be another worker. */
async function openTab(store: ReaderPresenceStore, readerId: string, answer: ReaderAnswer['state'] | 'asleep', options: {
  via?: ReaderPresenceStore; onCommand?: ReaderStreamHandlers['onCommand']; onApproval?: ReaderStreamHandlers['onApproval'];
} = {}) {
  const asked: string[] = [];
  const subscription = await store.subscribe(USER, readerId, {
    onQuery: async ({ id }) => {
      asked.push(id);
      if (answer !== 'asleep') setTimeout(() => void (options.via ?? store).answer(USER, id, { readerId, state: answer }), 5);
      return true;
    },
    onCommand: options.onCommand ?? (async () => true),
    onApproval: options.onApproval ?? (async () => true),
    onAnswered: () => undefined,
  });
  return { asked, close: subscription.unsubscribe };
}

describe('asking the open tabs', () => {
  test('with no tab open, the answer is none, without waiting for one', async () => {
    const started = Date.now();
    await expect(worker(fakeNats()).read(USER)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test('reads a tab whose stream and reply are on other workers', async () => {
    const nats = fakeNats();
    const tab = await openTab(worker(nats), 'reader-one', state({ idleMs: 5 }), { via: worker(nats) });
    const { idleMs: _idle, ...shown } = state();
    await expect(worker(nats).read(USER)).resolves.toEqual({ ...shown, readerId: 'reader-one', updatedAt: 42 });
    tab.close();
    await expect(worker(nats).read(USER)).resolves.toBeNull();
  });

  test('the tab the user is in wins over one they left, whichever answers first', async () => {
    const nats = fakeNats();
    await openTab(worker(nats), 'reader-old', state({ documentId: 'doc-old', idleMs: 60_000 }));
    await openTab(worker(nats), 'reader-new', state({ documentId: 'doc-new' }));
    await openTab(worker(nats), 'reader-private', null);
    await expect(worker(nats).read(USER)).resolves.toMatchObject({ readerId: 'reader-new', documentId: 'doc-new' });
  });

  test('a playing tab wins a tie', async () => {
    const nats = fakeNats();
    await openTab(worker(nats), 'reader-one', state());
    await openTab(worker(nats), 'reader-two', state({ playback: 'playing' }));
    await expect(worker(nats).read(USER)).resolves.toMatchObject({ readerId: 'reader-two' });
  });

  test('a tab that shares nothing ends the wait without being read', async () => {
    const nats = fakeNats();
    await openTab(worker(nats), 'reader-one', null);
    const started = Date.now();
    await expect(worker(nats).read(USER)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  test('a sleeping tab is not waited for past the deadline, and the others are still read', async () => {
    const nats = fakeNats();
    await openTab(worker(nats), 'reader-asleep', 'asleep');
    await openTab(worker(nats), 'reader-one', state());
    await expect(worker(nats).read(USER)).resolves.toMatchObject({ readerId: 'reader-one' });
  });

  test('a broker that stops answering does not hold the question past its deadline', async () => {
    const nats = fakeNats();
    await openTab(worker(nats), 'reader-asleep', 'asleep');
    const nc = nats.connection({ flush: () => new Promise(() => undefined) });
    const open = nats.open();
    await expect(createReaderPresenceStore({ connection: async () => nc }).read(USER)).resolves.toBeNull();
    expect(nats.open()).toBe(open);
  });

  test.each([
    ['the connection drops', { flush: async () => { throw new Error('dropped'); } }],
    ['NATS refuses a subscription', { refuse: '.queries' }],
  ])('a stream leaves nothing subscribed when %s', async (_reason, faults) => {
    const nats = fakeNats();
    const nc = nats.connection(faults);
    await expect(openTab(createReaderPresenceStore({ connection: async () => nc }), 'reader-one', state())).rejects.toThrow();
    expect(nats.open()).toBe(0);
  });

  test('a question NATS refuses is an error, not a user with no tab open', async () => {
    const nats = fakeNats();
    await openTab(worker(nats), 'reader-one', state());
    const nc = nats.connection({ refuse: '.received' });
    await expect(createReaderPresenceStore({ connection: async () => nc }).read(USER)).rejects.toThrow('refused');
  });

  test('a reconnecting tab is asked once while its old stream overlaps', async () => {
    const nats = fakeNats();
    const old = await openTab(worker(nats), 'reader-one', state());
    const next = await openTab(worker(nats), 'reader-one', state());
    await worker(nats).read(USER);
    expect(old.asked.length + next.asked.length).toBe(1);
  });
});

describe('commands', () => {
  const pause: ReaderCommand = { id: 'command-1', type: 'pause', documentId: 'doc-1' };

  test('a command to a view that is not open fails', async () => {
    await expect(worker(fakeNats()).command(USER, 'reader-one', pause)).rejects.toThrow('No reader is open');
  });

  test('a command reaches only its view and returns the outcome reported through another worker', async () => {
    const nats = fakeNats();
    const other = worker(nats);
    const got: string[] = [];
    await openTab(worker(nats), 'reader-one', state(), { onCommand: async (command) => {
      got.push(command.id);
      setTimeout(() => void other.outcome(USER, command.id, 'needs_user_gesture'), 0);
      return true;
    } });
    await openTab(worker(nats), 'reader-two', state(), { onCommand: async () => { got.push('wrong view'); return true; } });
    await expect(worker(nats).command(USER, 'reader-one', pause)).resolves.toEqual({ readerId: 'reader-one', outcome: 'needs_user_gesture' });
    expect(got).toEqual(['command-1']);
  });

  test('a view that cannot take a command is treated as not open', async () => {
    const nats = fakeNats();
    await openTab(worker(nats), 'reader-one', state(), { onCommand: async () => false });
    await expect(worker(nats).command(USER, 'reader-one', pause)).rejects.toThrow('No reader is open');
  });
});

describe('reader sharing approval', () => {
  const approval = { id: 'approval-1', appName: 'Reading agent' };

  test('with no page open, nobody is asked and nothing waits', async () => {
    await expect(worker(fakeNats()).askApproval(USER, approval)).resolves.toEqual({ delivered: false, answered: false });
  });

  test('a page that cannot show the question does not outvote one that can, and any answer ends the wait', async () => {
    const nats = fakeNats();
    const answering = worker(nats);
    await openTab(worker(nats), 'reader-one', null, { onApproval: async () => false });
    await openTab(worker(nats), 'reader-two', null, { onApproval: async () => {
      setTimeout(() => void answering.answered(USER), 10);
      return true;
    } });
    await expect(worker(nats).askApproval(USER, approval)).resolves.toEqual({ delivered: true, answered: true });
  });

  test('stops waiting when the user does not answer in time', async () => {
    const nats = fakeNats();
    await openTab(worker(nats), 'reader-one', null);
    await expect(worker(nats).askApproval(USER, approval, 10)).resolves.toEqual({ delivered: true, answered: false });
  });
});

describe('reader presence routes', () => {
  const apps: ReturnType<typeof Fastify>[] = [];
  let controller: AbortController;
  beforeEach(() => {
    controller = new AbortController();
    vi.stubEnv('TTS_PLAYBACK_TOKEN_SECRET', SECRET);
  });
  afterEach(async () => {
    // An assertion may fail with a stream still open, which would hold up closing.
    controller.abort();
    await Promise.all(apps.splice(0).map((app) => app.close()));
    vi.unstubAllEnvs();
  });

  const build = (store: ReaderPresenceStore, track: Parameters<typeof registerReaderPresenceRoutes>[2] = () => true) => {
    const app = Fastify();
    apps.push(app);
    const activity: string[] = [];
    registerReaderPresenceRoutes({
      app,
      releaseHttp: () => undefined,
      onActiveSseChanged: (change: number) => { activity.push(`sse ${change}`); },
      markActivity: (reason: string) => { activity.push(reason); },
    } as unknown as ComputeWorkerRouteContext, store, track);
    return { app, activity };
  };

  test('streams a payload-free change only to the matching account with a reader-state observer ticket', async () => {
    const { app } = build(worker(fakeNats()));
    const token = (role: 'publish' | 'observe', userKey = USER) =>
      createReaderStateToken({ userKey, role, exp: Date.now() + 60_000 }, SECRET);
    const publish = (value: string) => app.inject({ method: 'POST', url: `/v1/reader-state/changed?token=${value}` });
    await expect(publish(token('observe'))).resolves.toMatchObject({ statusCode: 403 });
    await expect(app.inject({ method: 'GET', url: `/v1/reader-state/stream?token=${token('publish')}` }))
      .resolves.toMatchObject({ statusCode: 403 });
    await expect(app.inject({ method: 'GET', url: `/v1/reader-state/stream?${streamUrl().split('?')[1]}` }))
      .resolves.toMatchObject({ statusCode: 403 });
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const stream = await fetch(`${base}/v1/reader-state/stream?token=${token('observe')}`, { signal: controller.signal });
    expect(stream.headers.get('access-control-allow-origin')).toBe('*');
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toBe(': ready\n\n');
    let received = false;
    const event = reader.read().then(value => { received = true; return value; });
    await expect(publish(token('publish', 'b'.repeat(64)))).resolves.toMatchObject({ statusCode: 204 });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(received).toBe(false);
    await expect(publish(token('publish'))).resolves.toMatchObject({ statusCode: 204 });
    expect((await event).value).toBe('event: changed\ndata: {}\n\n');
    await reader.cancel();
  });

  test('registers the reader-state observer for event-stream shutdown', async () => {
    let closeObserver: (() => void) | undefined;
    const { app, activity } = build(worker(fakeNats()), (stream, close) => {
      closeObserver = () => { stream.destroy(); close(); };
      return true;
    });
    const token = createReaderStateToken({ userKey: USER, role: 'observe', exp: Date.now() + 60_000 }, SECRET);
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const response = await fetch(`${base}/v1/reader-state/stream?token=${token}`, { signal: controller.signal });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toBe(': ready\n\n');
    expect(closeObserver).toBeTypeOf('function');
    closeObserver!();
    await reader.read().catch(() => undefined);
    expect(activity).toEqual(expect.arrayContaining(['sse 1', 'sse -1']));
  });

  test('carries a question to the stream and its answer back, rejecting fields it does not know', async () => {
    const { app } = build(worker(fakeNats()));
    const url = `/v1/reader-presence/${USER}`;
    await expect(app.inject({ method: 'GET', url })).resolves.toMatchObject({ statusCode: 404 });

    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const stream = await fetch(`${base}${streamUrl()}`, { signal: controller.signal });
    expect(stream.headers.get('access-control-allow-origin')).toBe('*');
    const streamed = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    const query = (async () => {
      let text = '';
      for (;;) {
        const { value, done } = await streamed.read();
        if (done) throw new Error('stream ended');
        text += value;
        const match = /event: query\ndata: (.*)\n/.exec(text);
        if (match) return JSON.parse(match[1]) as { id: string };
      }
    })();
    const read = fetch(`${base}${url}`, { signal: controller.signal });
    read.catch(() => undefined);
    const { id } = await query;
    const answer = (payload: unknown) => app.inject({ method: 'PUT', url: `${url}/answers/${id}`, payload: payload as object });
    await expect(answer({ readerId: 'reader-one', state: state({ selection: 'x'.repeat(2_001) }) })).resolves.toMatchObject({ statusCode: 400 });
    await expect(answer({ readerId: 'reader-one', state: state(), userId: 'u1' })).resolves.toMatchObject({ statusCode: 400 });
    await expect(answer({ readerId: 'reader-one', state: state() })).resolves.toMatchObject({ statusCode: 204 });
    expect(await (await read).json()).toMatchObject({ readerId: 'reader-one', documentId: 'doc-1', updatedAt: 42 });
  });

  test('a stream ends after its lifetime, so the tab reconnects through the session check', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      const { app, activity } = build(worker(fakeNats()));
      let ended = false;
      const response = app.inject({ method: 'GET', url: streamUrl() }).finally(() => { ended = true; });
      await vi.advanceTimersByTimeAsync(READER_STREAM_LIFETIME_MS - 1_000);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await response;
      expect(result.statusCode).toBe(200);
      expect(result.payload).toContain(': ready');
      expect(activity).toEqual(expect.arrayContaining(['sse 1', 'sse -1']));
    } finally {
      vi.useRealTimers();
    }
  });

  test('a stream that cannot subscribe answers 503 and counts as no activity', async () => {
    const { app, activity } = build(createReaderPresenceStore({ connection: async () => { throw new Error('no NATS'); } }));
    await expect(app.inject({ method: 'GET', url: streamUrl() })).resolves.toMatchObject({ statusCode: 503 });
    expect(activity).toEqual([]);
  });

  test('the command feed answers GET only', async () => {
    const { app } = build(worker(fakeNats()));
    await expect(app.inject({ method: 'HEAD', url: streamUrl() })).resolves.toMatchObject({ statusCode: 404 });
  });

  test('the browser opens its stream only with a fresh token signed for reader commands', async () => {
    const { app, activity } = build(worker(fakeNats()));
    const audio = createTtsPlaybackToken({ sessionId: 's', userId: 'u', storageUserId: 'u', documentId: 'd', exp: Date.now() + 60_000 }, SECRET);
    for (const url of [
      streamUrl({ exp: Date.now() - 1 }),
      streamUrl({}, 'other-secret'),
      `/v1/reader-commands/stream?token=${audio}`,
    ]) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(403);
      expect(response.headers['access-control-allow-origin']).toBe('*');
    }
    await expect(app.inject({ method: 'GET', url: streamUrl({ userKey: 'user-1' }) })).resolves.toMatchObject({ statusCode: 400 });
    await expect(app.inject({ method: 'GET', url: '/v1/reader-commands/stream' })).resolves.toMatchObject({ statusCode: 400 });
    vi.stubEnv('TTS_PLAYBACK_TOKEN_SECRET', '');
    const unset = await app.inject({ method: 'GET', url: streamUrl() });
    expect(unset.statusCode).toBe(503);
    expect(unset.body).not.toContain('TTS_PLAYBACK_TOKEN_SECRET');
    expect(activity).toEqual([]);
  });

  test('rejects a user key that is not a hash', async () => {
    const { app } = build(worker(fakeNats()));
    await expect(app.inject({ method: 'GET', url: '/v1/reader-presence/user-1' })).resolves.toMatchObject({ statusCode: 400 });
  });

  test('a command to a view that is not open answers READER_NOT_OPEN', async () => {
    const { app } = build(worker(fakeNats()));
    const response = await app.inject({ method: 'POST', url: `/v1/reader-presence/${USER}/readers/reader-one/commands`, payload: { id: 'command-1', type: 'play', documentId: 'doc-1' } });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'READER_NOT_OPEN' });
  });
});
