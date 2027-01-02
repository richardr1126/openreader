import { eq, inArray, not } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { db } from '@openreader/database';
import { adminProviders, adminSettings, scheduledTasks } from '@openreader/database/schema';
import { RUNTIME_KEYS, getWorkerRuntimeOverrides, seedRuntimeConfigFromValues } from '../../src/lib/server/admin/settings';
import { __seedInternals } from '../../src/lib/server/admin/seed';
import { getAccountEmailSettings } from '../../src/lib/server/admin/email-settings';
import { cloneComputeLimitPolicyDocument } from '@openreader/runtime-config/compute-limits';
import { loadEnvFiles } from '@openreader/runtime-config/env-files';
import { listTasks, updateTask } from '../../src/lib/server/tasks/engine';
import { TASK_REGISTRY } from '../../src/lib/server/tasks/registry';
import { RUNTIME_SEED as DESKTOP_RUNTIME_SEED } from '../../desktop/src/runtime.mjs';

type SettingRow = {
  key: string;
  valueJson: unknown;
  source: string;
  updatedAt: number | null;
};

type ProviderRow = {
  id: string;
  slug: string;
  displayName: string;
  providerType: string;
  baseUrl: string | null;
  apiKeyCiphertext: string;
  apiKeyIv: string;
  apiKeyLast4: string | null;
  defaultModel: string | null;
  defaultInstructions: string | null;
  enabled: number;
  createdAt: number;
  updatedAt: number;
};

async function withEnv(
  values: Record<string, string | undefined>,
  run: () => Promise<void>,
): Promise<void> {
  const original = new Map<string, string | undefined>();
  for (const key of Object.keys(values)) {
    original.set(key, process.env[key]);
    const next = values[key];
    if (next === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = next;
    }
  }
  try {
    await run();
  } finally {
    for (const [key, previous] of original.entries()) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
}

function parseStoredValue(stored: unknown): unknown {
  if (typeof stored === 'string') {
    try {
      return JSON.parse(stored);
    } catch {
      return stored;
    }
  }
  return stored;
}

async function snapshotSettings(keys: string[]): Promise<SettingRow[]> {
  const rows = await db
    .select({
      key: adminSettings.key,
      valueJson: adminSettings.valueJson,
      source: adminSettings.source,
      updatedAt: adminSettings.updatedAt,
    })
    .from(adminSettings)
    .where(inArray(adminSettings.key, keys));
  return rows as SettingRow[];
}

async function restoreSettings(keys: string[], snapshot: SettingRow[]): Promise<void> {
  await db.delete(adminSettings).where(inArray(adminSettings.key, keys));
  if (snapshot.length === 0) return;

  const now = Date.now();
  for (const row of snapshot) {
    await db
      .insert(adminSettings)
      .values({
        key: row.key,
        valueJson: row.valueJson as never,
        source: row.source,
        updatedAt: row.updatedAt ?? now,
      })
      .onConflictDoUpdate({
        target: adminSettings.key,
        set: {
          valueJson: row.valueJson as never,
          source: row.source,
          updatedAt: row.updatedAt ?? now,
        },
      });
  }
}

async function snapshotProvidersBySlug(slugs: string[]): Promise<ProviderRow[]> {
  const rows = await db.select().from(adminProviders).where(inArray(adminProviders.slug, slugs));
  return rows as ProviderRow[];
}

async function restoreProvidersBySlug(slugs: string[], snapshot: ProviderRow[]): Promise<void> {
  await db.delete(adminProviders).where(inArray(adminProviders.slug, slugs));
  if (snapshot.length === 0) return;
  for (const row of snapshot) {
    await db
      .insert(adminProviders)
      .values(row)
      .onConflictDoUpdate({
        target: adminProviders.slug,
        set: {
          displayName: row.displayName,
          providerType: row.providerType,
          baseUrl: row.baseUrl,
          apiKeyCiphertext: row.apiKeyCiphertext,
          apiKeyIv: row.apiKeyIv,
          apiKeyLast4: row.apiKeyLast4,
          defaultModel: row.defaultModel,
          defaultInstructions: row.defaultInstructions,
          enabled: row.enabled,
          updatedAt: row.updatedAt,
        },
      });
  }
}

async function hasNonTestProviderRows(testSlugs: string[]): Promise<boolean> {
  const rows = await db
    .select({ slug: adminProviders.slug })
    .from(adminProviders)
    .where(not(inArray(adminProviders.slug, testSlugs)))
    .limit(1);
  return rows.length > 0;
}

describe('runtime seed JSON parsing', () => {
  test('keeps the shipped full seed example valid and complete', () => {
    const raw = readFileSync('examples/openreader-seed.json', 'utf8');
    const parsed = __seedInternals.parseRuntimeSeedDocument(raw);
    expect(Object.keys(parsed.seed.runtimeConfig ?? {}).sort()).toEqual([...RUNTIME_KEYS].sort());
    expect(parsed.seed.runtimeConfig?.computeLimitPolicies).toEqual(cloneComputeLimitPolicyDocument());
    expect(Object.keys(parsed.seed.scheduledTasks ?? {}).sort()).toEqual(Object.keys(TASK_REGISTRY).sort());
  });

  test('accepts the desktop shell seed, a Kokoro provider on the device', () => {
    const parsed = __seedInternals.parseRuntimeSeedDocument(DESKTOP_RUNTIME_SEED);
    expect(parsed.hasProvidersSection).toBe(true);
    expect(parsed.seed.providers).toEqual([
      { slug: 'kokoro', displayName: 'Kokoro', providerType: 'kokoro-local' },
    ]);
  });

  test('rejects malformed JSON input', () => {
    expect(() => __seedInternals.parseRuntimeSeedDocument('{not json')).toThrow(/invalid/i);
  });

  test('rejects unknown top-level seed keys', () => {
    const raw = JSON.stringify({
      version: 1,
      runtimeConfig: { signupPolicy: 'open' },
      extra: true,
    });

    expect(() => __seedInternals.parseRuntimeSeedDocument(raw)).toThrow(/unknown top-level/i);
  });

  test('providers section disables env fallback path', () => {
    expect(__seedInternals.shouldUseEnvProviderFallback(false)).toBe(true);
    expect(__seedInternals.shouldUseEnvProviderFallback(true)).toBe(false);
  });

  test('accepts seeded providers without an API key', () => {
    const parsed = __seedInternals.parseRuntimeSeedDocument(JSON.stringify({
      version: 1,
      providers: [{
        slug: 'keyless-provider',
        displayName: 'Keyless Provider',
        providerType: 'custom-openai',
        baseUrl: 'http://localhost:8880/v1',
      }],
    }));

    expect(parsed.seed.providers?.[0]).toMatchObject({
      slug: 'keyless-provider',
      displayName: 'Keyless Provider',
      providerType: 'custom-openai',
      baseUrl: 'http://localhost:8880/v1',
    });
    expect(parsed.seed.providers?.[0]).not.toHaveProperty('apiKey');
  });

  test('accepts a complete account email seed and rejects unknown email fields', () => {
    const parsed = __seedInternals.parseRuntimeSeedDocument(JSON.stringify({
      version: 1,
      accountEmail: {
        enabled: true,
        senderName: 'OpenReader',
        senderEmail: 'mail@example.com',
        replyTo: 'support@example.com',
        apiKey: 'resend_seed_key_1234',
      },
    }));

    expect(parsed.seed.accountEmail).toMatchObject({
      enabled: true,
      senderEmail: 'mail@example.com',
      apiKey: 'resend_seed_key_1234',
    });
    expect(() => __seedInternals.parseRuntimeSeedDocument(JSON.stringify({
      version: 1,
      accountEmail: { enabled: false, unexpected: true },
    }))).toThrow(/accountEmail.*unknown/i);
  });

  test('accepts a Gutendex catalog seed with an optional key', () => {
    const parsed = __seedInternals.parseRuntimeSeedDocument(JSON.stringify({
      version: 1,
      gutendex: { serverUrl: 'https://gutendex.example.com/books/', apiKey: 'gutendex_seed_key' },
    }));

    expect(parsed.seed.gutendex).toEqual({
      enabled: true,
      serverUrl: 'https://gutendex.example.com',
      apiKey: 'gutendex_seed_key',
    });
    expect(__seedInternals.parseRuntimeSeedDocument(JSON.stringify({
      version: 1,
      gutendex: { enabled: false, serverUrl: 'https://gutendex.com', apiKey: null },
    })).seed.gutendex).toEqual({ enabled: false, serverUrl: 'https://gutendex.com', apiKey: null });
    expect(() => __seedInternals.parseRuntimeSeedDocument(JSON.stringify({
      version: 1,
      gutendex: { serverUrl: 'https://gutendex.com', token: 'x' },
    }))).toThrow(/gutendex.*unknown/i);
  });
});

describe('scheduled task JSON seeding', () => {
  const key = 'expire-anonymous-users';
  const parse = (tasks: unknown) => __seedInternals.parseRuntimeSeedDocument(JSON.stringify({
    version: 1, scheduledTasks: tasks,
  }));

  test('validates scheduler intervals, known tasks and selectable fields', async () => {
    await withEnv({ VERCEL: undefined }, async () => {
      expect(parse({ [key]: { intervalMs: 60_000.8, enabled: false } }).seed.scheduledTasks)
        .toEqual({ [key]: { intervalMs: 60_000, enabled: false } });
      expect(() => parse({ [key]: { intervalMs: 59_999 } })).toThrow(/60000/);
    });
    await withEnv({ VERCEL: '1' }, async () => {
      expect(() => parse({ [key]: { intervalMs: 60_000 } })).toThrow(/86400000/);
    });
    expect(() => parse({ missing: { enabled: true } })).toThrow(/unknown task/);
    expect(() => parse({ [key]: { enabled: true, bogus: 1 } })).toThrow(/unknown field/);
    expect(() => parse({ [key]: { enabled: 'true' } })).toThrow(/boolean/);
  });

  test('shows a seeded task in Maintenance and does not overwrite admin changes', async () => {
    const [before] = await db.select().from(scheduledTasks).where(eq(scheduledTasks.key, key));
    const removeRow = () => db.delete(scheduledTasks).where(eq(scheduledTasks.key, key));
    const env = {
      RUNTIME_SEED_JSON: JSON.stringify({
        version: 1, providers: [], scheduledTasks: { [key]: { enabled: true, intervalMs: 90_000_000 } },
      }),
      RUNTIME_SEED_JSON_PATH: undefined,
      USE_ANONYMOUS_AUTH_SESSIONS: undefined,
    };
    const task = async () => (await listTasks()).find((row) => row.key === key);
    try {
      await removeRow();
      db.$client.exec(`
        CREATE TEMP TRIGGER fail_task_seed BEFORE INSERT ON scheduled_tasks
        WHEN NEW.interval_ms = 90000000
        BEGIN SELECT RAISE(FAIL, 'temporary seed insert failure'); END
      `);
      try {
        await withEnv(env, async () => {
          await task();
          expect(await db.select().from(scheduledTasks).where(eq(scheduledTasks.key, key))).toEqual([]);
        });
      } finally {
        db.$client.exec('DROP TRIGGER fail_task_seed');
      }
      await withEnv(env, async () => {
        // Maintenance may be the first request after startup; seed before defaults.
        expect(await task()).toMatchObject({ enabled: true, intervalMs: 90_000_000 });
      });
      await updateTask(key, { enabled: false, intervalMs: 100_000_000 });
      await withEnv(env, __seedInternals.runSeed);
      expect(await task()).toMatchObject({ enabled: false, intervalMs: 100_000_000 });
    } finally {
      await removeRow();
      if (before) await db.insert(scheduledTasks).values(before);
    }
  });
});

describe('runtime config JSON seeding', () => {
  test('seeds validated values with json-seed source and does not overwrite', async () => {
    const keys: string[] = ['signupPolicy', 'ttsUpstreamMaxRetries'];
    const snapshot = await snapshotSettings(keys);

    try {
      await db.delete(adminSettings).where(inArray(adminSettings.key, keys));

      const first = await seedRuntimeConfigFromValues({
        signupPolicy: 'closed',
        ttsUpstreamMaxRetries: 9,
      }, 'json-seed');

      expect(first.unknown).toEqual([]);
      expect(first.invalid).toEqual([]);
      expect(first.seeded.sort()).toEqual(['signupPolicy', 'ttsUpstreamMaxRetries']);

      const rowsAfterFirst = await snapshotSettings(keys);
      const byKeyFirst = new Map(rowsAfterFirst.map((row) => [row.key, row]));

      expect(parseStoredValue(byKeyFirst.get('signupPolicy')?.valueJson)).toBe('closed');
      expect(parseStoredValue(byKeyFirst.get('ttsUpstreamMaxRetries')?.valueJson)).toBe(9);
      expect(byKeyFirst.get('signupPolicy')?.source).toBe('json-seed');
      expect(byKeyFirst.get('ttsUpstreamMaxRetries')?.source).toBe('json-seed');

      const second = await seedRuntimeConfigFromValues({
        signupPolicy: 'open',
        ttsUpstreamMaxRetries: 1,
      }, 'json-seed');

      expect(second.seeded).toEqual([]);
      const rowsAfterSecond = await snapshotSettings(keys);
      const byKeySecond = new Map(rowsAfterSecond.map((row) => [row.key, row]));
      expect(parseStoredValue(byKeySecond.get('signupPolicy')?.valueJson)).toBe('closed');
      expect(parseStoredValue(byKeySecond.get('ttsUpstreamMaxRetries')?.valueJson)).toBe(9);
    } finally {
      await restoreSettings(keys, snapshot);
    }
  });

  test('strictly rejects unknown/invalid entries without writes', async () => {
    const key = 'signupPolicy';
    const snapshot = await snapshotSettings([key]);
    try {
      await db.delete(adminSettings).where(eq(adminSettings.key, key));
      const result = await seedRuntimeConfigFromValues({
        unknownRuntimeSetting: true,
        signupPolicy: 'invalid',
      }, 'json-seed');

      expect(result.unknown).toEqual(['unknownRuntimeSetting']);
      expect(result.invalid).toEqual(['signupPolicy']);
      expect(result.seeded).toEqual([]);

      const rows = await snapshotSettings([key]);
      expect(rows).toHaveLength(0);
    } finally {
      await restoreSettings([key], snapshot);
    }
  });

  test('carries USE_ANONYMOUS_AUTH_SESSIONS=true into allowAnonymousSessions once', async () => {
    const key = 'allowAnonymousSessions';
    const snapshot = await snapshotSettings([key]);
    try {
      await db.delete(adminSettings).where(eq(adminSettings.key, key));
      await withEnv({ USE_ANONYMOUS_AUTH_SESSIONS: 'false', RUNTIME_SEED_JSON: undefined, RUNTIME_SEED_JSON_PATH: undefined }, async () => {
        await __seedInternals.runSeed();
      });
      expect(await snapshotSettings([key])).toHaveLength(0);

      await withEnv({ USE_ANONYMOUS_AUTH_SESSIONS: 'true', RUNTIME_SEED_JSON: undefined, RUNTIME_SEED_JSON_PATH: undefined }, async () => {
        await __seedInternals.runSeed();
      });
      const [seeded] = await snapshotSettings([key]);
      expect(parseStoredValue(seeded?.valueJson)).toBe(true);
      expect(seeded?.source).toBe('env-seed');

      // An admin choice is never overwritten by the legacy variable.
      await db.update(adminSettings)
        .set({ valueJson: JSON.stringify(false) as never, source: 'admin' })
        .where(eq(adminSettings.key, key));
      await withEnv({ USE_ANONYMOUS_AUTH_SESSIONS: 'true', RUNTIME_SEED_JSON: undefined, RUNTIME_SEED_JSON_PATH: undefined }, async () => {
        await __seedInternals.runSeed();
      });
      const [kept] = await snapshotSettings([key]);
      expect(parseStoredValue(kept?.valueJson)).toBe(false);
      expect(kept?.source).toBe('admin');
    } finally {
      await restoreSettings([key], snapshot);
    }
  });

  test.each(['openrouter', 'replicate'])('accepts the %s guide’s documented provider seed', (provider) => {
    const guide = readFileSync(`docs-site/content/docs/(self-host)/configure/tts-provider-guides/${provider}.mdx`, 'utf8');
    const seedJson = guide.match(/```json\r?\n([\s\S]+?)\r?\n```/)?.[1];
    expect(seedJson).toBeDefined();
    expect(__seedInternals.parseRuntimeSeedDocument(seedJson!).seed.providers?.[0]).toMatchObject({ providerType: provider });
  });

  test('supports full runtime config JSON seeding across all keys', async () => {
    const keys: string[] = [...RUNTIME_KEYS];
    const snapshot = await snapshotSettings(keys);
    const fullPayload: Record<string, unknown> = {
      defaultTtsProvider: 'seed-shared-provider',
      changelogFeedUrl: 'https://example.com/changelog/manifest.json',
      signupPolicy: 'approval',
      allowAnonymousSessions: true,
      allowOAuthClientRegistration: true,
      anonymousUserIdleDays: 30,
      limitNewAccountsPerIp: false, newAccountsPerIp: 5, newAccountsPerIpDays: 30,
      limitNewGuestsPerIp: false, newGuestsPerIp: 10,
      enableTtsProvidersTab: false,
      enableAudiobookExport: false,
      enableDocxConversion: false,
      showAllProviderModels: false,
      showNarrationStoragePicker: false,
      ttsCacheMaxSizeBytes: 16 * 1024 * 1024,
      ttsCacheTtlMs: 600_000,
      ttsUpstreamMaxRetries: 3,
      ttsUpstreamTimeoutMs: 120_000,
      computeWhisperTimeoutMs: 42_000,
      computePdfTimeoutMs: 185_000,
      computePdfJobAttempts: 4,
      computeOpStaleMs: 1_800_000,
      computeLimitPolicies: cloneComputeLimitPolicyDocument(),
      maxUploadMb: 150,
      limitAccountStorage: false, accountStorageMb: 10240, limitGuestStorage: false, guestStorageMb: 1024, limitGuestStoragePool: false, guestStoragePoolMb: 10240,
      ttsPlaybackBackgroundExtent: 'document',
    };
    try {
      await db.delete(adminSettings).where(inArray(adminSettings.key, keys));
      const result = await seedRuntimeConfigFromValues(fullPayload, 'json-seed');
      expect(result.unknown).toEqual([]);
      expect(result.invalid).toEqual([]);
      expect(result.seeded).toHaveLength(RUNTIME_KEYS.length);
      expect(await getWorkerRuntimeOverrides()).toMatchObject({
        generation: { ttsUpstreamTimeoutMs: 120_000, ttsUpstreamMaxRetries: 3 },
        jobs: {
          computeWhisperTimeoutMs: 42_000, computePdfTimeoutMs: 185_000,
          computePdfJobAttempts: 4, computeOpStaleMs: 1_800_000,
        },
      });

      const rows = await snapshotSettings(keys);
      const byKey = new Map(rows.map((row) => [row.key, row]));
      expect(parseStoredValue(byKey.get('defaultTtsProvider')?.valueJson)).toBe('seed-shared-provider');
      expect(parseStoredValue(byKey.get('signupPolicy')?.valueJson)).toBe('approval');
      expect(parseStoredValue(byKey.get('ttsUpstreamTimeoutMs')?.valueJson)).toBe(120_000);
      expect(parseStoredValue(byKey.get('maxUploadMb')?.valueJson)).toBe(150);
      expect(parseStoredValue(byKey.get('showNarrationStoragePicker')?.valueJson)).toBe(false);
      expect(byKey.get('showNarrationStoragePicker')?.source).toBe('json-seed');
      expect(byKey.get('defaultTtsProvider')?.source).toBe('json-seed');
    } finally {
      await restoreSettings(keys, snapshot);
    }
  });

  test('schema key set is complete for JSON seed support', () => {
    expect(RUNTIME_KEYS.length).toBeGreaterThan(0);
    expect(RUNTIME_KEYS).toContain('defaultTtsProvider');
    expect(RUNTIME_KEYS).toContain('ttsUpstreamTimeoutMs');
    expect(RUNTIME_KEYS).toContain('computeLimitPolicies');
  });
});

describe('provider seeding and fallback precedence', () => {
  const testSlugs = ['json-seeded-provider', 'default-openai'];

  test('ignores a new retired direct provider seed and its dangling default, not a stored legacy row', async () => {
    const providerSnapshot = await snapshotProvidersBySlug(testSlugs);
    const key = 'defaultTtsProvider';
    const settingsSnapshot = await snapshotSettings([key]);
    const slug = testSlugs[0];
    const env = { RUNTIME_SEED_JSON: JSON.stringify({ version: 1,
      runtimeConfig: { defaultTtsProvider: slug },
      providers: [{ slug, displayName: 'Legacy direct', providerType: 'openai', apiKey: 'test-only', defaultModel: 'tts-1' }] }),
      RUNTIME_SEED_JSON_PATH: undefined, AUTH_SECRET: 'seed-test-only' };
    try {
      await db.delete(adminProviders).where(inArray(adminProviders.slug, testSlugs));
      await db.delete(adminSettings).where(eq(adminSettings.key, key));
      await withEnv(env, __seedInternals.runSeed);
      expect(await snapshotProvidersBySlug(testSlugs)).toHaveLength(0);
      expect(await snapshotSettings([key])).toHaveLength(0);
      // Simulate a previously stored configuration from an older install.
      await db.insert(adminProviders).values({ id: 'retired-provider-fixture', slug, displayName: 'Existing direct', providerType: 'openai',
        baseUrl: 'https://api.openai.com/v1', defaultModel: 'tts-1', apiKeyCiphertext: 'old', apiKeyIv: 'old', apiKeyLast4: 'old', enabled: 1 });
      const before = await snapshotProvidersBySlug(testSlugs);
      await withEnv(env, __seedInternals.runSeed);
      expect(await snapshotProvidersBySlug(testSlugs)).toEqual(before);
    } finally {
      await restoreProvidersBySlug(testSlugs, providerSnapshot);
      await restoreSettings([key], settingsSnapshot);
    }
  });

  test('seeds providers from JSON and skips API_BASE/API_KEY/API_MODEL_NAME fallback', async () => {
    const providerSnapshot = await snapshotProvidersBySlug(testSlugs);
    const runtimeSeed = JSON.stringify({
      version: 1,
      providers: [
        {
          slug: 'json-seeded-provider',
          displayName: 'JSON Seeded Provider',
          providerType: 'custom-openai',
          baseUrl: 'http://localhost:5555/v1',
          apiKey: 'seeded_provider_key_1234',
          defaultModel: 'kokoro',
          enabled: true,
        },
      ],
    });

    try {
      await db.delete(adminProviders).where(inArray(adminProviders.slug, testSlugs));

      await withEnv({
        RUNTIME_SEED_JSON: runtimeSeed,
        RUNTIME_SEED_JSON_PATH: undefined,
        API_BASE: 'http://localhost:9999/v1',
        API_KEY: 'fallback_should_not_be_used',
        API_MODEL_NAME: 'fallback-model-should-not-be-used',
        AUTH_SECRET: 'seed-test-auth-secret-123',
      }, async () => {
        await __seedInternals.runSeed();
      });

      const rows = await db
        .select({
          slug: adminProviders.slug,
          displayName: adminProviders.displayName,
          providerType: adminProviders.providerType,
          baseUrl: adminProviders.baseUrl,
          defaultModel: adminProviders.defaultModel,
          apiKeyLast4: adminProviders.apiKeyLast4,
        })
        .from(adminProviders)
        .where(inArray(adminProviders.slug, testSlugs));

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        slug: 'json-seeded-provider',
        displayName: 'JSON Seeded Provider',
        providerType: 'custom-openai',
        baseUrl: 'http://localhost:5555/v1',
        defaultModel: 'kokoro',
        apiKeyLast4: '1234',
      });
    } finally {
      await restoreProvidersBySlug(testSlugs, providerSnapshot);
    }
  });

  test('falls back to API_BASE/API_KEY/API_MODEL_NAME when JSON providers are absent', async () => {
    const providerSnapshot = await snapshotProvidersBySlug(testSlugs);
    const runtimeSeed = JSON.stringify({ version: 1, runtimeConfig: { signupPolicy: 'open' } });

    try {
      await db.delete(adminProviders).where(inArray(adminProviders.slug, testSlugs));
      const blockedByOtherRows = await hasNonTestProviderRows(testSlugs);
      if (blockedByOtherRows) return;

      await withEnv({
        RUNTIME_SEED_JSON: runtimeSeed,
        RUNTIME_SEED_JSON_PATH: undefined,
        API_BASE: 'http://localhost:8880/v1',
        API_KEY: 'fallback_env_api_key_9876',
        API_MODEL_NAME: 'supertonic-3',
        AUTH_SECRET: 'seed-test-auth-secret-456',
      }, async () => {
        await __seedInternals.runSeed();
      });

      const rows = await db
        .select({
          slug: adminProviders.slug,
          displayName: adminProviders.displayName,
          providerType: adminProviders.providerType,
          baseUrl: adminProviders.baseUrl,
          defaultModel: adminProviders.defaultModel,
          apiKeyLast4: adminProviders.apiKeyLast4,
        })
        .from(adminProviders);

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        slug: 'default-openai',
        displayName: 'Default (from env)',
        providerType: 'custom-openai',
        baseUrl: 'http://localhost:8880/v1',
        defaultModel: 'supertonic-3',
        apiKeyLast4: '9876',
      });
    } finally {
      await restoreProvidersBySlug(testSlugs, providerSnapshot);
    }
  });

  test('falls back to API_BASE with a blank API_KEY', async () => {
    const providerSnapshot = await snapshotProvidersBySlug(testSlugs);
    const runtimeSeed = JSON.stringify({ version: 1, runtimeConfig: { signupPolicy: 'open' } });

    try {
      await db.delete(adminProviders).where(inArray(adminProviders.slug, testSlugs));
      const blockedByOtherRows = await hasNonTestProviderRows(testSlugs);
      if (blockedByOtherRows) return;

      await withEnv({
        RUNTIME_SEED_JSON: runtimeSeed,
        RUNTIME_SEED_JSON_PATH: undefined,
        API_BASE: 'http://localhost:8880/v1',
        API_KEY: '',
        API_MODEL_NAME: '',
        AUTH_SECRET: 'seed-test-auth-secret-keyless',
      }, async () => {
        await __seedInternals.runSeed();
      });

      const rows = await db
        .select({
          slug: adminProviders.slug,
          baseUrl: adminProviders.baseUrl,
          defaultModel: adminProviders.defaultModel,
          apiKeyLast4: adminProviders.apiKeyLast4,
        })
        .from(adminProviders);

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        slug: 'default-openai',
        baseUrl: 'http://localhost:8880/v1',
        defaultModel: 'kokoro',
        apiKeyLast4: '',
      });
    } finally {
      await restoreProvidersBySlug(testSlugs, providerSnapshot);
    }
  });

  test('does not create a provider from API_MODEL_NAME alone', async () => {
    const providerSnapshot = await snapshotProvidersBySlug(testSlugs);
    const runtimeSeed = JSON.stringify({ version: 1, runtimeConfig: { signupPolicy: 'open' } });

    try {
      await db.delete(adminProviders).where(inArray(adminProviders.slug, testSlugs));
      const blockedByOtherRows = await hasNonTestProviderRows(testSlugs);
      if (blockedByOtherRows) return;

      await withEnv({
        RUNTIME_SEED_JSON: runtimeSeed,
        RUNTIME_SEED_JSON_PATH: undefined,
        API_BASE: undefined,
        API_KEY: undefined,
        API_MODEL_NAME: 'supertonic-3',
        AUTH_SECRET: 'seed-test-auth-secret-model-only',
      }, async () => {
        await __seedInternals.runSeed();
      });

      const rows = await db
        .select({ slug: adminProviders.slug })
        .from(adminProviders)
        .where(eq(adminProviders.slug, 'default-openai')) as Array<{ slug: string }>;
      expect(rows).toHaveLength(0);
    } finally {
      await restoreProvidersBySlug(testSlugs, providerSnapshot);
    }
  });

  test('does not use API_BASE/API_KEY/API_MODEL_NAME fallback when providers key is present but empty', async () => {
    const providerSnapshot = await snapshotProvidersBySlug(testSlugs);
    const runtimeSeed = JSON.stringify({ version: 1, providers: [] });

    try {
      await db.delete(adminProviders).where(inArray(adminProviders.slug, testSlugs));
      const blockedByOtherRows = await hasNonTestProviderRows(testSlugs);
      if (blockedByOtherRows) return;

      await withEnv({
        RUNTIME_SEED_JSON: runtimeSeed,
        RUNTIME_SEED_JSON_PATH: undefined,
        API_BASE: 'http://localhost:7777/v1',
        API_KEY: 'fallback_should_stay_unused_1111',
        API_MODEL_NAME: 'fallback-model-should-stay-unused',
        AUTH_SECRET: 'seed-test-auth-secret-789',
      }, async () => {
        await __seedInternals.runSeed();
      });

      const rows = await db
        .select({ slug: adminProviders.slug })
        .from(adminProviders)
        .where(eq(adminProviders.slug, 'default-openai')) as Array<{ slug: string }>;
      expect(rows).toHaveLength(0);
    } finally {
      await restoreProvidersBySlug(testSlugs, providerSnapshot);
    }
  });

  test('uses a keyless env override with a settings-only JSON seed and preserves the saved provider on restart', async () => {
    const providerSnapshot = await snapshotProvidersBySlug(testSlugs);
    const directory = mkdtempSync(join(tmpdir(), 'openreader-provider-seed-'));
    const seedPath = join(directory, 'runtime.json');
    const matchingProviders = () =>
      db.select().from(adminProviders).where(inArray(adminProviders.slug, testSlugs));

    try {
      await db.delete(adminProviders).where(inArray(adminProviders.slug, testSlugs));
      expect(await hasNonTestProviderRows(testSlugs)).toBe(false);
      writeFileSync(seedPath, JSON.stringify({ version: 1 }));
      writeFileSync(join(directory, '.env'), 'API_BASE=https://speech.example/v1\nAPI_KEY=synthetic-test-key\nAPI_MODEL_NAME=remote\n');
      const env = {
        API_BASE: 'http://127.0.0.1:7788/v1',
        API_MODEL_NAME: 'supertonic-3',
        RUNTIME_SEED_JSON_PATH: seedPath,
        RUNTIME_SEED_JSON: JSON.stringify({ version: 1, providers: [] }),
        AUTH_SECRET: 'speech-seed-test-secret',
      };
      loadEnvFiles(directory, env);
      await withEnv(env, () => __seedInternals.runSeed());

      const rows = await matchingProviders();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        slug: 'default-openai',
        baseUrl: env.API_BASE,
        defaultModel: env.API_MODEL_NAME,
        apiKeyLast4: '',
      });

      await withEnv({ ...env, API_BASE: 'http://127.0.0.1:8899/v1', API_KEY: 'synthetic-replacement-key' }, () =>
        __seedInternals.runSeed()
      );
      expect(await matchingProviders()).toEqual(rows);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      await restoreProvidersBySlug(testSlugs, providerSnapshot);
    }
  });

  test('throws on malformed runtime seed JSON during full seed execution', async () => {
    await withEnv({
      RUNTIME_SEED_JSON: '{bad json',
      RUNTIME_SEED_JSON_PATH: undefined,
      API_BASE: undefined,
      API_KEY: undefined,
      API_MODEL_NAME: undefined,
      AUTH_SECRET: 'seed-test-auth-secret-abc',
    }, async () => {
      await expect(__seedInternals.runSeed()).rejects.toThrow(/invalid/i);
    });
  });
});

describe('account email seeding', () => {
  const emailSettingsKey = 'accountEmailDelivery';

  test('seeds an encrypted Resend key once without overwriting later settings', async () => {
    const snapshot = await snapshotSettings([emailSettingsKey]);
    const firstSeed = JSON.stringify({
      version: 1,
      accountEmail: {
        enabled: true,
        senderName: 'OpenReader Mail',
        senderEmail: 'mail@example.com',
        replyTo: 'support@example.com',
        apiKey: 'resend_seed_key_1234',
      },
    });
    const secondSeed = JSON.stringify({
      version: 1,
      accountEmail: {
        enabled: false,
        senderName: 'Replacement',
        senderEmail: 'replacement@example.com',
        replyTo: null,
        apiKey: 'resend_replacement_key_5678',
      },
    });

    try {
      await db.delete(adminSettings).where(eq(adminSettings.key, emailSettingsKey));
      await withEnv({
        RUNTIME_SEED_JSON: firstSeed,
        RUNTIME_SEED_JSON_PATH: undefined,
        API_BASE: undefined,
        API_KEY: undefined,
        API_MODEL_NAME: undefined,
        AUTH_SECRET: 'seed-test-auth-secret-email',
      }, async () => {
        await __seedInternals.runSeed();
      });

      const row = (await snapshotSettings([emailSettingsKey]))[0];
      const stored = parseStoredValue(row.valueJson) as Record<string, unknown>;
      expect(row.source).toBe('json-seed');
      expect(stored.apiKeyCiphertext).not.toBe('resend_seed_key_1234');
      expect(stored.apiKeyLast4).toBe('1234');
      await withEnv({ AUTH_SECRET: 'seed-test-auth-secret-email' }, async () => {
        await expect(getAccountEmailSettings()).resolves.toMatchObject({
          enabled: true,
          senderName: 'OpenReader Mail',
          senderEmail: 'mail@example.com',
          apiKey: 'resend_seed_key_1234',
        });
      });

      await withEnv({
        RUNTIME_SEED_JSON: secondSeed,
        RUNTIME_SEED_JSON_PATH: undefined,
        API_BASE: undefined,
        API_KEY: undefined,
        API_MODEL_NAME: undefined,
        AUTH_SECRET: 'seed-test-auth-secret-email',
      }, async () => {
        await __seedInternals.runSeed();
      });
      await withEnv({ AUTH_SECRET: 'seed-test-auth-secret-email' }, async () => {
        await expect(getAccountEmailSettings()).resolves.toMatchObject({
          enabled: true,
          senderEmail: 'mail@example.com',
          apiKey: 'resend_seed_key_1234',
        });
      });
    } finally {
      await restoreSettings([emailSettingsKey], snapshot);
    }
  });
});
