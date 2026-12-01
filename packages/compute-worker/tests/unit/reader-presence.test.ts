import Fastify from 'fastify';
import { NoRespondersError, TimeoutError } from '@nats-io/transport-node';
import { afterEach, describe, expect, test } from 'vitest';
import { registerReaderPresenceRoutes } from '../../src/api/routes/reader-presence';
import type { ComputeWorkerRouteContext } from '../../src/api/route-context';
import { createReaderPresenceStore, type ReaderCommand, type ReaderPresenceBucket, type ReaderPresenceInput } from '../../src/reader/presence';

const USER = 'a'.repeat(64);
const encoder = new TextEncoder();

type Entry = { key: string; value: Uint8Array; revision: number; operation: 'PUT' | 'PURGE' };

/** An in-memory stand-in for the KV bucket and the NATS request path. */
function fakeBucket() {
  const entries = new Map<string, Entry>();
  const watchers = new Set<{ key: string; push: (entry: Entry) => void }>();
  let revision = 0;
  let responder: ((subject: string, command: ReaderCommand) => string | Error) | null = null;
  const requests: Array<{ subject: string; command: ReaderCommand }> = [];

  const put = async (key: string, data: string) => {
    const entry: Entry = { key, value: encoder.encode(data), revision: ++revision, operation: 'PUT' };
    entries.set(key, entry);
    for (const watcher of watchers) if (watcher.key === key) watcher.push(entry);
    return entry.revision;
  };

  const kv = {
    get: async (key: string) => entries.get(key) ?? null,
    put,
    create: async (key: string, data: string) => {
      if (entries.has(key)) throw new Error('wrong last sequence');
      return put(key, data);
    },
    update: async (key: string, data: string, previous: number) => {
      if (entries.get(key)?.revision !== previous) throw new Error('wrong last sequence');
      return put(key, data);
    },
    purge: async (key: string, options?: { previousSeq?: number }) => {
      const current = entries.get(key);
      if (options?.previousSeq !== undefined && current?.revision !== options.previousSeq) throw new Error('wrong last sequence');
      entries.delete(key);
    },
    watch: async ({ key }: { key: string }) => {
      const queue: Entry[] = [];
      let wake: (() => void) | null = null;
      let stopped = false;
      const watcher = { key, push: (entry: Entry) => { queue.push(entry); wake?.(); } };
      watchers.add(watcher);
      return {
        stop: () => { stopped = true; watchers.delete(watcher); wake?.(); },
        async *[Symbol.asyncIterator]() {
          while (!stopped) {
            const next = queue.shift();
            if (next) yield next;
            else await new Promise<void>((resolve) => { wake = resolve; });
          }
        },
      };
    },
  };

  type Message = { json: () => unknown; respond: (reply: string) => void };
  const subscribers = new Set<{ subject: string; push: (message: Message) => void }>();
  const nc = {
    subscribe: (subject: string, options?: { max?: number }) => {
      const pending: Message[] = [];
      let wake: (() => void) | null = null;
      let done = false;
      let received = 0;
      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
      const subscriber = { subject, push: (message: Message) => { pending.push(message); wake?.(); } };
      subscribers.add(subscriber);
      const unsubscribe = () => { done = true; subscribers.delete(subscriber); resolveClosed(); wake?.(); };
      return {
        unsubscribe,
        closed,
        async *[Symbol.asyncIterator]() {
          while (!done) {
            const next = pending.shift();
            if (next) {
              received += 1;
              yield next;
              if (options?.max && received >= options.max) unsubscribe();
            } else await new Promise<void>((resolve) => { wake = resolve; });
          }
        },
      };
    },
    publish: (subject: string) => {
      for (const subscriber of subscribers) if (subscriber.subject === subject) subscriber.push({ json: () => null, respond: () => undefined });
    },
    flush: async () => undefined,
    request: async (subject: string, data: string, options?: { timeout?: number }) => {
      const command = JSON.parse(data) as ReaderCommand;
      requests.push({ subject, command });
      const listening = [...subscribers].filter(subscriber => subscriber.subject === subject);
      if (!listening.length) {
        const reply = responder?.(subject, command) ?? new NoRespondersError(subject);
        if (reply instanceof Error) throw reply;
        return { string: () => reply };
      }
      // Like NATS: every subscriber gets the request and the first reply wins.
      return new Promise<{ string: () => string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new TimeoutError()), options?.timeout ?? 1_000);
        const respond = (reply: string) => { clearTimeout(timer); resolve({ string: () => reply }); };
        for (const subscriber of listening) subscriber.push({ json: () => JSON.parse(data), respond });
      });
    },
  };

  return {
    bucket: async () => ({ kv, nc }) as unknown as ReaderPresenceBucket,
    publish: nc.publish,
    put,
    entries,
    requests,
    respond: (fn: typeof responder) => { responder = fn; },
  };
}

const presence = (overrides: Partial<ReaderPresenceInput> = {}): ReaderPresenceInput => ({
  readerId: 'reader-one',
  documentId: 'doc-1',
  readerType: 'epub',
  segmentKey: 'seg-1',
  segmentOrdinal: 3,
  page: null,
  sentence: 'It was a dark and stormy night.',
  selection: null,
  playback: 'paused',
  lastCommand: null,
  ...overrides,
});

describe('reader presence store', () => {
  test('keeps one entry per user, and the most recent reader view replaces the last', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket, now: () => 42 });
    await store.publish(USER, presence());
    await store.publish(USER, presence({ readerId: 'reader-two', documentId: 'doc-2' }));
    await expect(store.read(USER)).resolves.toMatchObject({ readerId: 'reader-two', documentId: 'doc-2', updatedAt: 42 });
  });

  test('a tab away from any book publishes without a document', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    await store.publish(USER, presence({ documentId: null, readerType: null, segmentKey: null, segmentOrdinal: null, sentence: null }));
    await expect(store.read(USER)).resolves.toMatchObject({ documentId: null, readerType: null });
    // play and pause name a book, so they never reach the library.
    await expect(store.command(USER, { id: 'command-1', type: 'pause', documentId: 'doc-1' })).rejects.toThrow('No reader is open');
    expect(fake.requests).toEqual([]);
  });

  test('a hidden tab renews its own entry but does not take one from the tab in front', async () => {
    const fake = fakeBucket();
    let clock = 1;
    const store = createReaderPresenceStore({ bucket: fake.bucket, now: () => clock });
    await store.publish(USER, presence({ background: true }));
    await expect(store.read(USER)).resolves.toEqual({ ...presence(), updatedAt: 1 });
    clock = 2;
    await store.publish(USER, presence({ background: true, playback: 'playing' }));
    await expect(store.read(USER)).resolves.toMatchObject({ readerId: 'reader-one', playback: 'playing', updatedAt: 2 });
    await store.publish(USER, presence({ readerId: 'reader-two' }));
    clock = 3;
    await store.publish(USER, presence({ background: true }));
    await expect(store.read(USER)).resolves.toMatchObject({ readerId: 'reader-two', updatedAt: 2 });
  });

  test('a hidden tab never overwrites a tab in front that published after its read', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    await store.publish(USER, presence());
    const { kv } = await fake.bucket() as unknown as { kv: { get: (key: string) => Promise<unknown> } };
    const get = kv.get;
    kv.get = async (key) => {
      const entry = await get(key);
      await fake.put(USER, JSON.stringify({ ...presence({ readerId: 'reader-two' }), updatedAt: 1 }));
      return entry;
    };
    await store.publish(USER, presence({ background: true }));
    await expect(store.read(USER)).resolves.toMatchObject({ readerId: 'reader-two' });
  });

  test('a closing reader view removes only its own entry', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    await store.publish(USER, presence({ readerId: 'reader-two' }));
    await store.remove(USER, 'reader-one');
    await expect(store.read(USER)).resolves.toMatchObject({ readerId: 'reader-two' });
    await store.remove(USER, null);
    await expect(store.read(USER)).resolves.toBeNull();
  });

  test('a closing reader view still goes when its own heartbeat lands mid-removal', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    await store.publish(USER, presence());
    const { kv } = await fake.bucket() as unknown as { kv: { purge: (key: string, options?: { previousSeq?: number }) => Promise<void> } };
    const purge = kv.purge;
    let raced = false;
    kv.purge = async (key, options) => {
      if (!raced) {
        raced = true;
        await fake.put(USER, JSON.stringify({ ...presence(), updatedAt: 1 }));
      }
      return purge(key, options);
    };
    await store.remove(USER, 'reader-one');
    expect(raced).toBe(true);
    await expect(store.read(USER)).resolves.toBeNull();
  });

  test('a command with no reader view listening fails as not open', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    await expect(store.command(USER, { id: 'command-1', type: 'pause', documentId: 'doc-1' })).rejects.toThrow('No reader is open');
    await store.publish(USER, presence());
    await expect(store.command(USER, { id: 'command-1', type: 'pause', documentId: 'doc-1' })).rejects.toThrow('No reader is open');
    expect(fake.requests).toEqual([{ subject: `openreader.reader.${USER}.reader-one.commands`, command: { id: 'command-1', type: 'pause', documentId: 'doc-1' } }]);
  });

  test('a command returns the outcome the reader view publishes for it', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    await store.publish(USER, presence());
    fake.respond((_subject, command) => {
      setTimeout(() => {
        void fake.put(USER, JSON.stringify({ ...presence({ lastCommand: { id: 'other-command', outcome: 'done' } }), updatedAt: 1 }));
        void fake.put(USER, JSON.stringify({ ...presence({ lastCommand: { id: command.id, outcome: 'needs_user_gesture' } }), updatedAt: 2 }));
      }, 0);
      return 'ok';
    });
    await expect(store.command(USER, { id: 'command-2', type: 'play', documentId: 'doc-1' })).resolves.toEqual({ readerId: 'reader-one', outcome: 'needs_user_gesture' });
  });

  test('play and pause reach only a reader still showing the document they were authorized for', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    await store.publish(USER, presence({ documentId: 'doc-2' }));
    fake.respond(() => 'ok');
    await expect(store.command(USER, { id: 'command-4', type: 'pause', documentId: 'doc-1' })).rejects.toThrow('No reader is open');
    expect(fake.requests).toEqual([]);
  });

  test('a reader view that rejects a command is treated as not open', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    await store.publish(USER, presence());
    fake.respond(() => 'rejected');
    await expect(store.command(USER, { id: 'command-3', type: 'pause', documentId: 'doc-1' })).rejects.toThrow('No reader is open');
  });
});

describe('reader sharing approval', () => {
  const approval = { id: 'approval-1', appName: 'Reading agent' };

  test('with no page open, nobody is asked and nothing waits', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    await expect(store.askApproval(USER, approval)).resolves.toEqual({ delivered: false, answered: false });
    expect(fake.requests[0]?.subject).toBe(`openreader.reader.${USER}.approvals`);
  });

  test('asks every open page, and goes on as soon as the user answers anywhere', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    fake.respond(() => {
      setTimeout(() => void store.answered(USER), 0);
      return 'ok';
    });
    await expect(store.askApproval(USER, approval)).resolves.toEqual({ delivered: true, answered: true });
  });

  test('a page that cannot show the question does not outvote one that can', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    const shown: string[] = [];
    const page = (readerId: string, canShow: boolean) => store.subscribe(USER, readerId, {
      onCommand: async () => false,
      onApproval: async () => {
        // The failing page answers first, so a first-reply-wins rule would drop the question.
        if (!canShow) return false;
        await new Promise(resolve => setTimeout(resolve, 5));
        shown.push(readerId);
        setTimeout(() => void store.answered(USER), 0);
        return true;
      },
      onAnswered: () => undefined,
    });
    const pages = await Promise.all([page('reader-cannot', false), page('reader-can', true)]);
    try {
      await expect(store.askApproval(USER, approval)).resolves.toEqual({ delivered: true, answered: true });
      expect(shown).toEqual(['reader-can']);
    } finally {
      pages.forEach(entry => entry.unsubscribe());
    }
  });

  test('with no page able to show the question, it is undelivered', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    const sub = await store.subscribe(USER, 'reader-cannot', {
      onCommand: async () => false,
      onApproval: async () => false,
      onAnswered: () => undefined,
    });
    try {
      await expect(store.askApproval(USER, approval)).resolves.toEqual({ delivered: false, answered: false });
    } finally {
      sub.unsubscribe();
    }
  });

  test('stops waiting when the user does not answer in time', async () => {
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket });
    fake.respond(() => 'ok');
    await expect(store.askApproval(USER, approval, 10)).resolves.toEqual({ delivered: true, answered: false });
  });
});

describe('reader presence routes', () => {
  const apps: ReturnType<typeof Fastify>[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  const build = () => {
    const app = Fastify();
    apps.push(app);
    const fake = fakeBucket();
    const store = createReaderPresenceStore({ bucket: fake.bucket, now: () => 7 });
    registerReaderPresenceRoutes({
      app,
      releaseHttp: () => undefined,
      onActiveSseChanged: () => undefined,
      markActivity: () => undefined,
    } as unknown as ComputeWorkerRouteContext, store);
    return { app, fake };
  };

  test('publishes, reads and removes presence, rejecting fields it does not know', async () => {
    const { app } = build();
    const url = `/v1/reader-presence/${USER}`;
    await expect(app.inject({ method: 'GET', url })).resolves.toMatchObject({ statusCode: 404 });
    await expect(app.inject({ method: 'PUT', url, payload: presence({ selection: 'x'.repeat(2_001) }) })).resolves.toMatchObject({ statusCode: 400 });
    await expect(app.inject({ method: 'PUT', url, payload: { ...presence(), userId: 'u1' } })).resolves.toMatchObject({ statusCode: 400 });
    await expect(app.inject({ method: 'PUT', url, payload: presence() })).resolves.toMatchObject({ statusCode: 204 });
    const read = await app.inject({ method: 'GET', url });
    expect(read.json()).toEqual({ ...presence(), updatedAt: 7 });
    await expect(app.inject({ method: 'DELETE', url: `${url}?readerId=reader-one` })).resolves.toMatchObject({ statusCode: 204 });
    await expect(app.inject({ method: 'GET', url })).resolves.toMatchObject({ statusCode: 404 });
  });

  test('the command feed answers GET only', async () => {
    const { app } = build();
    await expect(app.inject({ method: 'HEAD', url: `/v1/reader-presence/${USER}/readers/reader-one/commands` })).resolves.toMatchObject({ statusCode: 404 });
  });

  test('rejects a user key that is not a hash', async () => {
    const { app } = build();
    await expect(app.inject({ method: 'GET', url: '/v1/reader-presence/user-1' })).resolves.toMatchObject({ statusCode: 400 });
  });

  test('a command to a user with no open reader answers READER_NOT_OPEN', async () => {
    const { app } = build();
    const response = await app.inject({ method: 'POST', url: `/v1/reader-presence/${USER}/commands`, payload: { id: 'command-1', type: 'play', documentId: 'doc-1' } });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'READER_NOT_OPEN' });
  });
});
