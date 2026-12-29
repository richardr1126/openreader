import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ db: null as unknown, editable: true, anonymous: false, bearer: true, scopes: ['documents:read', 'documents:write'], userId: 'alice' }));
vi.mock('@openreader/database', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/server/documents/access', () => ({ resolveOwnedDocumentAccess: async () => ({ ownerUserId: 'alice' }) }));
vi.mock('@/lib/server/api/principal', () => ({
  hasBearerAuthorization: () => state.bearer,
  resolveApiPrincipal: async (_: unknown, scope: string) => state.scopes.includes(scope)
    ? { userId: state.userId, isAnonymous: state.anonymous, scopes: state.scopes }
    : new Response(null, { status: 403 }),
}));
vi.mock('@/lib/server/runtime-config', () => ({
  getResolvedRuntimeConfig: async () => ({ enableTtsProvidersTab: state.editable, defaultTtsProvider: 'kokoro', showAllProviderModels: true }),
}));
vi.mock('@/lib/server/admin/providers', () => ({
  listAdminProviders: async () => [
    { slug: 'kokoro', providerType: 'kokoro-local', defaultModel: 'kokoro-82m', enabled: true },
    { slug: 'fish', providerType: 'fish-audio', defaultModel: 's2.1-pro-free', enabled: true },
    { slug: 'gemini', providerType: 'google-ai-studio', defaultModel: 'gemini-2.5-flash-preview-tts', enabled: true },
  ],
}));
vi.mock('@/lib/server/tts/cloned-voices', () => ({ listClonedVoices: async () => [] }));

import { PATCH as saveAppearance, PUT as saveReaderSettings } from '@/app/api/documents/[id]/settings/route';
import { GET, PUT } from '@/app/api/v1/documents/[id]/playback/voice/route';

const id = 'a'.repeat(64), other = 'b'.repeat(64);
const account = { providerRef: 'kokoro', providerType: 'kokoro-local', ttsModel: 'kokoro-82m', voice: 'af_heart' };
const draft = { provider: 'fish', model: 's2.1-pro-free', voice: 'bf322df2096a46f18c579d0baa36f41d' };
const ctx = (doc = id) => ({ params: Promise.resolve({ id: doc }) });
const get = (doc = id) => GET(new NextRequest('http://localhost/api/v1/documents/' + doc + '/playback/voice'), ctx(doc));
const put = (selection: unknown, options: Record<string, unknown> = {}) => PUT(new NextRequest('http://localhost/api/v1/documents/' + id + '/playback/voice', {
  method: 'PUT', body: JSON.stringify({ selection, ...options }),
}), ctx());
let sqlite: Database.Database;

beforeEach(() => {
  state.scopes = ['documents:read', 'documents:write']; state.userId = 'alice'; state.editable = true; state.anonymous = false; state.bearer = true;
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
  const save = async (settings: unknown) =>
    (await saveReaderSettings(new NextRequest('http://localhost/api/documents/' + id + '/settings', {
      method: 'PUT', body: JSON.stringify({ settings, clientUpdatedAtMs: later }),
    }), ctx())).json();
  expect((await put(draft)).status).toBe(200);
  const staleResponse = await put({ provider: 'kokoro', model: 'kokoro-82m', voice: 'af_bella' }, { expectedOverride: null });
  expect(staleResponse.status).toBe(409);
  expect(await staleResponse.json()).toMatchObject({ error: { code: 'VOICE_OVERRIDE_CHANGED' } });
  const appearance = await save(stale);
  expect(appearance).toMatchObject({ applied: true, settings: { language: 'en', voiceOverride: { voice: draft.voice } } });
  expect((await put(null, { expectedOverride: appearance.settings.voiceOverride })).status).toBe(200);
  expect(await (await get()).json()).toMatchObject({ provider: 'kokoro', voice: 'af_heart', overridden: false });
});

test('keeps an omitted same-model speed and clears it independently when specified', async () => {
  const local = { provider: 'kokoro', model: 'kokoro-82m', voice: 'af_bella' };
  let result = await put(local, { modelSpeed: 1.25, expectedOverride: null });
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ modelSpeed: 1.25, defaultModelSpeed: 1, overridden: true, override: { voice: 'af_bella', voiceSpeed: 1.25 } });
  expect(await (await put({ ...local, voice: 'af_nicole' })).json()).toMatchObject({ modelSpeed: 1.25, voice: 'af_nicole' });
  // A legacy voice-only reset preserves compatible model speed.
  expect(await (await put(null)).json()).toMatchObject({ modelSpeed: 1.25, voice: account.voice, overridden: true });
  expect(await (await put(local, { modelSpeed: null })).json()).toMatchObject({ modelSpeed: 1, voice: local.voice, overridden: true });
  expect(await (await put(null, { modelSpeed: null })).json()).toMatchObject({ modelSpeed: 1, voice: account.voice, overridden: false });
  for (const speed of [0, 3.1, '1.2']) {
    expect((await put(local, { modelSpeed: speed })).status).toBe(400);
  }
  result = await put({ provider: 'gemini', model: 'gemini-2.5-flash-preview-tts', voice: null }, { modelSpeed: 1.2 });
  expect(result.status).toBe(400);
  expect(await result.json()).toMatchObject({ error: { code: 'MODEL_SPEED_UNAVAILABLE' } });
});

test('exposes the account default independently of the current model’s speed support', async () => {
  sqlite.prepare('update user_preferences set data_json=? where user_id=?')
    .run(JSON.stringify({ ...account, voiceSpeed: 1.5 }), 'alice');
  const fixedSpeed = { provider: 'gemini', model: 'gemini-2.5-flash-preview-tts', voice: null };
  expect(await (await put(fixedSpeed)).json()).toMatchObject({ modelSpeed: 1, defaultModelSpeed: 1.5, maxModelSpeed: null });
  const adjustable = { provider: 'kokoro', model: 'kokoro-82m', voice: 'af_bella' };
  expect(await (await put(adjustable)).json()).toMatchObject({ modelSpeed: 1.5, defaultModelSpeed: 1.5 });
});

test('cookie guests can customize the account model without bypassing the administrator’s provider lock', async () => {
  state.bearer = false;
  state.anonymous = true;
  state.editable = false;
  const local = { provider: 'kokoro', model: 'kokoro-82m', voice: 'af_bella' };
  expect(await (await put(local, { pinProvider: false, modelSpeed: 1.2 })).json()).toMatchObject({
    modelSpeed: 1.2, voice: 'af_bella', override: { providerRef: 'kokoro' },
  });
  expect((await put(draft)).status).toBe(403);
  expect((await put(local, { pinProvider: true })).status).toBe(403);
  state.editable = true;
  expect((await put(draft, { pinProvider: false })).status).toBe(400);
  state.bearer = true;
  state.editable = false;
  expect((await put(local, { pinProvider: false, modelSpeed: 1.3 })).status).toBe(403);
});

test('an appearance request cannot restore a stale language after a voice-only acknowledgment', async () => {
  const readerUrl = 'http://localhost/api/documents/' + id + '/settings';
  const changedSpeech = { language: 'de', pdf: { skipBlockKinds: ['header'] } };
  const save = await saveReaderSettings(new NextRequest(readerUrl, {
    method: 'PUT', body: JSON.stringify({ settings: changedSpeech, clientUpdatedAtMs: 10 }),
  }), ctx());
  expect(save.status).toBe(200);
  expect((await put(draft, { expectedOverride: null })).status).toBe(200);
  const appearance = await saveAppearance(new NextRequest(readerUrl, {
    method: 'PATCH', body: JSON.stringify({ settings: {
      // Simulate a stale snapshot from before the other tab's speech write.
      language: 'en', pdf: { skipBlockKinds: [] }, presentation: { showsLayout: true },
    }, clientUpdatedAtMs: 12 }),
  }), ctx());
  expect(await appearance.json()).toMatchObject({ applied: true, settings: {
    ...changedSpeech, voiceOverride: { voice: draft.voice }, presentation: { showsLayout: true },
  } });
  expect(JSON.parse(sqlite.prepare('select data_json from document_settings').pluck().get() as string))
    .toMatchObject({ ...changedSpeech, presentation: { showsLayout: true } });
});

test('EQ patches affect only one book, and unrelated speech snapshots cannot restore stale EQ', async () => {
  const save = async (settings: unknown, timestamp: number, method = 'PATCH', doc = id) => {
    const request = new NextRequest(`http://localhost/api/documents/${doc}/settings`, {
      method, body: JSON.stringify({ settings, clientUpdatedAtMs: timestamp }),
    });
    return await (await (method === 'PATCH' ? saveAppearance : saveReaderSettings)(request, ctx(doc))).json();
  };
  const originalPrefs = sqlite.prepare('select data_json from user_preferences').pluck().get();
  const speech = { language: 'de', playback: { maxSegmentLength: 150 }, shareWithApps: false };
  await save(speech, 1, 'PUT');
  expect(await save({ playbackEq: { enabled: false, lowDb: 0, highDb: 25 }, language: 'fr' }, 2)).toMatchObject({
    applied: true, settings: { ...speech, playbackEq: { enabled: false, lowDb: 0, highDb: 9 } },
  });
  expect(await save({ typography: {}, playbackEq: { enabled: true } }, 3, 'PATCH', other)).toMatchObject({
    settings: { playbackEq: { enabled: true } },
  });
  expect(await save({ language: 'en', playbackEq: { enabled: true } }, 4, 'PUT')).toMatchObject({
    settings: { language: 'en', playbackEq: { enabled: false, lowDb: 0, highDb: 9 } },
  });
  expect(await save({ playbackEq: {} }, 5)).toMatchObject({ settings: { playbackEq: {} } });
  expect(await save({ playbackEq: { enabled: true } }, 4)).toMatchObject({ applied: false, settings: { playbackEq: {} } });
  expect(JSON.parse(sqlite.prepare('select data_json from document_settings where document_id=?').pluck().get(other) as string).playbackEq)
    .toEqual({ enabled: true });
  expect(sqlite.prepare('select data_json from user_preferences').pluck().get()).toBe(originalPrefs);
});

test('replaying a lost settings acknowledgement is idempotent and cannot overwrite a newer revision', async () => {
  const save = async (settings: unknown, timestamp: number) => {
    const request = new NextRequest(`http://localhost/api/documents/${id}/settings`, {
      method: 'PATCH', body: JSON.stringify({ settings, clientUpdatedAtMs: timestamp, expectedOwnerUserId: 'alice' }),
    });
    return await (await saveAppearance(request, ctx())).json();
  };
  const older = { playbackEq: { lowDb: 1 } };
  const newer = { playbackEq: { lowDb: 2 } };
  expect(await save(older, 10)).toMatchObject({ applied: true, settings: older, clientUpdatedAtMs: 10 });
  expect(await save(older, 10)).toMatchObject({ applied: true, settings: older, clientUpdatedAtMs: 10 });
  expect(await save(newer, 11)).toMatchObject({ applied: true, settings: newer, clientUpdatedAtMs: 11 });
  expect(await save(older, 10)).toMatchObject({ applied: false, settings: newer, clientUpdatedAtMs: 11 });
  expect(JSON.parse(sqlite.prepare('select data_json from document_settings').pluck().get() as string)).toMatchObject(newer);
});

test('a queued EQ edit from a prior account cannot modify the authenticated owner’s book', async () => {
  const response = await saveAppearance(new NextRequest(`http://localhost/api/documents/${id}/settings`, {
    method: 'PATCH', body: JSON.stringify({ settings: { playbackEq: { enabled: true } }, expectedOwnerUserId: 'old-guest' }),
  }), ctx());
  expect(response.status).toBe(409);
  expect(sqlite.prepare('select count(*) from document_settings').pluck().get()).toBe(0);
});

test('an explicitly null voice inherits the default while retaining same-model speed', async () => {
  const selection = { provider: 'kokoro', model: 'kokoro-82m', voice: 'af_bella' };
  expect((await put(selection, { modelSpeed: 1.25 })).status).toBe(200);
  const saved = await (await get()).json();
  expect(saved).toMatchObject({ voice: 'af_bella', override: { voice: 'af_bella' } });
  const response = await put({ ...selection, voice: null }, { expectedOverride: saved.override });
  expect(response.status).toBe(200);
  const inherited = await response.json();
  expect(inherited).toMatchObject({ voice: account.voice, modelSpeed: 1.25, override: { voiceSpeed: 1.25 } });
  expect(inherited.override).not.toHaveProperty('voice');
  expect(await (await get()).json()).toMatchObject({ voice: account.voice, modelSpeed: 1.25 });
});
