import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { closeAppDatabase } from './helpers/close-app-database';

const identity = vi.hoisted(() => ({ userId: 'annotation-transaction-' + crypto.randomUUID() }));
vi.mock('@/lib/server/auth/auth', () => ({ requireAuthContext: async () => ({ userId: identity.userId }) }));
vi.mock('@/lib/server/storage/s3', () => ({ isS3Configured: () => true }));
import { PATCH } from '@/app/api/documents/[id]/bookmarks/route';
import { editBookmarksAtomically } from '@/lib/server/documents/bookmarks';

const sql = new Database(process.env.SQLITE_DB_PATH!);
const documentId = crypto.randomUUID().replaceAll('-', '').padEnd(64, 'a');
const ctx = { params: Promise.resolve({ id: documentId }) };
const input = (id = crypto.randomUUID()) => ({ id, segmentKey: 'segment', segmentOrdinal: 0,
  endSegmentKey: 'segment', endSegmentOrdinal: 0, startOffset: 0, endOffset: 10, snippet: 'Ten letters' });
const edit = (body: unknown) => PATCH(new NextRequest('http://localhost/api/documents/' + documentId + '/bookmarks', {
  method: 'PATCH', body: JSON.stringify(body),
}), ctx);

beforeAll(() => {
  sql.prepare('INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run(identity.userId, 'Transaction reader', identity.userId + '@example.test', 0, Date.now(), Date.now());
  sql.prepare('INSERT INTO documents (id,user_id,name,type,size,last_modified,file_path) VALUES (?,?,?,?,?,?,?)')
    .run(documentId, identity.userId, 'Annotations', 'txt', 10, 1, documentId);
});

afterAll(async () => {
  await closeAppDatabase();
  sql.prepare('DELETE FROM user_document_bookmarks WHERE user_id=?').run(identity.userId);
  sql.prepare('DELETE FROM documents WHERE user_id=?').run(identity.userId);
  sql.prepare('DELETE FROM user WHERE id=?').run(identity.userId);
  sql.close();
});

beforeEach(() => { sql.prepare('DELETE FROM user_document_bookmarks WHERE user_id=?').run(identity.userId); });

test('the real transaction adapter serializes edits of an empty highlight set', async () => {
  const results = await Promise.all([edit({ expected: [], replacements: [input()] }), edit({ expected: [], replacements: [input()] })]);
  expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
  expect(sql.prepare('SELECT COUNT(*) AS count FROM user_document_bookmarks WHERE user_id=?').get(identity.userId)).toEqual({ count: 1 });
});

test('the real transaction rolls back a deletion and successful insertion before a later collision', async () => {
  const { POST } = await import('@/app/api/documents/[id]/bookmarks/route');
  expect((await POST(new NextRequest('http://localhost', { method: 'POST', body: JSON.stringify(input()) }), ctx)).status).toBe(201);
  const { GET } = await import('@/app/api/documents/[id]/bookmarks/route');
  const { bookmarks } = await (await GET(new NextRequest('http://localhost'), ctx)).json();
  const bookmarkId = crypto.randomUUID();
  sql.prepare('INSERT INTO user_document_bookmarks (id,user_id,document_id,segment_key,segment_ordinal,snippet,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(bookmarkId, identity.userId, documentId, 'location', 0, 'Location', 1, 1);
  const fresh = input();
  const result = await edit({ expected: bookmarks, replacements: [fresh, input(bookmarkId)] });
  expect(result.status).toBe(500);
  const rows = sql.prepare('SELECT id FROM user_document_bookmarks WHERE user_id=? ORDER BY id').all(identity.userId);
  expect(rows).toEqual([bookmarks[0].id, bookmarkId].sort().map((id) => ({ id })));
});

test('a stale ownership check never enters the edit callback', async () => {
  const mutation = vi.fn();
  await expect(editBookmarksAtomically(documentId, 'former-owner', mutation)).rejects.toThrow('no longer available');
  expect(mutation).not.toHaveBeenCalled();
});
