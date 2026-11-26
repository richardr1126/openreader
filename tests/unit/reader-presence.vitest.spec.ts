import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: null as unknown, sqlite: null as unknown as import('better-sqlite3').Database, userId: 'owner' as string | null,
  apps: vi.fn(), publish: vi.fn(), read: vi.fn(), remove: vi.fn(), workerAvailable: true,
}));
vi.mock('@openreader/database', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/server/auth/auth', () => {
  const getAuthContext = async () => ({ userId: state.userId, user: { isAnonymous: false } });
  return { getAuthContext, getTrustedOrigins: () => ['http://localhost'],
    requireAuthContext: async () => (state.userId ? getAuthContext() : Response.json({ error: 'Unauthorized' }, { status: 401 })) };
});
vi.mock('@/lib/server/auth/connected-apps', () => ({ listConnectedApps: state.apps }));
vi.mock('@/lib/server/documents/search', () => ({
  readerPositionUrl: (document: { id: string; type: string }, segmentKey: string | null, page: number | null = null) =>
    `http://localhost/${document.type}/${document.id}${segmentKey ? `?at=${segmentKey}` : page ? `?page=${page}` : ''}`,
}));
vi.mock('@/lib/server/compute-worker/client', () => ({
  isComputeWorkerAvailable: () => state.workerAvailable,
  isComputeWorkerInvalidRequestError: (error: { status?: number }) => error.status === 400,
  isComputeWorkerUnavailableError: () => false,
  getComputeWorkerClient: () => ({ publishReaderPresence: state.publish, getReaderPresence: state.read, removeReaderPresence: state.remove }),
}));

import { DELETE, GET, PUT } from '@/app/api/reader/presence/route';
import { GET as getReader } from '@/app/api/v1/reader/route';
import { readerUserKey } from '@/lib/server/reader/presence';

const reader = { id: 'r', name: 'Reading agent', scopes: ['documents:read', 'reader:read'] };
const live = { readerId: 'view12345', documentId: 'pdf1', readerType: 'pdf', segmentKey: null, segmentOrdinal: null, page: 4,
  sentence: null, selection: 'the spice', playback: 'paused', lastCommand: null, updatedAt: 1000 };

beforeEach(() => {
  state.userId = 'owner'; state.workerAvailable = true;
  state.apps.mockReset().mockResolvedValue({ data: [reader, { id: 'o', name: 'Library app', scopes: ['documents:read'] }] });
  state.publish.mockReset().mockResolvedValue(undefined);
  state.read.mockReset().mockResolvedValue(null);
  state.remove.mockReset().mockResolvedValue(undefined);
  state.sqlite = new Database(':memory:');
  state.sqlite.exec(`
    create table documents (id text, user_id text, name text, type text, recently_opened_at integer, primary key(id,user_id));
    create table user_document_progress (user_id text, document_id text, segment_key text, segment_ordinal integer, progress real, updated_at integer);
  `);
  state.sqlite.prepare('insert into documents values (?,?,?,?,?)').run('pdf1', 'owner', 'Dune.pdf', 'pdf', 5);
  state.sqlite.prepare('insert into documents values (?,?,?,?,?)').run('epub1', 'owner', 'Emma.epub', 'epub', 9);
  state.sqlite.prepare('insert into documents values (?,?,?,?,?)').run('other', 'someone', 'Theirs.txt', 'txt', 20);
  state.sqlite.prepare('insert into user_document_progress values (?,?,?,?,?,?)').run('owner', 'epub1', 'k7', 7, 0.25, 900);
  state.db = drizzle(state.sqlite);
});
afterEach(() => state.sqlite.close());

const put = (body: unknown) => PUT(new NextRequest('http://localhost/api/reader/presence', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }));
const v1 = () => getReader(new NextRequest('http://localhost/api/v1/reader'));

test('the reader lists only apps with a reader scope, and none without a worker', async () => {
  expect(await (await GET(new NextRequest('http://localhost/api/reader/presence'))).json())
    .toEqual({ apps: [{ id: 'r', name: 'Reading agent', scopes: ['reader:read'] }] });
  state.workerAvailable = false;
  expect(await (await GET(new NextRequest('http://localhost/api/reader/presence'))).json()).toEqual({ apps: [] });
});

test('a reader view publishes under a hashed user key only while an app can see it', async () => {
  expect((await put(live)).status).toBe(204);
  expect(state.publish).toHaveBeenCalledWith(readerUserKey('owner'), live);
  expect(readerUserKey('owner')).toMatch(/^[0-9a-f]{64}$/);
  expect(readerUserKey('owner')).not.toContain('owner');

  state.apps.mockResolvedValue({ data: [] });
  expect(await (await put(live)).json()).toMatchObject({ error: { code: 'READER_SHARING_OFF' } });
  expect((await put('{')).status).toBe(400);
  expect((await put('x'.repeat(17 * 1024))).status).toBe(413);
  expect(state.publish).toHaveBeenCalledTimes(1);

  state.apps.mockResolvedValue({ data: [reader] });
  state.publish.mockRejectedValueOnce(Object.assign(new Error('bad'), { status: 400 }));
  expect(await (await put(live)).json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } });

  state.userId = null;
  expect((await put(live)).status).toBe(401);
});

test('deleting removes one view, or every view without a reader ID', async () => {
  await DELETE(new NextRequest('http://localhost/api/reader/presence?readerId=view12345', { method: 'DELETE' }));
  await DELETE(new NextRequest('http://localhost/api/reader/presence', { method: 'DELETE' }));
  expect(state.remove.mock.calls).toEqual([[readerUserKey('owner'), 'view12345'], [readerUserKey('owner'), null]]);
});

test('v1 reader returns the live view, else where the user last left off', async () => {
  state.read.mockResolvedValue(live);
  expect(await (await v1()).json()).toEqual({
    source: 'live', document: { id: 'pdf1', name: 'Dune.pdf', type: 'pdf' }, segmentKey: null, segmentOrdinal: null, page: 4,
    sentence: null, selection: 'the spice', playback: 'paused', progress: null, updatedAt: 1000, webUrl: 'http://localhost/pdf/pdf1?page=4',
  });

  // A live view of a document the user no longer has falls back to saved state.
  state.read.mockResolvedValue({ ...live, documentId: 'other' });
  expect(await (await v1()).json()).toMatchObject({ source: 'saved', document: { id: 'epub1' }, segmentKey: 'k7', segmentOrdinal: 7,
    progress: 0.25, selection: null, playback: null, webUrl: 'http://localhost/epub/epub1?at=k7' });

  state.sqlite.exec('delete from documents where user_id = \'owner\'');
  expect(await (await v1()).json()).toMatchObject({ error: { code: 'READER_EMPTY' } });
});
