import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: null as unknown, sqlite: null as unknown as import('better-sqlite3').Database,
  userId: 'owner' as string | null, blobs: new Map<string, Buffer>(), receipts: new Map<string, unknown>(), leases: new Set<string>(), leaseExpired: false,
  parse: vi.fn(), article: vi.fn(), conversion: vi.fn(), workerAvailable: false, admit: vi.fn(),
}));
vi.mock('next/server', async original => ({ ...await original<typeof import('next/server')>(), after: () => undefined }));
vi.mock('@openreader/database', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/server/auth/auth', () => ({ getAuthContext: async () => ({ userId: state.userId, user: { isAnonymous: false } }), getTrustedOrigins: () => ['http://localhost'] }));
vi.mock('@/lib/server/storage/s3', () => ({ isS3Configured: () => true, getBrowserStorageTransport: () => 'proxy' }));
vi.mock('@/lib/server/runtime-config', () => ({ getResolvedRuntimeConfig: async () => ({ maxUploadMb: 10, computeLimitPolicies: { actions: { document_intake: { enabled: false } } } }) }));
vi.mock('@/lib/server/documents/web-loader', () => ({ fetchUrlSource: state.article }));
vi.mock('@/lib/server/documents/previews', () => ({ enqueueDocumentPreview: async () => undefined }));
vi.mock('@/lib/server/tts/segments-cache', () => ({ deleteDocumentTtsSegmentCache: async () => undefined }));
vi.mock('@/lib/server/documents/blob-lease', () => ({
  withDocumentBlobLease: async (_id: string, run: () => Promise<unknown>) => run(),
  tryAcquireDocumentBlobLease: async (key: string) => {
    if (state.leases.has(key)) return null;
    state.leases.add(key);
    return { owner: key, release: async () => { state.leases.delete(key); } };
  },
  renewDocumentBlobLease: async (key: string) => state.leases.has(key) && !state.leaseExpired,
}));
vi.mock('@/lib/server/compute-limits/run-admitted', async original => ({
  ...await original<typeof import('@/lib/server/compute-limits/run-admitted')>(), createAdmittedComputeOperation: state.admit,
}));
vi.mock('@/lib/server/pdf-parse/operation', () => ({ resolveCurrentPdfParse: state.parse, createOrReuseCurrentPdfParseOperation: vi.fn() }));
vi.mock('@/lib/server/compute-worker/client', () => ({ isComputeWorkerAvailable: () => state.workerAvailable, isComputeWorkerUnavailableError: (error: Error) => error.message === 'worker down',
  getComputeWorkerClient: () => ({ resolveDocumentConversion: state.conversion }),
}));
vi.mock('@/lib/server/documents/blobstore', () => {
  const key = (id: string, owner: string) => `temp:${owner}:${id}`;
  const missing = () => Object.assign(new Error('missing'), { code: 'NoSuchKey' });
  return {
    TEMP_DOCUMENT_UPLOAD_TTL_MS: 86400000,
    isValidDocumentId: (id: string) => /^[a-f0-9]{64}$/.test(id),
    isValidTempUploadToken: (id: string) => /^[0-9a-f-]{36}$/.test(id),
    isMissingBlobError: (error: { code?: string }) => error?.code === 'NoSuchKey',
    isDocumentBlobIntegrityError: () => false, isPreconditionFailed: () => false,
    getTempDocumentFinalizeReceipt: async (id: string, owner: string) => state.receipts.get(key(id, owner)) ?? null,
    putTempDocumentFinalizeReceipt: async (id: string, owner: string, _ns: unknown, bytes: Buffer) => { state.receipts.set(key(id, owner), JSON.parse(bytes.toString())); },
    putTempDocumentBlob: async (id: string, owner: string, bytes: Buffer) => { state.blobs.set(key(id, owner), bytes); },
    headTempDocumentBlob: async (id: string, owner: string) => {
      const bytes = state.blobs.get(key(id, owner)); if (!bytes) throw missing();
      return { contentLength: bytes.length, contentType: 'text/plain', lastModified: Date.now() };
    },
    getTempDocumentBlob: async (id: string, owner: string) => { const bytes = state.blobs.get(key(id, owner)); if (!bytes) throw missing(); return bytes; },
    headDocumentBlob: async (id: string) => { const bytes = state.blobs.get(id); if (!bytes) throw missing(); return { contentLength: bytes.length, contentType: 'text/plain' }; },
    copyTempDocumentBlobToDocument: async (id: string, owner: string, document: string) => { state.blobs.set(document, state.blobs.get(key(id, owner))!); },
    verifyDocumentBlobIntegrity: async (id: string, _ns: unknown, expected?: number) => {
      const bytes = state.blobs.get(id); if (!bytes) throw missing();
      if (createHash('sha256').update(bytes).digest('hex') !== id || (expected !== undefined && bytes.length !== expected)) throw new Error('integrity mismatch');
      return bytes.length;
    },
    deleteTempDocumentUpload: async (id: string, owner: string) => { state.blobs.delete(key(id, owner)); },
  };
});

import { ComputeAdmissionLimitedError } from '@/lib/server/compute-limits/run-admitted';
import { responseProblems } from './support/openapi-schema';
import { GET as list, POST as create, PATCH as move } from '@/app/api/v1/documents/route';
import { GET as read, PATCH as update } from '@/app/api/v1/documents/[id]/route';
import { POST as prepare } from '@/app/api/v1/uploads/route';
import { GET as uploadStatus } from '@/app/api/v1/uploads/[uploadId]/route';
import { PUT as transfer } from '@/app/api/v1/uploads/[uploadId]/file/route';
import { signUploadLink } from '@/lib/server/documents/upload-links';
import { safeDocumentName } from '@/lib/server/documents/utils';
import { foldLibraryText, libraryNaturalKey } from '@openreader/database/library-text';

function request(path: string, method = 'GET', body?: unknown) {
  return new NextRequest(`http://localhost${path}`, { method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const uploadParams = (uploadId: string) => ({ params: Promise.resolve({ uploadId }) });
function insert(id: string, owner = 'owner', name = 'notes.txt', type = 'html') {
  state.sqlite.prepare('insert into documents (id,user_id,name,type,size,last_modified,file_path) values (?,?,?,?,?,?,?)').run(id, owner, name, type, 1, 1, id);
}

beforeEach(() => {
  vi.stubEnv('BASE_URL', 'http://localhost:3003');
  state.userId = 'owner'; state.blobs.clear(); state.receipts.clear(); state.leases.clear(); state.leaseExpired = false; state.workerAvailable = false;
  state.admit.mockReset().mockImplementation(async (input: { create: () => Promise<unknown> }) => input.create());
  state.article.mockReset().mockResolvedValue({ kind: 'page', title: 'An article', content: '# Imported article', author: 'Article Author', language: 'de' });
  state.parse.mockReset().mockResolvedValue({ artifact: { objectKey: 'parsed' }, operation: null });
  state.sqlite = new Database(':memory:');
  state.sqlite.function('openreader_fold', { deterministic: true }, foldLibraryText);
  state.sqlite.function('openreader_natural_key', { deterministic: true }, libraryNaturalKey);
  state.sqlite.exec(`
    create table documents (id text, user_id text, name text, type text, size integer, last_modified integer, file_path text, folder_id text,
      recently_opened_at integer, author text, language text, created_at integer, primary key(id,user_id));
    create table user_document_progress (user_id text, document_id text, progress real, updated_at integer);
    create table user_folders (id text, user_id text, name text, position integer, created_at integer, updated_at integer);
  `);
  state.db = drizzle(state.sqlite);
});
afterEach(() => { state.sqlite.close(); vi.unstubAllEnvs(); });

test('lists only owned documents with stable cursors, literal search and folder filtering', async () => {
  insert('a'.repeat(64), 'owner', '100% notes.txt'); insert('b'.repeat(64)); insert('c'.repeat(64), 'other');
  const first = await (await list(request('/api/v1/documents?limit=1'))).json();
  expect(first.data).toHaveLength(1); expect(first.nextCursor).toBe('a'.repeat(64));
  expect(first).not.toHaveProperty('sort');
  const next = await (await list(request(`/api/v1/documents?limit=1&cursor=${first.nextCursor}`))).json();
  expect(next.data[0].id).toBe('b'.repeat(64)); expect(next.nextCursor).toBeNull();
  const search = await (await list(request('/api/v1/documents?q=%25'))).json();
  expect(search.data.map((doc: { name: string }) => doc.name)).toEqual(['100% notes.txt']);
  expect((await (await list(request('/api/v1/documents?folderId=missing'))).json()).data).toEqual([]);
});

test('filters before paging, searches author and title, and summarizes the caller’s library only', async () => {
  const ids = ['a', 'b', 'c', 'd'].map(char => char.repeat(64));
  insert(ids[0], 'owner', 'Chapter 10.pdf', 'pdf');
  insert(ids[1], 'owner', 'Chapter 2.pdf', 'pdf');
  insert(ids[2], 'owner', 'Chapter 1.txt');
  insert(ids[3], 'other', 'Chapter 0.pdf', 'pdf');
  state.sqlite.prepare("update documents set author='Émily Brontë', folder_id='shelf' where type='pdf'").run();
  state.sqlite.prepare('insert into user_document_progress values (?,?,?,?)').run('owner', ids[1], 0, 1);
  const options = 'type=pdf&folderId=shelf&search=library&q=CHAPTER+bronte&sort=name&limit=1';
  const first = await (await list(request('/api/v1/documents?' + options + '&summary=true'))).json();
  expect(first.data.map((doc: { id: string }) => doc.id)).toEqual([ids[1]]);
  expect(first.summary).toEqual({ total: 2, bytes: 2, byType: { pdf: 2, html: 1 }, byFolder: { shelf: 2 } });
  const next = await (await list(request('/api/v1/documents?' + options + '&cursor=' + first.nextCursor))).json();
  expect(next.data.map((doc: { id: string }) => doc.id)).toEqual([ids[0]]);
  expect(next).not.toHaveProperty('summary');
  expect(next.nextCursor).toBeNull();
  expect((await list(request('/api/v1/documents?' + options + '&direction=desc&cursor=' + first.nextCursor))).status).toBe(400);
  const unread = await (await list(request('/api/v1/documents?' + options + '&status=unread'))).json();
  expect(unread.data.map((doc: { id: string }) => doc.id)).toEqual([ids[0]]);
  const reading = await (await list(request('/api/v1/documents?' + options + '&status=reading'))).json();
  expect(reading.data.map((doc: { id: string }) => doc.id)).toEqual([ids[1]]);
});

test('sorted cursors keep stable ties and remain usable when the anchor is deleted', async () => {
  const [a, b, c] = ['a', 'b', 'c'].map(char => char.repeat(64));
  insert(a, 'owner', 'Same'); insert(b, 'owner', 'Same'); insert(c, 'owner', 'Other');
  state.sqlite.prepare('update documents set created_at=5 where id in (?,?)').run(a, b);
  state.sqlite.prepare('update documents set created_at=2, last_modified=500, recently_opened_at=40 where id=?').run(c);
  const endpoint = '/api/v1/documents?limit=1&sort=added';
  const first = await (await list(request(endpoint))).json();
  expect(first.sort).toBe('added');
  expect(first.data[0].id).toBe(a);
  state.sqlite.prepare('delete from documents where id=?').run(a);
  const next = await (await list(request(endpoint + '&cursor=' + first.nextCursor))).json();
  expect(next.data[0].id).toBe(b);
  expect((await (await list(request(endpoint + '&cursor=' + next.nextCursor))).json()).data[0].id).toBe(c);
  const opened = await (await list(request('/api/v1/documents?sort=opened&direction=asc&openedOnly=true'))).json();
  expect(opened.data.map((doc: { id: string }) => doc.id)).toEqual([c]);
});

test('creates text and URL documents directly on the server with canonical identities and metadata', async () => {
  const text = 'A new document created directly through the public API.';
  const response = await create(request('/api/v1/documents', 'POST', { source: { type: 'text', text }, name: 'new.txt' }));
  expect(response.status).toBe(201);
  const document = await response.json();
  expect(document.id).toBe(createHash('sha256').update(text).digest('hex'));
  expect(document.status).toBe('ready'); expect(document.fileUrl).toContain(document.id);
  const imported = await (await create(request('/api/v1/documents', 'POST', { source: { type: 'url', url: 'https://example.test/article' } }))).json();
  expect(imported).toMatchObject({ name: 'An_article.md', author: 'Article Author', language: 'de' });
  expect(state.article).toHaveBeenCalledWith('https://example.test/article', expect.any(Number));
  // A linked file keeps its format, and a requested name keeps the file's extension.
  state.article.mockResolvedValueOnce({ kind: 'file', bytes: Buffer.from('Plain linked text.'), name: 'notes.txt' });
  const linked = await (await create(request('/api/v1/documents', 'POST', { source: { type: 'url', url: 'https://example.test/notes.txt' }, name: 'Reading list' }))).json();
  expect(linked).toMatchObject({ name: 'Reading list.txt', status: 'ready' });
});

test('a long name is shortened before its extension, which decides the document type', () => {
  const name = safeDocumentName(`${'a'.repeat(300)}.pdf`, 'document.pdf');
  expect(name).toHaveLength(240);
  expect(name.endsWith('a.pdf')).toBe(true);
  expect(safeDocumentName('short.epub', 'document.epub')).toBe('short.epub');
});

test('a signed upload link sends one upload\'s bytes once without a session, for its owner only', async () => {
  const prepared = await (await prepare(request('/api/v1/uploads', 'POST', { name: 'linked.txt', size: 5 }))).json();
  const { query } = signUploadLink('owner', prepared.id);
  state.userId = null;
  const put = (search: string, id = prepared.id) => transfer(new NextRequest(`http://localhost/api/v1/uploads/${id}/file?${search}`, { method: 'PUT', body: 'hello' }), uploadParams(id));
  expect((await put(query.replace(/signature=[^&]+/, 'signature=AAAA'))).status).toBe(403);
  expect((await put(signUploadLink('other', prepared.id).query)).status).toBe(404);
  expect((await put(query.replace(/owner=[^&]+/, `owner=${Buffer.from('other').toString('base64url')}`))).status).toBe(403);
  expect((await put(signUploadLink('owner', prepared.id, Date.now() - 31 * 60 * 1000).query)).status).toBe(403);
  expect((await put(query)).status).toBe(204);
  // Used once, so the file can't be replaced before it is added.
  const again = await put(query);
  expect(again.status).toBe(409);
  expect((await again.json()).error.code).toBe('UPLOAD_ALREADY_RECEIVED');
  state.userId = 'owner';
  const created = await create(request('/api/v1/documents', 'POST', { source: { type: 'upload', uploadId: prepared.id } }));
  expect(created.status).toBe(201);
});

test('a signed upload is claimed for its whole transfer, and a failed transfer frees the link', async () => {
  const prepared = await (await prepare(request('/api/v1/uploads', 'POST', { name: 'claimed.txt', size: 5 }))).json();
  const { query } = signUploadLink('owner', prepared.id);
  state.userId = null;
  const put = (body: string) => transfer(new NextRequest(`http://localhost/api/v1/uploads/${prepared.id}/file?${query}`, { method: 'PUT', body }), uploadParams(prepared.id));
  // A transfer in flight holds the claim: a second PUT and a submit are both refused.
  state.leases.add(`upload:${prepared.id}`);
  const second = await put('hello');
  expect(second.status).toBe(409);
  expect((await second.json()).error.code).toBe('UPLOAD_IN_PROGRESS');
  state.userId = 'owner';
  const early = await create(request('/api/v1/documents', 'POST', { source: { type: 'upload', uploadId: prepared.id } }));
  expect(early.status).toBe(409);
  expect((await early.json()).error.code).toBe('UPLOAD_IN_PROGRESS');
  state.leases.clear();
  state.userId = null;
  // A short body fails and releases the claim without using up the link.
  expect((await put('hel')).status).toBe(400);
  expect(state.leases.size).toBe(0);
  expect((await put('hello')).status).toBe(204);
  // The owner's own session can't replace a file that arrived through the link either.
  state.userId = 'owner';
  const replaced = await transfer(new NextRequest(`http://localhost${prepared.url}`, { method: 'PUT', body: 'other' }), uploadParams(prepared.id));
  expect(replaced.status).toBe(409);
  expect((await replaced.json()).error.code).toBe('UPLOAD_ALREADY_RECEIVED');
  expect((await create(request('/api/v1/documents', 'POST', { source: { type: 'upload', uploadId: prepared.id } }))).status).toBe(201);
  expect(state.leases.size).toBe(0);
});

test('a request whose upload lease expired writes nothing', async () => {
  const prepared = await (await prepare(request('/api/v1/uploads', 'POST', { name: 'expired.txt', size: 5 }))).json();
  const { query } = signUploadLink('owner', prepared.id);
  const submit = () => create(request('/api/v1/documents', 'POST', { source: { type: 'upload', uploadId: prepared.id } }));
  // The lease lapses mid-transfer, so the link writes no file and stays usable.
  state.userId = null;
  state.leaseExpired = true;
  const put = () => transfer(new NextRequest(`http://localhost/api/v1/uploads/${prepared.id}/file?${query}`, { method: 'PUT', body: 'hello' }), uploadParams(prepared.id));
  const lapsed = await put();
  expect(lapsed.status).toBe(409);
  expect((await lapsed.json()).error.code).toBe('UPLOAD_IN_PROGRESS');
  expect(state.blobs.size).toBe(0);
  state.leaseExpired = false;
  expect((await put()).status).toBe(204);
  // A submit that loses its lease leaves the receipt unsubmitted.
  state.userId = 'owner';
  state.leaseExpired = true;
  const stale = await submit();
  expect(stale.status).toBe(409);
  expect((await stale.json()).error.code).toBe('UPLOAD_IN_PROGRESS');
  expect((await (await uploadStatus(request(`/api/v1/uploads/${prepared.id}`), uploadParams(prepared.id))).json()).status).toBe('pending');
  state.leaseExpired = false;
  expect((await submit()).status).toBe(201);
  expect(state.leases.size).toBe(0);
});

test('prepared upload ownership, bounded transfer and repeated status lead to one verified document', async () => {
  const prepared = await (await prepare(request('/api/v1/uploads', 'POST', { name: 'upload.txt', size: 5, contentType: 'text/plain' }))).json();
  state.userId = 'other';
  expect((await uploadStatus(request(`/api/v1/uploads/${prepared.id}`), uploadParams(prepared.id))).status).toBe(404);
  state.userId = 'owner';
  // A session transfer also holds the upload's claim while it runs.
  state.leases.add(`upload:${prepared.id}`);
  const busy = await transfer(new NextRequest(`http://localhost${prepared.url}`, { method: 'PUT', body: 'hello' }), uploadParams(prepared.id));
  expect((await busy.json()).error.code).toBe('UPLOAD_IN_PROGRESS');
  state.leases.clear();
  const sent = await transfer(new NextRequest(`http://localhost${prepared.url}`, { method: 'PUT', body: 'hello' }), uploadParams(prepared.id));
  expect(sent.status).toBe(204);
  const created = await create(request('/api/v1/documents', 'POST', { source: { type: 'upload', uploadId: prepared.id } }));
  expect(created.status).toBe(201);
  const document = await created.json();
  const status = await (await uploadStatus(request(`/api/v1/uploads/${prepared.id}`), uploadParams(prepared.id))).json();
  expect(status).toMatchObject({ status: 'ready', document: { id: document.id } });
  expect(state.sqlite.prepare('select count(*) as count from documents').get()).toEqual({ count: 1 });
  state.blobs.set(document.id, Buffer.from('corrupt'));
  expect((await uploadStatus(request(`/api/v1/uploads/${prepared.id}`), uploadParams(prepared.id))).status).toBe(503);
});

test('a repeated upload commit must ask for the same folder', async () => {
  state.sqlite.prepare('insert into user_folders (id,user_id) values (?,?)').run('shelf', 'owner');
  const prepared = await (await prepare(request('/api/v1/uploads', 'POST', { name: 'upload.txt', size: 5 }))).json();
  await transfer(new NextRequest(`http://localhost${prepared.url}`, { method: 'PUT', body: 'hello' }), uploadParams(prepared.id));
  const commit = (folderId: string | null) => create(request('/api/v1/documents', 'POST', { source: { type: 'upload', uploadId: prepared.id }, folderId }));
  expect((await commit('shelf')).status).toBe(201);
  expect((await commit('shelf')).status).toBe(201);
  const moved = await commit(null);
  expect(moved.status).toBe(409);
  expect(await moved.json()).toMatchObject({ error: { code: 'UPLOAD_ALREADY_SUBMITTED' } });
  expect(state.sqlite.prepare('select folder_id from documents').get()).toEqual({ folder_id: 'shelf' });
});

test('document reads and mutations enforce ownership and do not change reader recency', async () => {
  const id = 'a'.repeat(64); insert(id); insert('b'.repeat(64), 'other');
  expect((await read(request(`/api/v1/documents/${'b'.repeat(64)}`), params('b'.repeat(64)))).status).toBe(404);
  expect((await read(request(`/api/v1/documents/${id}`), params(id))).status).toBe(200);
  expect(state.sqlite.prepare('select recently_opened_at from documents where id=?').get(id)).toEqual({ recently_opened_at: null });
  const changed = await update(request(`/api/v1/documents/${id}`, 'PATCH', { name: 'renamed.txt' }), params(id));
  expect((await changed.json()).name).toBe('renamed.txt');
  state.sqlite.prepare('insert into user_folders (id,user_id) values (?,?)').run('folder', 'owner');
  expect((await move(request('/api/v1/documents', 'PATCH', { ids: [id], folderId: 'folder' }))).status).toBe(200);
  expect((await move(request('/api/v1/documents', 'PATCH', { ids: [id, 'b'.repeat(64)], folderId: null }))).status).toBe(404);
});

test('PDF status reads reflect worker operations without creating reading plans', async () => {
  const id = 'a'.repeat(64); insert(id, 'owner', 'book.pdf', 'pdf');
  state.parse.mockResolvedValue({ artifact: null, operation: { opId: 'parse', status: 'running' } });
  expect(await (await read(request(`/api/v1/documents/${id}`), params(id))).json()).toMatchObject({ status: 'processing', operationId: 'parse' });
  state.parse.mockResolvedValue({ artifact: null, operation: { opId: 'parse', status: 'failed', error: { message: 'parse failed' } } });
  expect(await (await read(request(`/api/v1/documents/${id}`), params(id))).json()).toMatchObject({ status: 'failed', error: 'parse failed' });
});

test('unauthenticated requests and malformed pagination return public errors', async () => {
  state.userId = null;
  expect((await list(request('/api/v1/documents'))).status).toBe(401);
  state.userId = 'owner';
  const invalid = await list(request('/api/v1/documents?limit=0'));
  expect(invalid.status).toBe(400); expect(await invalid.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } });
});

test('rejects oversized JSON and malformed control bodies before creating a document', async () => {
  const oversized = await create(request('/api/v1/documents', 'POST', {
    source: { type: 'text', text: 'x'.repeat(3 * 1024 * 1024) },
  }));
  expect(oversized.status).toBe(413);
  expect(await oversized.json()).toMatchObject({ error: { code: 'REQUEST_TOO_LARGE' } });
  const malformed = await create(new NextRequest('http://localhost/api/v1/documents', { method: 'POST', body: '{' }));
  expect(malformed.status).toBe(400);
  expect(state.sqlite.prepare('select count(*) as count from documents').get()).toEqual({ count: 0 });
});

describe('PDF status', () => {
  const id = 'd'.repeat(64);
  const status = async () => (await read(request(`/api/v1/documents/${id}`), params(id))).json();
  beforeEach(() => insert(id, 'owner', 'book.pdf', 'pdf'));

  test('a PDF nobody has parsed yet is not called processing', async () => {
    state.parse.mockResolvedValue({ artifact: null, operation: null });
    expect((await status()).status).toBe('not_started');
  });

  test('a parse in progress is processing', async () => {
    state.parse.mockResolvedValue({ artifact: null, operation: { opId: 'parse', status: 'running' } });
    expect((await status()).status).toBe('processing');
  });

  test('a worker outage is unknown and does not fail the read', async () => {
    state.parse.mockRejectedValue(new Error('worker down'));
    const response = await read(request(`/api/v1/documents/${id}`), params(id));
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe('unknown');
  });

  test('other failures are not disguised as an outage', async () => {
    state.parse.mockRejectedValue(new Error('corrupt'));
    expect((await read(request(`/api/v1/documents/${id}`), params(id))).ok).toBe(false);
  });
});

describe('committing an uploaded PDF', () => {
  async function commit() {
    const prepared = await (await prepare(request('/api/v1/uploads', 'POST', { name: 'book.pdf', size: 5 }))).json();
    await transfer(new NextRequest(`http://localhost${prepared.url}`, { method: 'PUT', body: 'hello' }), uploadParams(prepared.id));
    state.workerAvailable = true;
    return { prepared, created: await create(request('/api/v1/documents', 'POST', { source: { type: 'upload', uploadId: prepared.id } })) };
  }

  test('a compute limit does not lose the document that was just stored', async () => {
    state.parse.mockResolvedValue({ artifact: null, operation: null });
    state.admit.mockRejectedValue(new ComputeAdmissionLimitedError(90_000));
    const { created } = await commit();
    expect(created.status).toBe(201);
    expect((await created.json()).status).toBe('not_started');
    expect(state.sqlite.prepare('select count(*) as count from documents').get()).toEqual({ count: 1 });
  });

  test('a worker outage does not lose it either', async () => {
    state.parse.mockRejectedValue(new Error('worker down'));
    const { created } = await commit();
    expect(created.status).toBe(201);
    expect((await created.json()).status).toBe('unknown');
  });
});

test('responses match the published specification', async () => {
  const id = 'e'.repeat(64); insert(id);
  const expectations: Array<[Parameters<typeof responseProblems>[0], string, Response]> = [
    ['/documents', 'get', await list(request('/api/v1/documents'))],
    ['/documents/{id}', 'get', await read(request(`/api/v1/documents/${id}`), params(id))],
    ['/documents/{id}', 'get', await read(request(`/api/v1/documents/${'f'.repeat(64)}`), params('f'.repeat(64)))],
    ['/documents', 'post', await create(request('/api/v1/documents', 'POST', { source: { type: 'text', text: 'Published shape.' }, name: 'shape.txt' }))],
    ['/uploads', 'post', await prepare(request('/api/v1/uploads', 'POST', { name: 'shape.txt', size: 5 }))],
    ['/uploads', 'post', await prepare(request('/api/v1/uploads', 'POST', { name: 'shape.txt', size: 0 }))],
  ];
  for (const [route, method, response] of expectations) {
    expect(responseProblems(route, method, response.status, await response.json()), `${method} ${route} ${response.status}`).toEqual([]);
  }
});
