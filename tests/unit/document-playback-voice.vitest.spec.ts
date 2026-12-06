import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: null as unknown, editable: true, scopes: ['documents:read', 'documents:write'], userId: 'alice' }));
vi.mock('@openreader/database', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/server/documents/access', () => ({ resolveOwnedDocumentAccess: async () => ({ ownerUserId: 'alice' }) }));
vi.mock('@/lib/server/api/principal', () => ({
  resolveApiPrincipal: async (_: unknown, scope: string) => state.scopes.includes(scope)
    ? { userId: state.userId, isAnonymous: false, scopes: state.scopes }
    : new Response(null, { status: 403 }),
}));
vi.mock('@/lib/server/runtime-config', () => ({
  getResolvedRuntimeConfig: async () => ({ enableTtsProvidersTab: state.editable, defaultTtsProvider: 'kokoro', showAllProviderModels: true }),
}));
vi.mock('@/lib/server/admin/providers', () => ({
  listAdminProviders: async () => [
    { slug: 'kokoro', providerType: 'kokoro-local', defaultModel: 'kokoro-82m', enabled: true },
    { slug: 'fish', providerType: 'fish-audio', defaultModel: 's2.1-pro-free', enabled: true },
  ],
}));
vi.mock('@/lib/server/tts/cloned-voices', () => ({ listClonedVoices: async () => [] }));

import { PUT as saveReaderSettings } from '@/app/api/documents/[id]/settings/route';
import { GET, PUT } from '@/app/api/v1/documents/[id]/playback/voice/route';

const id = 'a'.repeat(64), other = 'b'.repeat(64);
const account = { providerRef: 'kokoro', providerType: 'kokoro-local', ttsModel: 'kokoro-82m', voice: 'af_heart' };
const draft = { provider: 'fish', model: 's2.1-pro-free', voice: 'bf322df2096a46f18c579d0baa36f41d' };
const ctx = (doc = id) => ({ params: Promise.resolve({ id: doc }) });
const get = (doc = id) => GET(new NextRequest('http://localhost/api/v1/documents/' + doc + '/playback/voice'), ctx(doc));
const put = (selection: unknown) => PUT(new NextRequest('http://localhost/api/v1/documents/' + id + '/playback/voice', {
  method: 'PUT', body: JSON.stringify({ selection }),
}), ctx());
let sqlite: Database.Database;

beforeEach(() => {
  state.scopes = ['documents:read', 'documents:write']; state.userId = 'alice'; state.editable = true;
  sqlite = new Database(':memory:'); state.db = drizzle(sqlite);
  sqlite.exec(`
    CREATE TABLE documents (id text, user_id text, last_modified integer, type text, name text, PRIMARY KEY (id,user_id));
    CREATE TABLE document_settings (document_id text, user_id text, data_json text, client_updated_at_ms integer, updated_at integer, created_at integer, PRIMARY KEY (document_id,user_id));
    CREATE TABLE user_preferences (user_id text primary key, data_json text);
  `);
  sqlite.prepare('insert into documents values (?,?,?,?,?)').run(id, 'alice', 1, 'html', 'Article');
  sqlite.prepare('insert into documents values (?,?,?,?,?)').run(other, 'alice', 1, 'html', 'Other article');
  sqlite.prepare('insert into user_preferences values (?,?)').run('alice', JSON.stringify(account));
});
afterEach(() => sqlite.close());

test('reads the real account voice without writing and saves or resets the selected article only', async () => {
  const pref = () => sqlite.prepare('select data_json from user_preferences').pluck().get();
  const initialPref = pref();
  expect(await (await get()).json()).toMatchObject({ ...{ title: 'Article', provider: 'kokoro', model: 'kokoro-82m', voice: 'af_heart' }, overridden: false });
  expect(sqlite.prepare('select count(*) from document_settings').pluck().get()).toBe(0);
  const row = { language: 'en', shareWithApps: false, typography: { fontSize: 19 }, pdfLayout: { parserVersion: 'keep-me' } };
  sqlite.prepare('insert into document_settings (document_id,user_id,data_json,client_updated_at_ms,updated_at) values (?,?,?,?,?)').run(id, 'alice', JSON.stringify(row), 1, 1);

  const applied = await put(draft);
  expect(applied.status, JSON.stringify(await applied.clone().json())).toBe(200);
  expect(await applied.json()).toMatchObject({ ...draft, overridden: true });
  expect(await (await get()).json()).toMatchObject({ ...draft, overridden: true });
  expect(await (await get(other)).json()).toMatchObject({ provider: 'kokoro', voice: 'af_heart', overridden: false });
  const saved = () => JSON.parse(sqlite.prepare('select data_json from document_settings').pluck().get() as string);
  expect(saved()).toMatchObject(row);
  expect(saved().voiceOverride).toMatchObject({ scope: 'document', providerRef: 'fish' });
  expect(pref()).toBe(initialPref);

  expect(await (await put(null)).json()).toMatchObject({ provider: 'kokoro', voice: 'af_heart', overridden: false });
  expect(saved()).not.toHaveProperty('voiceOverride');
  expect(saved()).toMatchObject(row);
  expect(pref()).toBe(initialPref);
});

test('requires ownership and both write/read scopes and honors the admin setting', async () => {
  state.scopes = ['documents:read'];
  expect((await get()).status).toBe(200);
  expect((await put(draft)).status).toBe(403);
  state.scopes = ['documents:write'];
  expect((await put(draft)).status).toBe(403);
  state.scopes = ['documents:read', 'documents:write'];
  state.userId = 'bob';
  expect((await get()).status).toBe(404);
  expect((await put(draft)).status).toBe(404);
  state.userId = 'alice'; state.editable = false;
  expect(await (await get()).json()).toMatchObject({ editable: false });
  expect((await put(draft)).status).toBe(403);
  expect(sqlite.prepare('select count(*) from document_settings').pluck().get()).toBe(0);
});

test('rejects unknown members and invalid weights while retaining valid local Kokoro blends', async () => {
  const blend = (voice: string) => put({ provider: 'kokoro', model: 'kokoro-82m', voice });
  for (const voice of ['af_bella+af_nope', 'af_heart(oops)+bf_emma', 'af_heart(0)+bf_emma(0)']) {
    expect((await blend(voice)).status).toBe(400);
  }
  expect(sqlite.prepare('select count(*) from document_settings').pluck().get()).toBe(0);
  const response = await blend('af_heart(2)+bf_emma(1)');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ voice: 'af_heart(2)+bf_emma(1)' });
});

test('the reader can still save after a public voice edit when its clock is behind the server', async () => {
  const browserTime = Date.now() - 10 * 60_000;
  sqlite.prepare('insert into document_settings (document_id,user_id,data_json,client_updated_at_ms,updated_at) values (?,?,?,?,?)').run(id, 'alice', '{}', browserTime - 2, browserTime - 2);
  expect((await put(draft)).status).toBe(200);
  const current = JSON.parse(sqlite.prepare('select data_json from document_settings').pluck().get() as string);
  const saved = await saveReaderSettings(new NextRequest('http://localhost/api/documents/' + id + '/settings', {
    method: 'PUT', body: JSON.stringify({ settings: { ...current, language: 'en' }, clientUpdatedAtMs: browserTime }),
  }), ctx());
  expect(await saved.json()).toMatchObject({ applied: true, settings: {
    language: 'en', voiceOverride: { voice: draft.voice, scope: 'document' },
  } });
});

test('delayed reader settings writes cannot undo a newer extension voice choice', async () => {
  const later = Date.now() - 10 * 60_000;
  sqlite.prepare('insert into document_settings (document_id,user_id,data_json,client_updated_at_ms,updated_at) values (?,?,?,?,?)')
    .run(id, 'alice', '{}', later - 10, later - 10);
  const stale = { language: 'en', voiceOverride: { scope: 'document', providerRef: 'kokoro', ttsModel: 'kokoro-82m', voice: 'af_bella' } };
  const save = async (settings: unknown, voiceChange?: { expected: unknown }) =>
    (await saveReaderSettings(new NextRequest('http://localhost/api/documents/' + id + '/settings', {
      method: 'PUT', body: JSON.stringify({ settings, voiceChange, clientUpdatedAtMs: later }),
    }), ctx())).json();
  expect((await put(draft)).status).toBe(200);
  expect(await save(stale, { expected: null })).toMatchObject({ applied: false, settings: {
    voiceOverride: { voice: draft.voice },
  } });
  const appearance = await save(stale);
  expect(appearance).toMatchObject({ applied: true, settings: { language: 'en', voiceOverride: { voice: draft.voice } } });
  expect(await save({ language: 'en' }, { expected: appearance.settings.voiceOverride })).toMatchObject({ applied: true });
  expect(await (await get()).json()).toMatchObject({ provider: 'kokoro', voice: 'af_heart', overridden: false });
});
