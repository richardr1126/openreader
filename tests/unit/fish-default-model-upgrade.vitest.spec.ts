import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ provider: vi.fn() }));
vi.mock('@/lib/server/admin/providers', () => ({
  getEnabledAdminProviderBySlug: mocks.provider,
  resolvePreferredEnabledAdminProvider: mocks.provider,
  decryptedKeyFor: vi.fn(),
}));
vi.mock('@/lib/server/tts/segments-auth', () => ({
  resolveSegmentDocumentScope: async () => ({ readerType: 'html', documentName: 'book.html' }),
}));

import { buildTtsPlaybackPlanningInput, parseTtsPlaybackRequestBody } from '@/lib/server/tts/playback-request';
import { resolveDocumentStorageScope } from '@/lib/server/tts/storage-scope';

const body = (ttsModel: string, providerType = 'fish-audio', providerRef = 'My-Provider') => ({
  documentId: 'doc-1',
  settings: { providerRef, providerType, ttsModel, voice: 'default', nativeSpeed: 1 },
});
const cacheKey = async (...settings: Parameters<typeof body>) => {
  const resolved = await resolveDocumentStorageScope(new NextRequest('http://localhost', {
    method: 'POST', body: JSON.stringify(body(...settings)),
  }));
  if (resolved instanceof Response) throw new Error('Request was refused');
  return resolved.settingsHash;
};
/** The key built from the request exactly as it was sent. */
const sentKey = async (...settings: Parameters<typeof body>) => (await buildTtsPlaybackPlanningInput(
  parseTtsPlaybackRequestBody(body(...settings))!,
  { readerType: 'html', documentName: 'book.html' } as Parameters<typeof buildTtsPlaybackPlanningInput>[1],
)).settingsHash;

describe('Fish Audio default model upgrade', () => {
  test('keeps the old default only for existing Fish providers without a model', () => {
    const database = new BetterSqlite3(':memory:');
    try {
      database.exec(`
        CREATE TABLE admin_providers (slug text PRIMARY KEY, provider_type text NOT NULL, default_model text);
        INSERT INTO admin_providers VALUES
          ('blank', 'fish-audio', ' '), ('missing', 'fish-audio', NULL), ('openai', 'openai', NULL), ('paid', 'fish-audio', 's2-pro');
      `);
      database.exec(readFileSync(join(process.cwd(), 'packages/database/migrations/sqlite/0032_keep_fish_default_model.sql'), 'utf8'));
      expect(database.prepare('SELECT slug, default_model AS model FROM admin_providers ORDER BY slug').all()).toEqual([
        { slug: 'blank', model: 's2.1-pro-free' },
        { slug: 'missing', model: 's2.1-pro-free' },
        { slug: 'openai', model: null },
        { slug: 'paid', model: 's2-pro' },
      ]);
    } finally {
      database.close();
    }
  });

  test('names audio by the resolved model when a Fish request has none', async () => {
    mocks.provider.mockResolvedValue({ slug: 'my-provider', providerType: 'fish-audio', defaultModel: 's2.1-pro-free' });
    expect(await cacheKey(' ')).toBe(await sentKey('s2.1-pro-free'));
    expect(mocks.provider).toHaveBeenLastCalledWith('my-provider');
    mocks.provider.mockResolvedValue({ slug: 'my-provider', providerType: 'fish-audio', defaultModel: null });
    expect(await cacheKey('')).toBe(await sentKey('s3-pro-free'));
    expect(await cacheKey('')).not.toBe(await sentKey(''));
  });

  test('stops a default-model change from reusing another model’s audio key', async () => {
    mocks.provider.mockResolvedValue({ slug: 'my-provider', providerType: 'openai', defaultModel: 'tts-1' });
    const first = await cacheKey('', 'openai');
    expect(first).toBe(await sentKey('tts-1', 'openai'));
    mocks.provider.mockResolvedValue({ slug: 'my-provider', providerType: 'openai', defaultModel: 'tts-1-hd' });
    const second = await cacheKey('', 'openai');
    expect(second).toBe(await sentKey('tts-1-hd', 'openai'));
    expect(second).not.toBe(first);
    expect(await cacheKey('tts-1', 'openai')).toBe(first);
  });

  test('leaves chosen models and unresolved providers on their existing keys', async () => {
    mocks.provider.mockClear();
    expect(await cacheKey('s2.1-pro-free')).toBe(await sentKey('s2.1-pro-free'));
    expect(mocks.provider).not.toHaveBeenCalled();
    mocks.provider.mockResolvedValue(null);
    expect(await cacheKey('')).toBe(await sentKey(''));
  });

  test('uses a non-Fish built-in default when the provider has no saved model', async () => {
    mocks.provider.mockResolvedValue({ slug: 'my-provider', providerType: 'openai', defaultModel: null });
    expect(await cacheKey('', 'openai', 'fish-audio')).toBe(await sentKey('tts-1', 'openai', 'fish-audio'));
  });
});
