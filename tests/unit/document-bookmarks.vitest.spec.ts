import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { parseBookmarkCreateBody } from '@/lib/server/documents/bookmarks';

const state = vi.hoisted(() => ({
  sqlite: null as unknown as import('better-sqlite3').Database,
  db: null as unknown,
  userId: 'reader' as string | null,
}));

vi.mock('@openreader/database', () => ({
  get db() {
    return state.db;
  },
}));
vi.mock('@openreader/database/run-in-transaction', () => ({
  runInDbTransaction: async (fn: (conn: unknown) => Promise<unknown>) => {
    state.sqlite.exec('BEGIN IMMEDIATE');
    try { const result = await fn(state.db); state.sqlite.exec('COMMIT'); return result; }
    catch (error) { state.sqlite.exec('ROLLBACK'); throw error; }
  },
}));
vi.mock('@/lib/server/auth/auth', () => ({
  requireAuthContext: vi.fn(async () => ({ userId: state.userId })),
}));
vi.mock('@/lib/server/storage/s3', () => ({ isS3Configured: () => true }));
vi.mock('@/lib/server/documents/delete-owned', () => ({ deleteOwnedDocument: vi.fn() }));

import { GET as listBookmarks, POST as createBookmark, PATCH as editHighlights } from '@/app/api/documents/[id]/bookmarks/route';
import {
  DELETE as deleteBookmark,
  PATCH as renameBookmark,
} from '@/app/api/documents/[id]/bookmarks/[bookmarkId]/route';
import { listDocumentResources } from '@/lib/server/documents/resources';

const PDF_ID = 'a'.repeat(64);
const EPUB_ID = 'b'.repeat(64);
const OTHER_USERS_ID = 'c'.repeat(64);

const migrations = ['0021_ios_parity', '0029_highlights', '0030_precise_highlights'].map((name) => readFileSync(
  join(process.cwd(), `packages/database/migrations/sqlite/${name}.sql`),
  'utf8',
));

/** The pre-migration shape of the tables the ios_parity and highlights migrations touch. */
function createDatabase(includePreciseHighlights = true) {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE user (id text PRIMARY KEY NOT NULL);
    CREATE TABLE documents (
      id text NOT NULL,
      user_id text NOT NULL REFERENCES user(id) ON DELETE cascade,
      name text NOT NULL,
      type text NOT NULL,
      size integer NOT NULL,
      last_modified integer NOT NULL,
      file_path text NOT NULL,
      folder_id text,
      recently_opened_at integer,
      created_at integer,
      PRIMARY KEY (id, user_id)
    );
    CREATE TABLE user_document_progress (
      user_id text NOT NULL,
      document_id text NOT NULL,
      reader_type text NOT NULL,
      location text NOT NULL,
      progress real,
      client_updated_at_ms integer NOT NULL DEFAULT 0,
      created_at integer,
      updated_at integer,
      PRIMARY KEY (user_id, document_id)
    );
  `);
  for (const migration of includePreciseHighlights ? migrations : migrations.slice(0, -1)) sqlite.exec(migration);
  sqlite.exec(`
    INSERT INTO user (id) VALUES ('reader'), ('someone-else');
    INSERT INTO documents (id, user_id, name, type, size, last_modified, file_path, author, language)
    VALUES
      ('${PDF_ID}', 'reader', 'paper.pdf', 'pdf', 10, 1, '${PDF_ID}', 'Ada Lovelace', 'en'),
      ('${EPUB_ID}', 'reader', 'book.epub', 'epub', 20, 2, '${EPUB_ID}', NULL, NULL),
      ('${OTHER_USERS_ID}', 'someone-else', 'theirs.pdf', 'pdf', 30, 3, '${OTHER_USERS_ID}', NULL, NULL);
  `);
  return sqlite;
}

function jsonRequest(url: string, method: string, body?: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  });
}

const docParams = (id: string) => ({ params: Promise.resolve({ id }) });
const bookmarkParams = (id: string, bookmarkId: string) => ({ params: Promise.resolve({ id, bookmarkId }) });

async function create(documentId: string, body: unknown) {
  return createBookmark(jsonRequest(`/api/documents/${documentId}/bookmarks`, 'POST', body), docParams(documentId));
}

describe('document bookmarks API', () => {
  test('migration 0030 preserves existing bookmarks and whole-passage highlights from 0029', () => {
    const legacy = createDatabase(false);
    try {
      legacy.prepare(`INSERT INTO user_document_bookmarks
        (id, user_id, document_id, segment_key, segment_ordinal, end_segment_key, end_segment_ordinal, label, snippet, created_at, updated_at)
        VALUES (?, 'reader', ?, 'k', 0, ?, ?, 'Keep this', 'Original text', 123, 456)`)
        .run('bookmark', PDF_ID, null, null);
      legacy.prepare(`INSERT INTO user_document_bookmarks
        (id, user_id, document_id, segment_key, segment_ordinal, end_segment_key, end_segment_ordinal, label, snippet, created_at, updated_at)
        VALUES (?, 'reader', ?, 'k', 0, ?, ?, 'Keep this', 'Original text', 123, 456)`)
        .run('highlight', PDF_ID, 'last', 3);
      const before = legacy.prepare('SELECT * FROM user_document_bookmarks ORDER BY id').all();
      legacy.exec(migrations.at(-1)!);
      expect(legacy.prepare('SELECT * FROM user_document_bookmarks ORDER BY id').all()).toEqual(
        before.map((row) => ({ ...row as object, start_offset: null, end_offset: null, source_texts: null })),
      );
    } finally {
      legacy.close();
    }
  });

  test('rejects replacement IDs that collide after case and whitespace normalization without changing saved marks', async () => {
    const { bookmark } = await (await create(PDF_ID, { segmentKey: 'k', segmentOrdinal: 0, endSegmentKey: 'k', endSegmentOrdinal: 0, snippet: 'Original' })).json();
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const replacement = { id, segmentKey: 'k', segmentOrdinal: 0, endSegmentKey: 'k', endSegmentOrdinal: 0, snippet: 'Replacement' };
    const response = await editHighlights(jsonRequest(`/api/documents/${PDF_ID}/bookmarks`, 'PATCH', {
      expected: [bookmark], replacements: [replacement, { ...replacement, id: ` ${id.toUpperCase()} ` }],
    }), docParams(PDF_ID));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid highlight replacements' });
    expect(state.sqlite.prepare('SELECT id, snippet FROM user_document_bookmarks').all()).toEqual([{ id: bookmark.id, snippet: 'Original' }]);
  });

  test('atomically splits a highlight, preserves metadata, and rejects a stale retry', async () => {
    const saved = await create(PDF_ID, { segmentKey: 'k', segmentOrdinal: 0, endSegmentKey: 'k', endSegmentOrdinal: 0, startOffset: 0, endOffset: 20, label: 'Note', snippet: 'Original' });
    const { bookmark } = await saved.json();
    await create(PDF_ID, { segmentKey: 'elsewhere', segmentOrdinal: 2, snippet: 'Bookmark' });
    const edit = { expected: [bookmark], replacements: [
      { id: crypto.randomUUID(), sourceId: bookmark.id, segmentKey: 'k', segmentOrdinal: 0, endSegmentKey: 'k', endSegmentOrdinal: 0, startOffset: 0, endOffset: 5, label: 'Note', snippet: 'First' },
      { id: crypto.randomUUID(), sourceId: bookmark.id, segmentKey: 'k', segmentOrdinal: 0, endSegmentKey: 'k', endSegmentOrdinal: 0, startOffset: 10, endOffset: 20, label: 'Note', snippet: 'Last' },
    ] };
    const request = () => new NextRequest(`http://localhost/api/documents/${PDF_ID}/bookmarks`, { method: 'PATCH', body: JSON.stringify(edit) });
    const response = await editHighlights(request(), { params: Promise.resolve({ id: PDF_ID }) });
    expect(response.status).toBe(200);
    const { bookmarks } = await response.json();
    expect(bookmarks).toHaveLength(3);
    expect(bookmarks.filter((row: { endSegmentKey: string | null }) => row.endSegmentKey !== null).every((row: { createdAtMs: number; label: string }) => row.createdAtMs === bookmark.createdAtMs && row.label === 'Note')).toBe(true);
    expect((await editHighlights(request(), { params: Promise.resolve({ id: PDF_ID }) })).status).toBe(409);
    expect(state.sqlite.prepare('SELECT COUNT(*) AS count FROM user_document_bookmarks').get()).toMatchObject({ count: 3 });
  });

  test('a failed replacement rolls back deletions and cannot replace a bookmark', async () => {
    const { bookmark } = await (await create(PDF_ID, { segmentKey: 'k', segmentOrdinal: 0, endSegmentKey: 'k', endSegmentOrdinal: 0, snippet: 'Original' })).json();
    const { bookmark: location } = await (await create(PDF_ID, { segmentKey: 'place', segmentOrdinal: 1, snippet: 'Location' })).json();
    const response = await editHighlights(new NextRequest(`http://localhost/api/documents/${PDF_ID}/bookmarks`, { method: 'PATCH', body: JSON.stringify({
      expected: [bookmark], replacements: [{ id: location.id, segmentKey: 'k', segmentOrdinal: 0, endSegmentKey: 'k', endSegmentOrdinal: 0, snippet: 'Collision' }],
    }) }), { params: Promise.resolve({ id: PDF_ID }) });
    expect(response.status).toBe(500);
    expect(state.sqlite.prepare('SELECT snippet FROM user_document_bookmarks ORDER BY snippet').all()).toEqual([{ snippet: 'Location' }, { snippet: 'Original' }]);
  });
  beforeEach(() => {
    state.sqlite = createDatabase();
    state.db = drizzle(state.sqlite);
    state.userId = 'reader';
  });

  afterEach(() => {
    state.sqlite.close();
  });

  test('creates, lists newest first, renames, and deletes a PDF bookmark', async () => {
    const first = await create(PDF_ID, {
      snippet: '  The   first   marked sentence. ',
      segmentKey: 'v7:abc',
      segmentOrdinal: 12,
    });
    expect(first.status).toBe(201);
    const { bookmark } = await first.json();
    expect(bookmark).toMatchObject({
      documentId: PDF_ID,
      snippet: 'The first marked sentence.',
      label: null,
      segmentKey: 'v7:abc',
      segmentOrdinal: 12,
    });

    // Distinct creation times make the newest-first order observable.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await create(PDF_ID, { segmentKey: 'v7:later', segmentOrdinal: 40, snippet: 'Later', label: 'Key idea' });

    const listed = await (await listBookmarks(jsonRequest(`/api/documents/${PDF_ID}/bookmarks`, 'GET'), docParams(PDF_ID))).json();
    expect(listed.bookmarks.map((item: { snippet: string }) => item.snippet)).toEqual(['Later', 'The first marked sentence.']);

    const renamed = await renameBookmark(
      jsonRequest(`/api/documents/${PDF_ID}/bookmarks/${bookmark.id}`, 'PATCH', { label: ' Chapter start ' }),
      bookmarkParams(PDF_ID, bookmark.id),
    );
    expect((await renamed.json()).bookmark.label).toBe('Chapter start');

    const cleared = await renameBookmark(
      jsonRequest(`/api/documents/${PDF_ID}/bookmarks/${bookmark.id}`, 'PATCH', { label: null }),
      bookmarkParams(PDF_ID, bookmark.id),
    );
    expect((await cleared.json()).bookmark.label).toBeNull();

    const deleted = await deleteBookmark(
      jsonRequest(`/api/documents/${PDF_ID}/bookmarks/${bookmark.id}`, 'DELETE'),
      bookmarkParams(PDF_ID, bookmark.id),
    );
    expect(await deleted.json()).toEqual({ deleted: true });
    const again = await deleteBookmark(
      jsonRequest(`/api/documents/${PDF_ID}/bookmarks/${bookmark.id}`, 'DELETE'),
      bookmarkParams(PDF_ID, bookmark.id),
    );
    expect(await again.json()).toEqual({ deleted: false });
  });

  test('stores only the segment position, whatever the reader type', async () => {
    const response = await create(EPUB_ID, { segmentKey: 'v7:ishmael', segmentOrdinal: 3, snippet: 'Call me Ishmael.' });
    expect(response.status).toBe(201);
    const { bookmark } = await response.json();
    expect(bookmark).toMatchObject({ segmentKey: 'v7:ishmael', segmentOrdinal: 3 });
    expect(bookmark).not.toHaveProperty('readerType');
    const columns = state.sqlite.prepare("SELECT name FROM pragma_table_info('user_document_bookmarks')").all()
      .map((row) => (row as { name: string }).name);
    expect(columns).not.toContain('reader_type');
    expect(columns).not.toContain('location');
  });

  test('a client-supplied id makes create idempotent', async () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const body = { id, segmentKey: 'k', segmentOrdinal: 0, snippet: 'Once' };
    expect((await create(PDF_ID, body)).status).toBe(201);
    const retry = await create(PDF_ID, { ...body, snippet: 'Twice' });
    expect(retry.status).toBe(200);
    expect((await retry.json()).bookmark.snippet).toBe('Once');
    expect((await create(EPUB_ID, body)).status).toBe(409);
  });

  test('stores a highlight over a run of sentences and rejects a reversed end', async () => {
    const response = await create(PDF_ID, {
      segmentKey: 'v7:a', segmentOrdinal: 4, endSegmentKey: 'v7:c', endSegmentOrdinal: 6, snippet: 'Start.',
    });
    expect(response.status).toBe(201);
    expect((await response.json()).bookmark).toMatchObject({
      segmentKey: 'v7:a', segmentOrdinal: 4, endSegmentKey: 'v7:c', endSegmentOrdinal: 6,
    });
    const plain = await (await create(PDF_ID, { segmentKey: 'k', segmentOrdinal: 0, snippet: 'x' })).json();
    expect(plain.bookmark).toMatchObject({ endSegmentKey: null, endSegmentOrdinal: null });
    expect((await create(PDF_ID, {
      segmentKey: 'v7:a', segmentOrdinal: 4, endSegmentKey: 'v7:z', endSegmentOrdinal: 3, snippet: 'x',
    })).status).toBe(400);
    expect((await create(PDF_ID, { segmentKey: 'v7:a', segmentOrdinal: 4, endSegmentOrdinal: 5, snippet: 'x' })).status).toBe(400);
  });

  test('rejects invalid input and documents the user does not own', async () => {
    expect((await create(PDF_ID, { segmentOrdinal: 0, snippet: 'x' })).status).toBe(400);
    expect((await create(PDF_ID, { segmentKey: 'k', snippet: 'x' })).status).toBe(400);
    expect((await create(OTHER_USERS_ID, { segmentKey: 'k', segmentOrdinal: 0, snippet: 'x' })).status).toBe(404);
    state.userId = null;
    expect((await create(PDF_ID, { segmentKey: 'k', segmentOrdinal: 0, snippet: 'x' })).status).toBe(401);
  });

  test('bookmarks are hard-deleted with their document row', async () => {
    await create(PDF_ID, { segmentKey: 'k', segmentOrdinal: 0, snippet: 'Gone soon' });
    state.sqlite.prepare('DELETE FROM documents WHERE id = ? AND user_id = ?').run(PDF_ID, 'reader');
    expect(state.sqlite.prepare('SELECT count(*) AS n FROM user_document_bookmarks').get()).toEqual({ n: 0 });
  });

  test('document list carries author, language, and reading progress without N+1 queries', async () => {
    state.sqlite.prepare(`
      INSERT INTO user_document_progress (user_id, document_id, segment_key, segment_ordinal, progress, updated_at)
      VALUES ('reader', ?, 'k', 2, 0.42, 1234)
    `).run(PDF_ID);
    const { data: documents } = await listDocumentResources({ userId: 'reader', isAnonymous: false, scopes: ['documents:read'] }, new URLSearchParams());
    const byId = Object.fromEntries(documents.map(doc => [doc.id, doc]));
    expect(byId[PDF_ID]).toMatchObject({
      author: 'Ada Lovelace',
      language: 'en',
      readingProgress: { fraction: 0.42, updatedAtMs: 1234 },
    });
    expect(byId[EPUB_ID].author).toBeUndefined();
    expect(byId[EPUB_ID].readingProgress).toBeUndefined();
    expect(byId[OTHER_USERS_ID]).toBeUndefined();
  });
});

describe('parseBookmarkCreateBody', () => {
  test('bounds label and snippet length and validates anchors', () => {
    const parsed = parseBookmarkCreateBody({
      segmentKey: 'k',
      segmentOrdinal: 4,
      snippet: 'x'.repeat(900),
      label: 'y'.repeat(300),
    });
    expect(parsed.ok && parsed.value.snippet.length).toBe(500);
    expect(parsed.ok && parsed.value.label?.length).toBe(200);
    expect(parseBookmarkCreateBody({ segmentKey: 'k', snippet: 'x', segmentOrdinal: -1 }).ok).toBe(false);
    expect(parseBookmarkCreateBody({ segmentKey: 'k', segmentOrdinal: 0, snippet: 'x', id: 'not-a-uuid' }).ok).toBe(false);
    expect(parseBookmarkCreateBody({ segmentKey: 'k', segmentOrdinal: 0 }).ok).toBe(false);
  });
});
