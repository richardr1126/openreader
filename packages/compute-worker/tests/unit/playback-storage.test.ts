import { describe, expect, test, vi } from 'vitest';
import type { ArtifactStorage } from '../../src/infrastructure/storage';
import { listMemoryChildPrefixes } from '../fixtures/memory-storage';
import type { KvEntryLike, KvStoreLike } from '../../src/infrastructure/nats-adapters';
import {
  createTtsPlaybackKvStore,
  createTtsPlaybackStorage,
  createTtsPlaybackSegmentArtifactStore,
  type TtsPlaybackSegmentMetadata,
} from '../../src/playback/storage';

class MemoryKv implements KvStoreLike {
  private revision = 0;
  private readonly rows = new Map<string, KvEntryLike>();

  async get(key: string): Promise<KvEntryLike | null> {
    return this.rows.get(key) ?? null;
  }

  async put(key: string, data: Uint8Array): Promise<unknown> {
    this.revision += 1;
    this.rows.set(key, { operation: 'PUT', value: data, revision: this.revision });
    return undefined;
  }

  async create(key: string, data: Uint8Array): Promise<unknown> {
    if (this.rows.has(key)) throw new Error('key exists');
    await this.put(key, data);
    return undefined;
  }

  async update(key: string, data: Uint8Array, version: number): Promise<unknown> {
    const current = this.rows.get(key);
    if (!current || current.revision !== version) throw new Error('wrong last sequence');
    await this.put(key, data);
    return undefined;
  }

  async keys(filter?: string | string[]): Promise<AsyncIterable<string>> {
    const filters = Array.isArray(filter) ? filter : filter ? [filter] : [];
    const keys = [...this.rows.keys()].filter((key) => {
      if (filters.length === 0) return true;
      return filters.some((item) => key.startsWith(item.replace(/\*$/, '')));
    });
    return (async function* () {
      yield* keys;
    })();
  }
}

class MemoryStorage implements ArtifactStorage {
  async putFile(): Promise<void> { throw new Error('not implemented'); }
  readonly objects = new Map<string, Buffer>();
  readonly modifiedAt = new Map<string, number>();

  async listChildPrefixes(prefix: string, options?: { startAfter?: string; limit?: number }) {
    return listMemoryChildPrefixes(this.objects.keys(), prefix, options);
  }

  async readObject(key: string): Promise<ArrayBuffer> {
    const bytes = this.objects.get(key);
    if (!bytes) throw new Error('not found');
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }

  async objectExists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async listPrefix(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix));
  }

  async *listPrefixPages(prefix: string) {
    yield [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, size: value.byteLength, lastModifiedMs: this.modifiedAt.get(key) ?? 0 }));
  }

  async getObjectEtag(key: string): Promise<string | null> {
    return this.objects.get(key)?.toString('base64') ?? null;
  }

  async putObject(key: string, body: Buffer | Uint8Array, _type?: string, _signal?: AbortSignal, etag?: string | null): Promise<void> {
    if (etag !== undefined && etag !== await this.getObjectEtag(key)) {
      throw Object.assign(new Error('revision changed'), { name: 'PreconditionFailed' });
    }
    this.objects.set(key, Buffer.from(body));
  }

  async putParsedPdf(): Promise<string> {
    throw new Error('not implemented');
  }
}

class WatchQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(value: IteratorResult<T>) => void> = [];
  private stopped = false;

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.values.push(value);
  }

  stop(): void {
    this.stopped = true;
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async () => {
        const value = this.values.shift();
        if (value !== undefined) return { done: false, value };
        if (this.stopped) return { done: true, value: undefined };
        return new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

class WatchableMemoryKv extends MemoryKv {
  private readonly watches: Array<{ keys: Set<string>; queue: WatchQueue<unknown> }> = [];

  override async put(key: string, data: Uint8Array): Promise<unknown> {
    const result = await super.put(key, data);
    for (const watch of this.watches) {
      if (watch.keys.has(key)) {
        watch.queue.push({ key, value: data, operation: 'PUT', revision: 1 });
      }
    }
    return result;
  }

  async watch(options?: { key?: string | string[] }): Promise<never> {
    const keys = Array.isArray(options?.key)
      ? options.key
      : options?.key
        ? [options.key]
        : [];
    const queue = new WatchQueue<unknown>();
    this.watches.push({ keys: new Set(keys), queue });
    return queue as never;
  }
}

describe('TTS playback storage', () => {
  test('lists existing segment ordinals only within the exact artifact scope', async () => {
    const storage = new MemoryStorage();
    const artifacts = createTtsPlaybackSegmentArtifactStore({ storage, s3Prefix: 'openreader' });
    const scope = { storageUserId: 'user-1', documentId: 'a'.repeat(64), documentVersion: 1, settingsHash: 'settings-1' };
    await storage.putObject(artifacts.sidecarKey({ ...scope, ordinal: 9000 }), Buffer.from('{}'));
    await storage.putObject(artifacts.sidecarKey({ ...scope, ordinal: 2 }), Buffer.from('{}'));
    await storage.putObject(artifacts.sidecarKey({ ...scope, settingsHash: 'other-settings', ordinal: 3 }), Buffer.from('{}'));
    await storage.putObject(artifacts.sidecarKey({ ...scope, ordinal: 4 }) + '.tmp', Buffer.from('{}'));
    expect(await artifacts.listSegmentOrdinals(scope)).toEqual([2, 9000]);
  });

  test('only the latest delivery can update the active playback session', async () => {
    const store = createTtsPlaybackKvStore({ getKv: async () => kv });
    const kv = new MemoryKv();
    const first = { opId: 'op', attempt: 1 };
    const replacement = { opId: 'op', attempt: 2 };
    await store.putSessionIfNewer({
      schemaVersion: 1, sessionId: 'session', sessionInstanceId: 'instance', generationRunId: 'run',
      userId: 'user', storageUserId: 'user', documentId: 'a'.repeat(64), documentVersion: 1,
      readerType: 'pdf', status: 'running', settingsHash: 'settings', settingsJson: {},
      generationStartOrdinal: 7, cursorOrdinal: 8, cursorUpdatedAt: 100,
      planObjectKey: 'plan', expiresAt: 10_000, lastError: null, updatedAt: 100,
      workerOpId: null, generationDelivery: first,
    });
    await expect(store.patchSessionIfGenerationRun('session', 'run', {
      workerOpId: first.opId,
    }, 'instance', { opId: first.opId, link: true })).resolves.toBe(true);
    await expect(store.patchSessionIfGenerationRun('session', 'run', {
      workerOpId: 'stale-op',
    }, 'instance', { opId: 'stale-op', link: true })).resolves.toBe(false);
    await expect(store.patchSessionIfGenerationRun('session', 'run', {
      generationDelivery: replacement,
    }, 'instance', { ...replacement, claim: true })).resolves.toBe(true);
    await expect(store.patchSessionIfGenerationRun('session', 'run', {
      status: 'failed',
    }, 'instance', first)).resolves.toBe(false);
    await expect(store.patchSessionIfGenerationRun('session', 'run', {
      status: 'failed',
    }, 'instance', { ...first, claim: true })).resolves.toBe(false);
    await expect(store.patchSessionIfGenerationRun('session', 'run', {
      status: 'succeeded',
    }, 'instance', replacement)).resolves.toBe(true);
    expect(await store.getSession('session')).toMatchObject({
      status: 'succeeded', cursorOrdinal: 8, generationRunId: 'run',
    });
  });

  test('stores sessions and updates cursors in KV', async () => {
    const kv = new MemoryKv();
    const store = createTtsPlaybackKvStore({ getKv: async () => kv });

    await store.putSessionIfNewer({
      schemaVersion: 1,
      sessionId: 'session-1',
      userId: 'user-1',
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 1,
      readerType: 'pdf',
      status: 'queued',
      settingsHash: 'settings-hash',
      settingsJson: { voice: 'v' },
      playbackActive: true,
      generationRunId: 'initial:0',
      sessionInstanceId: 'instance-1',
      generationStartOrdinal: 0,
      cursorOrdinal: 0,
      cursorUpdatedAt: null,
      planObjectKey: null,
      expiresAt: 1234,
      lastError: null,
      updatedAt: 100,
    });

    await store.updateCursor('session-1', 42, 'instance-1', 200);

    // The cursor lives on its own key (plain put, last-write-wins) and is
    // overlaid onto the record on read. A cursor update does NOT rewrite the
    // worker-owned record, so the record's own `updatedAt` stays put — this is
    // what keeps the heartbeat from contending with status writes.
    expect(await store.getSession('session-1')).toMatchObject({
      sessionId: 'session-1',
      cursorOrdinal: 42,
      cursorUpdatedAt: 200,
      playbackActive: true,
      generationRunId: 'initial:0',
      updatedAt: 100,
    });

    await store.patchSession('session-1', { playbackActive: false, updatedAt: 300 });
    expect(await store.getSession('session-1')).toMatchObject({
      cursorOrdinal: 42,
      playbackActive: false,
      generationRunId: 'initial:0',
      // Activity is client-owned hot state and does not rewrite the worker's
      // session record.
      updatedAt: 100,
    });

    await store.patchSession('session-1', { status: 'running', updatedAt: 400 });
    await store.patchSession('session-1', {
      playbackActive: true, cursorOrdinal: 99, cursorUpdatedAt: 450, expiresAt: 9999,
    }, 'replaced-instance');
    expect(await store.getSession('session-1')).toMatchObject({
      playbackActive: false, cursorOrdinal: 42, expiresAt: 1234,
    });
    await store.updateCursor('session-1', 43, 'instance-1', 500);
    expect(await store.getSession('session-1')).toMatchObject({
      status: 'running',
      cursorOrdinal: 43,
      playbackActive: false,
      updatedAt: 400,
    });
  });

  test('keeps cursor and pause intent authoritative when the session TTL rolls', async () => {
    const kv = new MemoryKv();
    const store = createTtsPlaybackKvStore({ getKv: async () => kv });

    await store.putSessionIfNewer({
      schemaVersion: 1,
      sessionInstanceId: 'instance-1',
      sessionId: 'session-1',
      userId: 'user-1',
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 1,
      readerType: 'epub',
      status: 'running',
      settingsHash: 'settings-hash',
      settingsJson: { voice: 'v' },
      playbackActive: true,
      generationRunId: 'initial:10',
      generationStartOrdinal: 10,
      cursorOrdinal: 10,
      cursorUpdatedAt: 100,
      planObjectKey: 'plans/session-1.json',
      expiresAt: 1_000,
      lastError: null,
      updatedAt: 100,
    });

    await store.patchSession('session-1', {
      cursorOrdinal: 24,
      cursorUpdatedAt: 200,
      playbackActive: false,
      expiresAt: 2_000,
      updatedAt: 200,
    });

    expect(await store.getSession('session-1')).toMatchObject({
      cursorOrdinal: 24,
      cursorUpdatedAt: 200,
      playbackActive: false,
      expiresAt: 2_000,
    });
  });

  test('pushes generation invalidation when playback is paused', async () => {
    const kv = new WatchableMemoryKv();
    const store = createTtsPlaybackKvStore({ getKv: async () => kv });
    await store.putSessionIfNewer({
      schemaVersion: 1,
      sessionInstanceId: 'instance-1',
      sessionId: 'session-1',
      userId: 'user-1',
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 1,
      readerType: 'epub',
      status: 'running',
      settingsHash: 'settings-hash',
      settingsJson: { voice: 'v' },
      playbackActive: true,
      generationRunId: 'run-1',
      generationStartOrdinal: 10,
      cursorOrdinal: 10,
      cursorUpdatedAt: 100,
      planObjectKey: 'plans/session-1.json',
      expiresAt: Date.now() + 60_000,
      lastError: null,
      updatedAt: 100,
    });
    const invalidated = vi.fn();
    const stop = await store.watchGenerationInvalidation('session-1', 'run-1', invalidated);

    await store.patchSession('session-1', { playbackActive: false, updatedAt: 200 });
    await vi.waitFor(() => expect(invalidated).toHaveBeenCalledTimes(1));
    stop();
  });

  test('invalidates generation when an otherwise idle session expires', async () => {
    vi.useFakeTimers({ now: 1_000 });
    try {
      const kv = new WatchableMemoryKv();
      const store = createTtsPlaybackKvStore({ getKv: async () => kv });
      await store.putSessionIfNewer({
        schemaVersion: 1,
        sessionId: 'session-expiring',
        sessionInstanceId: 'instance-expiring',
        userId: 'user-1',
        storageUserId: 'storage-1',
        documentId: 'a'.repeat(64),
        documentVersion: 1,
        readerType: 'epub',
        status: 'running',
        settingsHash: 'settings-hash',
        settingsJson: { voice: 'v' },
        playbackActive: true,
        generationRunId: 'run-1',
        generationStartOrdinal: 10,
        cursorOrdinal: 10,
        cursorUpdatedAt: 1_000,
        planObjectKey: 'plans/session-expiring.json',
        expiresAt: 1_500,
        lastError: null,
        updatedAt: 1_000,
      });
      const invalidated = vi.fn();
      const stop = await store.watchGenerationInvalidation('session-expiring', 'run-1', invalidated);

      await vi.advanceTimersByTimeAsync(501);
      expect(invalidated).toHaveBeenCalledTimes(1);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  test('rejects a delayed cursor write captured from a replaced session', async () => {
    const kv = new MemoryKv();
    const store = createTtsPlaybackKvStore({ getKv: async () => kv });
    const session = (
      sessionInstanceId: string,
      cursorOrdinal: number,
      expiresAt: number,
    ): Parameters<typeof store.putSessionIfNewer>[0] => ({
      schemaVersion: 1,
      sessionId: 'session-reused',
      sessionInstanceId,
      userId: 'user-1',
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 1,
      readerType: 'epub',
      status: 'running',
      settingsHash: 'settings-hash',
      settingsJson: { voice: 'v' },
      playbackActive: true,
      generationRunId: 'run-1',
      generationStartOrdinal: cursorOrdinal,
      cursorOrdinal,
      cursorUpdatedAt: expiresAt,
      planObjectKey: 'plans/session-reused.json',
      expiresAt,
      lastError: null,
      updatedAt: expiresAt,
    });

    await store.putSessionIfNewer(session('instance-old', 10, 1_000));
    await store.putSessionIfNewer(session('instance-new', 30, 2_000));

    expect(await store.updateCursor('session-reused', 11, 'instance-old', 1_500)).toBe(false);
    expect(await store.getSession('session-reused')).toMatchObject({
      sessionInstanceId: 'instance-new',
      cursorOrdinal: 30,
      cursorUpdatedAt: 2_000,
    });
  });

  test('hot cursor and activity updates never use CAS', async () => {
    // A KV that rejects every CAS write proves the hot client-owned paths stay
    // plain puts. Worker-owned session record patches intentionally use CAS.
    class NoCasKv extends MemoryKv {
      async update(): Promise<unknown> {
        throw new Error('wrong last sequence');
      }
    }
    const kv = new NoCasKv();
    const store = createTtsPlaybackKvStore({ getKv: async () => kv });

    await store.putSessionIfNewer({
      schemaVersion: 1,
      sessionId: 'session-1',
      userId: 'user-1',
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 1,
      readerType: 'pdf',
      status: 'queued',
      settingsHash: 'settings-hash',
      settingsJson: { voice: 'v' },
      sessionInstanceId: 'instance-hot',
      generationStartOrdinal: 0,
      cursorOrdinal: 0,
      cursorUpdatedAt: null,
      planObjectKey: null,
      expiresAt: 1234,
      lastError: null,
      updatedAt: 100,
    });

    // Many racing cursor writers plus an activity update are all plain puts.
    await Promise.all([
      ...Array.from({ length: 25 }, (_, i) => (
        store.updateCursor('session-1', i, 'instance-hot', 1000 + i)
      )),
      store.patchSession('session-1', { playbackActive: false, updatedAt: 1100 }),
      store.patchSession('session-1', { cursorOrdinal: 5, cursorUpdatedAt: 1200, updatedAt: 1200 }),
    ]);

    const session = await store.getSession('session-1');
    expect(session?.status).toBe('queued');
    expect(session?.playbackActive).toBe(false);
    expect(session?.cursorOrdinal).toBeGreaterThanOrEqual(0);
  });

  test('rejects a predecessor patch when a successor claims the generation run mid-write', async () => {
    class InterleavingKv extends MemoryKv {
      beforeNextUpdate: (() => Promise<void>) | null = null;

      async update(key: string, data: Uint8Array, version: number): Promise<unknown> {
        const beforeUpdate = this.beforeNextUpdate;
        this.beforeNextUpdate = null;
        if (beforeUpdate) await beforeUpdate();
        return super.update(key, data, version);
      }
    }

    const kv = new InterleavingKv();
    const store = createTtsPlaybackKvStore({ getKv: async () => kv });
    await store.putSessionIfNewer({
      schemaVersion: 1,
      sessionInstanceId: 'instance-1',
      sessionId: 'session-1',
      userId: 'user-1',
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 1,
      readerType: 'epub',
      status: 'running',
      settingsHash: 'settings-hash',
      settingsJson: { voice: 'v' },
      playbackActive: true,
      generationRunId: 'run-old',
      generationStartOrdinal: 10,
      cursorOrdinal: 10,
      cursorUpdatedAt: 100,
      planObjectKey: 'plans/session-1.json',
      expiresAt: 1234,
      lastError: null,
      updatedAt: 100,
    });

    kv.beforeNextUpdate = async () => {
      expect(await store.patchSessionIfGenerationRun('session-1', 'run-old', {
        generationRunId: 'run-new',
        generationSatisfiedFromOrdinal: null,
        generationSatisfiedThroughOrdinal: null,
      })).toBe(true);
    };

    expect(await store.patchSessionIfGenerationRun('session-1', 'run-old', {
      generationSatisfiedFromOrdinal: 10,
      generationSatisfiedThroughOrdinal: 22,
    })).toBe(false);
    expect(await store.getSession('session-1')).toMatchObject({
      generationRunId: 'run-new',
      generationSatisfiedFromOrdinal: null,
      generationSatisfiedThroughOrdinal: null,
    });
  });

  test('rejects a generation patch from a replaced session instance', async () => {
    const kv = new MemoryKv();
    const store = createTtsPlaybackKvStore({ getKv: async () => kv });
    const initial = {
      schemaVersion: 1 as const,
      sessionId: 'session-instance-guard',
      userId: 'user-1',
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 1,
      readerType: 'epub' as const,
      status: 'running' as const,
      settingsHash: 'settings-hash',
      settingsJson: { voice: 'v' },
      playbackActive: true,
      generationRunId: 'shared-run',
      sessionInstanceId: 'instance-old',
      generationStartOrdinal: 10,
      cursorOrdinal: 10,
      cursorUpdatedAt: 100,
      planObjectKey: 'plans/session-instance-guard.json',
      expiresAt: 1234,
      lastError: null,
      updatedAt: 100,
    };
    await store.putSessionIfNewer(initial);
    await store.putSessionIfNewer({
      ...initial,
      sessionInstanceId: 'instance-new',
      expiresAt: 1235,
      updatedAt: 101,
    });

    expect(await store.patchSessionIfGenerationRun(
      initial.sessionId,
      'shared-run',
      { generationRunId: 'stale-claim' },
      'instance-old',
    )).toBe(false);
    expect(await store.getSession(initial.sessionId)).toMatchObject({
      sessionInstanceId: 'instance-new',
      generationRunId: 'shared-run',
    });
  });

  test('does not let an older session request overwrite a newer overlapping request', async () => {
    class InterleavingKv extends MemoryKv {
      beforeNextUpdate: (() => Promise<void>) | null = null;

      async update(key: string, data: Uint8Array, version: number): Promise<unknown> {
        const beforeUpdate = this.beforeNextUpdate;
        this.beforeNextUpdate = null;
        if (beforeUpdate) await beforeUpdate();
        return super.update(key, data, version);
      }
    }

    const kv = new InterleavingKv();
    const store = createTtsPlaybackKvStore({ getKv: async () => kv });
    const session = (generationRunId: string, expiresAt: number): Parameters<
      typeof store.putSessionIfNewer
    >[0] => ({
      schemaVersion: 1,
      sessionInstanceId: `instance-${generationRunId}`,
      sessionId: 'session-1',
      userId: 'user-1',
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 1,
      readerType: 'epub',
      status: 'queued',
      settingsHash: 'settings-hash',
      settingsJson: { voice: 'v' },
      playbackActive: true,
      generationRunId,
      generationStartOrdinal: 10,
      cursorOrdinal: 10,
      cursorUpdatedAt: 100,
      planObjectKey: 'plans/session-1.json',
      expiresAt,
      lastError: null,
      updatedAt: 100,
    });

    await store.putSessionIfNewer(session('run-original', 100));
    kv.beforeNextUpdate = async () => {
      expect(await store.putSessionIfNewer(session('run-newest', 300))).toBe(true);
    };

    expect(await store.putSessionIfNewer(session('run-middle', 200))).toBe(false);
    expect(await store.getSession('session-1')).toMatchObject({
      generationRunId: 'run-newest',
      expiresAt: 300,
    });
  });

  test('ignores late cursor and activity sidecars from a superseded session write', async () => {
    class InterleavingKv extends MemoryKv {
      afterNextUpdate: (() => Promise<void>) | null = null;

      async update(key: string, data: Uint8Array, version: number): Promise<unknown> {
        const result = await super.update(key, data, version);
        const afterUpdate = this.afterNextUpdate;
        this.afterNextUpdate = null;
        if (afterUpdate) await afterUpdate();
        return result;
      }
    }

    const kv = new InterleavingKv();
    const store = createTtsPlaybackKvStore({ getKv: async () => kv });
    const session = (
      generationRunId: string,
      expiresAt: number,
      cursorOrdinal: number,
      playbackActive: boolean,
    ): Parameters<typeof store.putSessionIfNewer>[0] => ({
      schemaVersion: 1,
      sessionId: 'session-1',
      userId: 'user-1',
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 1,
      readerType: 'epub',
      status: 'queued',
      settingsHash: 'settings-hash',
      settingsJson: { voice: 'v' },
      playbackActive,
      generationRunId,
      sessionInstanceId: `instance-${generationRunId}`,
      generationStartOrdinal: cursorOrdinal,
      cursorOrdinal,
      cursorUpdatedAt: expiresAt,
      planObjectKey: 'plans/session-1.json',
      expiresAt,
      lastError: null,
      updatedAt: expiresAt,
    });

    await store.putSessionIfNewer(session('run-original', 100, 10, true));
    kv.afterNextUpdate = async () => {
      expect(await store.putSessionIfNewer(session('run-newest', 300, 30, true))).toBe(true);
    };

    expect(await store.putSessionIfNewer(session('run-middle', 200, 20, false))).toBe(true);
    expect(await store.getSession('session-1')).toMatchObject({
      generationRunId: 'run-newest',
      expiresAt: 300,
      cursorOrdinal: 30,
      playbackActive: true,
    });
  });

  test('cancels active sessions matching a playback artifact scope', async () => {
    const kv = new MemoryKv();
    const store = createTtsPlaybackKvStore({ getKv: async () => kv });
    const base = {
      schemaVersion: 1 as const,
      sessionInstanceId: 'instance-1',
      userId: 'user-1',
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 2,
      readerType: 'pdf' as const,
      settingsHash: 'settings-a',
      settingsJson: { voice: 'v' },
      generationStartOrdinal: 0,
      cursorOrdinal: 0,
      cursorUpdatedAt: null,
      planObjectKey: null,
      expiresAt: 1234,
      lastError: null,
      updatedAt: 100,
    };

    await store.putSessionIfNewer({ ...base, sessionId: 'queued', status: 'queued' });
    await store.putSessionIfNewer({ ...base, sessionId: 'running', status: 'running' });
    await store.putSessionIfNewer({ ...base, sessionId: 'succeeded', status: 'succeeded' });
    await store.putSessionIfNewer({ ...base, sessionId: 'failed', status: 'failed' });
    await store.putSessionIfNewer({
      ...base,
      sessionId: 'other-settings',
      status: 'running',
      settingsHash: 'settings-b',
    });

    const canceled = await store.cancelSessionsForScope({
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 2,
      settingsHash: 'settings-a',
    }, 500);

    expect(canceled).toBe(3);
    expect(await store.getSession('queued')).toMatchObject({ status: 'canceled', updatedAt: 500 });
    expect(await store.getSession('running')).toMatchObject({ status: 'canceled', updatedAt: 500 });
    expect(await store.getSession('succeeded')).toMatchObject({ status: 'canceled', updatedAt: 500 });
    expect(await store.getSession('failed')).toMatchObject({ status: 'failed' });
    expect(await store.getSession('other-settings')).toMatchObject({ status: 'running' });
  });

  test('increments playback artifact cache epochs by document scope', async () => {
    const kv = new MemoryKv();
    const storage = new MemoryStorage();
    const store = createTtsPlaybackStorage({
      getKv: async () => kv,
      storage,
      s3Prefix: 'openreader',
    });
    const scopeA = {
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 2,
      settingsHash: 'settings-a',
    };
    const scopeB = { ...scopeA, settingsHash: 'settings-b' };

    expect(await store.artifacts.getScopeEpoch(scopeA)).toBe(0);
    expect(await store.artifacts.incrementScopeEpoch({
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
      documentVersion: 2,
    }, 100)).toBe(1);
    expect(await store.artifacts.getScopeEpoch(scopeA)).toBe(1);
    expect(await store.artifacts.getScopeEpoch(scopeB)).toBe(1);
    expect(await store.artifacts.incrementScopeEpoch(scopeA, 200)).toBe(1);
    expect(await store.artifacts.getScopeEpoch(scopeA)).toBe(1);
    expect(await store.artifacts.getScopeEpoch(scopeB)).toBe(1);
    expect(await store.artifacts.incrementScopeEpoch({
      storageUserId: 'storage-1',
      documentId: 'a'.repeat(64),
    }, 300)).toBe(1);
    expect(await store.artifacts.getScopeEpoch(scopeA)).toBe(1);
    expect(await store.artifacts.getScopeEpoch({ ...scopeA, documentVersion: 9 })).toBe(1);
  });

  test('a previous lease owner cannot overwrite metadata published between its read and write', async () => {
    const storage = new MemoryStorage();
    const store = createTtsPlaybackSegmentArtifactStore({ storage, s3Prefix: 'openreader' });
    const prior: TtsPlaybackSegmentMetadata = {
      schemaVersion: 1, storageUserId: 'storage-1', documentId: 'a'.repeat(64),
      documentVersion: 1, settingsHash: 'settings', readerType: 'html',
      status: 'generating', ordinal: 0, segmentKey: 's0', textLength: 15,
      audioKey: 'audio.mp3', audioFormat: 'mp3', durationMs: null, alignment: null,
      error: null, updatedAt: 1, leaseOwnerId: 'previous',
    };
    await store.putSegmentMetadata(prior);
    const putObject = storage.putObject.bind(storage);
    vi.spyOn(storage, 'putObject').mockImplementationOnce(async (...args) => {
      await putObject(args[0], Buffer.from(JSON.stringify({
        ...prior, status: 'completed', leaseOwnerId: null, durationMs: 1800, updatedAt: 2,
      })));
      await putObject(...args);
    });
    expect(await store.putSegmentMetadata({ ...prior, status: 'error' }, undefined,
      (current) => current?.leaseOwnerId === 'previous')).toBeNull();
    expect(await store.readSegmentMetadata(prior)).toMatchObject({ status: 'completed', durationMs: 1800 });
  });

  test('writes and reads per-ordinal segment sidecars (no aggregate index)', async () => {
    const storage = new MemoryStorage();
    const store = createTtsPlaybackSegmentArtifactStore({ storage, s3Prefix: 'openreader' });
    const scope = {
      storageUserId: 'storage-1',
      documentId: 'd'.repeat(64),
      documentVersion: 3,
      settingsHash: 'settings-hash',
    };

    const key2 = await store.putSegmentMetadata({
      schemaVersion: 1,
      ...scope,
      readerType: 'pdf',
      settingsJson: { voice: 'v' },
      status: 'completed',
      ordinal: 2,
      segmentKey: 'seg-2',
      textLength: 10,
      audioKey: 'openreader/audio-2.mp3',
      audioFormat: 'mp3',
      durationMs: 1234,
      alignment: null,
      error: null,
      updatedAt: 20,
    });
    await store.putSegmentMetadata({
      schemaVersion: 1,
      ...scope,
      readerType: 'pdf',
      status: 'completed',
      ordinal: 1,
      segmentKey: 'seg-1',
      textLength: 12,
      audioKey: 'openreader/audio-1.mp3',
      audioFormat: 'mp3',
      durationMs: 987,
      alignment: null,
      error: null,
      updatedAt: 10,
    });

    // Each segment is its own object, addressable directly by ordinal.
    expect(key2).toBe(store.sidecarKey({ ...scope, ordinal: 2 }));
    expect(store.sidecarKey({ ...scope, ordinal: 1 })).toContain('/segments/1.json');

    const sidecar1 = await store.readSegmentMetadata({ ...scope, ordinal: 1 });
    expect(sidecar1).toMatchObject({
      ordinal: 1,
      audioKey: 'openreader/audio-1.mp3',
      durationMs: 987,
      status: 'completed',
    });
    const sidecar2 = await store.readSegmentMetadata({ ...scope, ordinal: 2 });
    expect(sidecar2?.durationMs).toBe(1234);
    // A not-yet-generated ordinal has no sidecar.
    expect(await store.readSegmentMetadata({ ...scope, ordinal: 3 })).toBeNull();
  });
});
