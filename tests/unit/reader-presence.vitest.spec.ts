import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: null as unknown, sqlite: null as unknown as import('better-sqlite3').Database, userId: 'owner' as string | null,
  apps: vi.fn(), send: vi.fn(), approve: vi.fn(), answer: vi.fn(), outcome: vi.fn(), read: vi.fn(), workerAvailable: true,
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
  getComputeWorkerClient: () => ({ askReaderApproval: state.approve, sendReaderCommand: state.send, answerReaderQuery: state.answer, reportReaderOutcome: state.outcome, getReaderPresence: state.read }),
  getComputeWorkerPublicBaseUrl: () => 'https://worker.example',
}));

import { verifyReaderCommandsToken } from '@openreader/tts/playback-token';

import { GET, POST, PUT } from '@/app/api/reader/presence/route';
import { GET as openStream } from '@/app/api/reader/presence/commands/route';
import { GET as getReader } from '@/app/api/v1/reader/route';
import { POST as commandReader } from '@/app/api/v1/reader/commands/route';
import { commandReader as sendCommand, readerUserKey } from '@/lib/server/reader/presence';

const reader = { id: 'r', name: 'Reading agent', scopes: ['documents:read', 'reader:read'] };
const live = { readerId: 'view12345', documentId: 'pdf1', readerType: 'pdf', segmentKey: null, segmentOrdinal: null, page: 4,
  sentence: null, selection: 'the spice', playback: 'paused', updatedAt: 1000 };
const answered = (overrides: object = {}) => {
  const { readerId, updatedAt, ...shown } = live;
  return { queryId: 'query1234', readerId, state: { ...shown, idleMs: updatedAt, ...overrides } };
};
const nothing = { readerId: 'view12345', state: null };

beforeEach(() => {
  state.userId = 'owner'; state.workerAvailable = true;
  state.apps.mockReset().mockResolvedValue({ data: [reader, { id: 'o', name: 'Library app', scopes: ['documents:read'] }] });
  state.send.mockReset().mockResolvedValue({ readerId: 'view12345', outcome: 'done' });
  state.answer.mockReset().mockResolvedValue(undefined);
  state.outcome.mockReset().mockResolvedValue(undefined);
  state.approve.mockReset().mockResolvedValue({ delivered: false, answered: false });
  state.read.mockReset().mockResolvedValue(null);
  state.sqlite = new Database(':memory:');
  state.sqlite.exec(`
    create table documents (id text, user_id text, name text, type text, recently_opened_at integer, primary key(id,user_id));
    create table user_document_progress (user_id text, document_id text, segment_key text, segment_ordinal integer, progress real, updated_at integer);
    create table document_settings (document_id text, user_id text, data_json text, primary key(document_id,user_id));
    create table user_preferences (user_id text primary key, data_json text);
  `);
  setSharingDefault('share');
  state.sqlite.prepare('insert into documents values (?,?,?,?,?)').run('pdf1', 'owner', 'Dune.pdf', 'pdf', 5);
  state.sqlite.prepare('insert into documents values (?,?,?,?,?)').run('epub1', 'owner', 'Emma.epub', 'epub', 9);
  state.sqlite.prepare('insert into documents values (?,?,?,?,?)').run('other', 'someone', 'Theirs.txt', 'txt', 20);
  state.sqlite.prepare('insert into user_document_progress values (?,?,?,?,?,?)').run('owner', 'epub1', 'k7', 7, 0.25, 900);
  state.db = drizzle(state.sqlite);
});
afterEach(() => {
  state.sqlite.close();
  vi.unstubAllEnvs();
});

function setSharingDefault(readerSharing: string | null) {
  state.sqlite.prepare('insert or replace into user_preferences values (?,?)').run('owner', JSON.stringify(readerSharing ? { readerSharing } : {}));
}
const setBookSharing = (documentId: string, shareWithApps: boolean) => state.sqlite.prepare('insert or replace into document_settings values (?,?,?)')
  .run(documentId, 'owner', JSON.stringify({ schemaVersion: 1, shareWithApps }));

const put = (body: unknown) => PUT(new NextRequest('http://localhost/api/reader/presence', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }));
const v1 = () => getReader(new NextRequest('http://localhost/api/v1/reader'));
const command = (body: unknown) => commandReader(new NextRequest('http://localhost/api/v1/reader/commands', {
  method: 'POST', headers: { origin: 'http://localhost' }, body: JSON.stringify(body) }));

test('the reader lists only apps with a reader scope, and none without a worker', async () => {
  expect(await (await GET(new NextRequest('http://localhost/api/reader/presence'))).json())
    .toEqual({ apps: [{ id: 'r', name: 'Reading agent', scopes: ['reader:read'] }] });
  state.workerAvailable = false;
  expect(await (await GET(new NextRequest('http://localhost/api/reader/presence'))).json()).toEqual({ apps: [] });
});

test('a page answers a question under a hashed user key only while an app can see it', async () => {
  const { queryId, ...body } = answered();
  expect((await put(answered())).status).toBe(204);
  expect(state.answer).toHaveBeenLastCalledWith(readerUserKey('owner'), queryId, body);
  expect(readerUserKey('owner')).toMatch(/^[0-9a-f]{64}$/);
  expect(readerUserKey('owner')).not.toContain('owner');

  state.apps.mockResolvedValue({ data: [] });
  expect(await (await put(answered())).json()).toMatchObject({ error: { code: 'READER_SHARING_OFF' } });
  expect(state.answer).toHaveBeenLastCalledWith(readerUserKey('owner'), queryId, nothing);

  state.answer.mockClear();
  expect((await put('{')).status).toBe(400);
  expect((await put('null')).status).toBe(400);
  expect((await put({ ...answered(), queryId: '../x' })).status).toBe(400);
  expect((await put({ ...answered(), state: undefined })).status).toBe(400);
  expect((await put('x'.repeat(17 * 1024))).status).toBe(413);
  expect(state.answer).not.toHaveBeenCalled();

  state.apps.mockResolvedValue({ data: [reader] });
  state.answer.mockRejectedValueOnce(Object.assign(new Error('bad'), { status: 400 }));
  expect(await (await put(answered())).json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } });

  state.userId = null;
  expect((await put(answered())).status).toBe(401);
});

test('a page that shares nothing answers so, and the state of a refused one never reaches the worker', async () => {
  expect((await put({ queryId: 'query1234', ...nothing })).status).toBe(204);
  setBookSharing('pdf1', false);
  expect(await (await put(answered())).json()).toMatchObject({ error: { code: 'DOCUMENT_NOT_SHARED' } });
  expect(await (await put(answered({ documentId: 'other' }))).json()).toMatchObject({ error: { code: 'DOCUMENT_NOT_FOUND' } });
  expect(state.answer.mock.calls).toEqual(Array(3).fill([readerUserKey('owner'), 'query1234', nothing]));
});

test('a page reports what it did with a command', async () => {
  const report = (body: object) => POST(new NextRequest('http://localhost/api/reader/presence', { method: 'POST', body: JSON.stringify(body) }));
  expect((await report({ commandId: 'command1', outcome: 'done' })).status).toBe(204);
  expect(state.outcome).toHaveBeenCalledWith(readerUserKey('owner'), 'command1', { outcome: 'done' });
  expect((await report({ commandId: 'a/b', outcome: 'done' })).status).toBe(400);
});

test('a page gets a short-lived worker address for its stream only while an app can see the reader', async () => {
  vi.stubEnv('TTS_PLAYBACK_TOKEN_SECRET', 'playback-secret');
  const open = () => openStream(new NextRequest('http://localhost/api/reader/presence/commands?readerId=view12345'));
  const { url } = await (await open()).json() as { url: string };
  const address = new URL(url);
  expect(address.origin + address.pathname).toBe('https://worker.example/v1/reader-commands/stream');
  const claims = verifyReaderCommandsToken(address.searchParams.get('token')!, 'playback-secret');
  expect(claims).toMatchObject({ userKey: readerUserKey('owner'), readerId: 'view12345' });
  expect(claims.exp - Date.now()).toBeLessThanOrEqual(60_000);
  state.apps.mockResolvedValue({ data: [] });
  expect(await (await open()).json()).toMatchObject({ error: { code: 'READER_SHARING_OFF' } });
});

test('a book left alone follows the sharing default, and its own switch wins', async () => {
  for (const fallback of [null, 'ask', 'private']) {
    setSharingDefault(fallback);
    expect(await (await put(answered())).json()).toMatchObject({ error: { code: 'DOCUMENT_NOT_SHARED' } });
    expect(await (await v1()).json()).toMatchObject({ error: { code: fallback === 'private' ? 'READER_NOT_SHARED' : 'READER_NEEDS_APPROVAL' } });
  }
  setBookSharing('pdf1', true);
  expect((await put(answered())).status).toBe(204);
  setSharingDefault('share');
  setBookSharing('pdf1', false);
  expect(await (await put(answered())).json()).toMatchObject({ error: { code: 'DOCUMENT_NOT_SHARED' } });
  expect(await (await v1()).json()).toMatchObject({ source: 'saved', document: { id: 'epub1' } });
});

test('until the user chooses, an app call asks every open page and goes on with their answer', async () => {
  setSharingDefault('ask');
  state.approve.mockImplementationOnce(async () => {
    setSharingDefault('share');
    return { delivered: true, answered: true };
  });
  expect(await (await v1()).json()).toMatchObject({ source: 'saved', document: { id: 'epub1' } });
  expect(state.approve).toHaveBeenCalledWith(readerUserKey('owner'), { id: expect.any(String), appName: 'A connected app' });

  // Once chosen, nobody is asked again.
  expect((await v1()).status).toBe(200);
  expect(state.approve).toHaveBeenCalledTimes(1);
});

test('an unanswered question leaves nothing shared, and says whether a page was open to ask', async () => {
  setSharingDefault('ask');
  state.approve.mockResolvedValueOnce({ delivered: true, answered: false });
  const waited = await (await command({ type: 'pause' })).json();
  expect(waited).toMatchObject({ error: { code: 'READER_NEEDS_APPROVAL', message: expect.stringContaining('not answered yet') } });
  const closed = await (await v1()).json();
  expect(closed).toMatchObject({ error: { code: 'READER_NEEDS_APPROVAL', message: expect.stringContaining('open OpenReader') } });
  expect(state.send).not.toHaveBeenCalled();
});

test('a tab on the library is shown to apps only when the user shares by default', async () => {
  const away = { documentId: null, readerType: null, page: null, selection: null };
  const library = { ...live, ...away };
  expect((await put(answered(away))).status).toBe(204);
  state.read.mockResolvedValue(library);
  expect(await (await v1()).json()).toMatchObject({ source: 'saved', open: 'library', document: { id: 'epub1' } });
  // play and pause need a book on screen; the library takes only goto.
  expect(await (await command({ type: 'pause' })).json()).toMatchObject({ outcome: 'not_open' });
  expect(state.send).not.toHaveBeenCalled();

  setSharingDefault('private');
  setBookSharing('epub1', true);
  expect(await (await put(answered(away))).json()).toMatchObject({ error: { code: 'DOCUMENT_NOT_SHARED' } });
  expect(state.answer).toHaveBeenLastCalledWith(readerUserKey('owner'), 'query1234', nothing);
  expect(await (await v1()).json()).toMatchObject({ source: 'saved', open: null });
});

test('v1 reader returns the live view, else where the user last left off', async () => {
  state.read.mockResolvedValue(live);
  expect(await (await v1()).json()).toEqual({
    source: 'live', open: 'reader', document: { id: 'pdf1', name: 'Dune.pdf', type: 'pdf' }, segmentKey: null, segmentOrdinal: null, page: 4,
    sentence: null, selection: 'the spice', playback: 'paused', progress: null, updatedAt: 1000, webUrl: 'http://localhost/pdf/pdf1?page=4',
  });

  // A live view of a document the user no longer has falls back to saved state.
  state.read.mockResolvedValue({ ...live, documentId: 'other' });
  expect(await (await v1()).json()).toMatchObject({ source: 'saved', document: { id: 'epub1' }, segmentKey: 'k7', segmentOrdinal: 7,
    progress: 0.25, selection: null, playback: null, webUrl: 'http://localhost/epub/epub1?at=k7' });

  state.sqlite.exec('delete from documents where user_id = \'owner\'');
  expect(await (await v1()).json()).toMatchObject({ error: { code: 'READER_EMPTY' } });
});

test('a sharing default changed while the open tabs are asked applies to the answer', async () => {
  state.read.mockImplementation(async () => {
    setSharingDefault('private');
    return null;
  });
  expect(await (await v1()).json()).toMatchObject({ error: { code: 'READER_NOT_SHARED' } });

  setSharingDefault('share');
  const book = 'd'.repeat(64);
  state.sqlite.prepare('insert into documents values (?,?,?,?,?)').run(book, 'owner', 'Book.txt', 'txt', 1);
  state.read.mockImplementation(async () => {
    setSharingDefault('private');
    return live;
  });
  expect(await (await command({ type: 'goto', documentId: book })).json()).toMatchObject({ error: { code: 'DOCUMENT_NOT_SHARED' } });
  expect(state.send).not.toHaveBeenCalled();
});

test('a document kept from connected apps never shows, live or saved, and goto refuses it', async () => {
  const keepPrivate = (documentId: string) => state.sqlite.prepare('insert into document_settings values (?,?,?)')
    .run(documentId, 'owner', JSON.stringify({ schemaVersion: 1, shareWithApps: false }));
  keepPrivate('pdf1');
  // A view that answered just before its document was made private falls back to saved state.
  state.read.mockResolvedValue(live);
  expect(await (await v1()).json()).toMatchObject({ source: 'saved', document: { id: 'epub1' } });

  // The last-opened document is private, so the one opened before it is shown.
  keepPrivate('epub1');
  state.sqlite.prepare('insert into documents values (?,?,?,?,?)').run('txt1', 'owner', 'Notes.txt', 'txt', 1);
  expect(await (await v1()).json()).toMatchObject({ source: 'saved', document: { id: 'txt1' } });

  // Past a full page of private documents, the fallback keeps looking.
  const many = state.sqlite.prepare('insert into documents values (?,?,?,?,?)');
  for (let index = 0; index < 60; index += 1) {
    many.run(`private${index}`, 'owner', `Private ${index}.txt`, 'txt', 100 + index);
    keepPrivate(`private${index}`);
  }
  expect(await (await v1()).json()).toMatchObject({ source: 'saved', document: { id: 'txt1' } });

  const journal = 'c'.repeat(64);
  state.sqlite.prepare('insert into documents values (?,?,?,?,?)').run(journal, 'owner', 'Journal.txt', 'txt', null);
  keepPrivate(journal);
  const refused = await command({ type: 'goto', documentId: journal });
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: { code: 'DOCUMENT_NOT_SHARED' } });
  expect(state.send).not.toHaveBeenCalled();
});

const bookId = 'a'.repeat(64);

test('goto checks the document, sends it to the open reader, and always returns where it leads', async () => {
  state.sqlite.prepare('insert into documents values (?,?,?,?,?)').run(bookId, 'owner', 'Notes.docx', 'docx', 1);
  expect(await (await command({ type: 'goto', documentId: bookId, at: 'k2' })).json()).toEqual({ outcome: 'not_open', webUrl: `http://localhost/docx/${bookId}?at=k2` });
  expect(state.send).not.toHaveBeenCalled();
  state.read.mockResolvedValue(live);
  expect(await (await command({ type: 'goto', documentId: bookId, at: 'k2', page: 4 })).json())
    .toEqual({ outcome: 'done', webUrl: `http://localhost/docx/${bookId}?at=k2` });
  const [userKey, readerId, sent] = state.send.mock.calls[0];
  expect(userKey).toBe(readerUserKey('owner'));
  expect(readerId).toBe('view12345');
  // A non-PDF reader ignores a page; a DOCX opens in the HTML reader.
  expect(sent).toEqual({ id: expect.stringMatching(/^[A-Za-z0-9_-]{16}$/), type: 'goto', documentId: bookId, readerType: 'html', segmentKey: 'k2', page: null });

  state.send.mockResolvedValueOnce(null);
  expect(await (await command({ type: 'goto', documentId: bookId })).json()).toEqual({ outcome: 'not_open', webUrl: `http://localhost/docx/${bookId}` });
  expect(await (await command({ type: 'goto', documentId: 'b'.repeat(64) })).json()).toMatchObject({ error: { code: 'DOCUMENT_NOT_FOUND' } });
  expect((await command({ type: 'goto', documentId: bookId, page: 0 })).status).toBe(400);
  expect((await command({ type: 'seek' })).status).toBe(400);
  expect(state.send).toHaveBeenCalledTimes(2);
});

test('play and pause name the shared document the open reader shows, and the outcome reports a blocked autoplay', async () => {
  state.read.mockResolvedValue(live);
  state.send.mockResolvedValueOnce({ readerId: 'view12345', outcome: 'needs_user_gesture' });
  expect(await (await command({ type: 'play' })).json()).toEqual({ outcome: 'needs_user_gesture', webUrl: null });
  expect(state.send.mock.calls[0][2]).toEqual({ id: expect.any(String), type: 'play', documentId: 'pdf1' });

  // A command tied to an earlier document must not act on the current one.
  expect(await (await command({ type: 'pause', documentId: 'a'.repeat(64) })).json())
    .toEqual({ outcome: 'not_open', webUrl: null });

  // Sharing turned off on another device: the stale view is not steered.
  state.sqlite.prepare('insert into document_settings values (?,?,?)').run('pdf1', 'owner', JSON.stringify({ schemaVersion: 1, shareWithApps: false }));
  expect(await (await command({ type: 'pause' })).json()).toEqual({ outcome: 'not_open', webUrl: null });
  state.read.mockResolvedValue(null);
  expect(await (await command({ type: 'pause' })).json()).toEqual({ outcome: 'not_open', webUrl: null });
  expect(state.send).toHaveBeenCalledTimes(1);
});

test('an app may play the reader only with audio:generate, since playing can generate speech', async () => {
  state.read.mockResolvedValue(live);
  const principal = { userId: 'owner', isAnonymous: false, scopes: ['reader:control'] as const };
  await expect(sendCommand(principal, { type: 'play' })).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_SCOPE' });
  expect(await sendCommand(principal, { type: 'pause' })).toEqual({ outcome: 'done', webUrl: null });
  expect(state.send).toHaveBeenCalledTimes(1);
});

test('a passive reader refresh falls back to an authorized saved position without prompting', async () => {
  const passive = () => getReader(new NextRequest('http://localhost/api/v1/reader?mode=shared'));
  expect(await (await passive()).json()).toMatchObject({ source: 'saved', document: { id: 'epub1' }, segmentOrdinal: 7 });
  state.read.mockResolvedValue(live);
  expect(await (await passive()).json()).toMatchObject({ source: 'live', document: { id: 'pdf1' } });
  setBookSharing('pdf1', false);
  expect(await (await passive()).json()).toMatchObject({ source: 'saved', document: { id: 'epub1' } });
  setSharingDefault('ask');
  expect((await passive()).status).toBe(404);
  expect(state.approve).not.toHaveBeenCalled();
});
