import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { putUserPreferences } from '@/lib/client/api/user-state';
import { GET, PUT } from '@/app/api/user/state/preferences/route';
import { userPreferences } from '@openreader/database/schema';
import type Database from 'better-sqlite3';
import type { SQL } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/better-sqlite3';

const fixture = vi.hoisted(() => ({
  scope: vi.fn(),
  select: vi.fn(),
  write: vi.fn(),
  sqlite: null as unknown as Database.Database,
  db: null as unknown as ReturnType<typeof drizzle>,
  afterRead: undefined as undefined | (() => Promise<void>),
}));

vi.mock('@/lib/server/user/resolve-state-scope', () => ({ resolveUserStateScope: fixture.scope }));
vi.mock('@/lib/server/runtime-config', () => ({ getResolvedRuntimeConfig: async () => ({}) }));
vi.mock('@/lib/server/admin/providers', () => ({ listAdminProviders: async () => [] }));
vi.mock('@/lib/server/compute-worker/client', () => ({ isComputeWorkerAvailable: () => false }));
vi.mock('@/lib/server/reader/presence', () => ({ readerUserKey: (id: string) => id }));
vi.mock('@openreader/database', async () => {
  const [{ default: Database }, { drizzle }] = await Promise.all([import('better-sqlite3'), import('drizzle-orm/better-sqlite3')]);
  fixture.sqlite = new Database(':memory:');
  fixture.db = drizzle(fixture.sqlite);
  return {
    db: {
      select: fixture.select,
      insert: (table: typeof userPreferences) => { fixture.write(); return fixture.db.insert(table); },
      update: (table: typeof userPreferences) => { fixture.write(); return fixture.db.update(table); },
    },
  };
});

beforeEach(() => {
  vi.resetAllMocks();
  fixture.afterRead = undefined;
  fixture.sqlite.exec(`CREATE TABLE user_preferences (
    user_id TEXT PRIMARY KEY, data_json TEXT NOT NULL DEFAULT '{}',
    client_updated_at_ms INTEGER NOT NULL DEFAULT 0, created_at INTEGER, updated_at INTEGER
  );`);
  fixture.scope.mockResolvedValue({ ownerUserId: 'account-b' });
  fixture.select.mockImplementation((fields) => ({
    from: (table: typeof userPreferences) => ({
      where: (condition: SQL) => ({
        limit: async (size: number) => {
          const snapshot = await fixture.db.select(fields).from(table).where(condition).limit(size);
          await fixture.afterRead?.();
          return snapshot;
        },
      }),
    }),
  }));
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    PUT(new NextRequest(new Request(new URL(url, 'http://localhost'), init))));
});

afterEach(() => {
  fixture.sqlite.exec('DROP TABLE user_preferences');
  vi.unstubAllGlobals();
});

test('a queued EQ save cannot write to the new account or the old account', async () => {
  await expect(putUserPreferences({ playbackEq: { enabled: true, lowDb: 0, midDb: 5, highDb: 0, deess: false } },
    { expectedAccountId: 'account-a' })).rejects.toThrow('The signed-in account changed');
  expect(fixture.select).not.toHaveBeenCalled();
  expect(fixture.write).not.toHaveBeenCalled();
});

test('matching the account permits normal writes; legacy payloads keep cookie ownership', async () => {
  await expect(putUserPreferences({ audioPlayerSpeed: 1.5 }, { expectedAccountId: 'account-b' }))
    .resolves.toMatchObject({ applied: true, preferences: { audioPlayerSpeed: 1.5 } });
  await expect(putUserPreferences({ audioPlayerSpeed: 1.75 }))
    .resolves.toMatchObject({ applied: true, preferences: { audioPlayerSpeed: 1.75 } });
  expect(fixture.sqlite.prepare('SELECT user_id FROM user_preferences').all()).toEqual([{ user_id: 'account-b' }]);
});

test.each([false, true])('same-time disjoint writes preserve both settings with an existing row: %s', async (hasRow) => {
  if (hasRow) await putUserPreferences({ audioPlayerSpeed: 1.5 }, { clientUpdatedAtMs: 100 });
  let reads = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  fixture.afterRead = async () => {
    if (++reads === 2) release();
    if (reads <= 2) await barrier;
  };
  const playbackEq = { enabled: true, lowDb: 0, midDb: 5, highDb: 0, deess: false };
  const results = await Promise.all([
    putUserPreferences({ playbackEq }, { clientUpdatedAtMs: 101 }),
    putUserPreferences({ readerSharing: 'ask' }, { clientUpdatedAtMs: 101 }),
  ]);
  expect(results.map((result) => result.applied)).toEqual([true, true]);
  fixture.afterRead = undefined;
  const response = await GET(new NextRequest('http://localhost/api/user/state/preferences'));
  expect(await response.json()).toMatchObject({ preferences: { playbackEq, readerSharing: 'ask' } });
  expect(reads).toBe(3);
});

test('a stale request still cannot replace newer account preferences', async () => {
  await putUserPreferences({ audioPlayerSpeed: 1.5 }, { clientUpdatedAtMs: 101 });
  const late = await putUserPreferences({ audioPlayerSpeed: 1.25 }, { clientUpdatedAtMs: 100 });
  expect(late).toMatchObject({ applied: false, clientUpdatedAtMs: 101, preferences: { audioPlayerSpeed: 1.5 } });
});

test('a GET normalization rewrite cannot overwrite a newer PUT', async () => {
  fixture.sqlite.prepare('INSERT INTO user_preferences (user_id, data_json, client_updated_at_ms) VALUES (?, ?, ?)')
    .run('account-b', JSON.stringify({ audioPlayerSpeed: 1.5, _meta: {} }), 100);
  fixture.afterRead = async () => {
    fixture.afterRead = undefined;
    await putUserPreferences({ readerSharing: 'ask' }, { clientUpdatedAtMs: 101 });
  };
  await GET(new NextRequest('http://localhost/api/user/state/preferences'));
  const response = await GET(new NextRequest('http://localhost/api/user/state/preferences'));
  expect(await response.json()).toMatchObject({
    preferences: { audioPlayerSpeed: 1.5, readerSharing: 'ask' },
    clientUpdatedAtMs: 101,
  });
});
