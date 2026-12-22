import { MAX_WORKER_TIMEOUT_MS, WORKER_GENERATION_SETTING_KEYS, WORKER_JOB_SETTING_KEYS } from '@openreader/runtime-config/compute-limit-broker';
import { asc, desc, eq } from 'drizzle-orm';
import { db } from '@openreader/database';
import { adminProviders, adminSettings } from '@openreader/database/schema';
import { serverLogger } from '@/lib/server/logger';
import { logDegraded } from '@/lib/server/errors/logging';
import {
  cloneComputeLimitPolicyDocument,
  DEFAULT_COMPUTE_LIMIT_POLICIES,
  parseComputeLimitPolicyDocument,
  type ComputeLimitPolicyDocument,
} from '@openreader/runtime-config/compute-limits';

/**
 * Runtime config: site-wide settings that are persisted in admin_settings.
 * Each key has:
 *   - a TypeScript value type
 *   - a default used when no DB value exists
 *   - a validator for admin/seed writes
 */

export type RuntimeConfigSource = 'json-seed' | 'env-seed' | 'admin';
export type SignupPolicy = 'open' | 'approval' | 'closed';

export interface RuntimeConfigKeyDef<T> {
  /** TS-level default. Used when neither DB nor env have a value. */
  default: T;
  /** Validate an incoming admin-supplied value. */
  validate(value: unknown): T | undefined;
}

function booleanFlag(defaultValue: boolean): RuntimeConfigKeyDef<boolean> {
  return {
    default: defaultValue,
    validate(value) {
      if (typeof value === 'boolean') return value;
      return undefined;
    },
  };
}

function runtimeBoolean(defaultValue: boolean): RuntimeConfigKeyDef<boolean> {
  return {
    default: defaultValue,
    validate(value) {
      if (typeof value === 'boolean') return value;
      return undefined;
    },
  };
}

function stringValue(defaultValue: string): RuntimeConfigKeyDef<string> {
  return {
    default: defaultValue,
    validate(value) {
      if (typeof value === 'string') return value;
      return undefined;
    },
  };
}

function positiveIntValue(defaultValue: number, max = Number.MAX_SAFE_INTEGER): RuntimeConfigKeyDef<number> {
  return {
    default: defaultValue,
    validate(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > max) return undefined;
      return Math.floor(value);
    },
  };
}

function enumValue<T extends string>(allowed: readonly T[], defaultValue: T): RuntimeConfigKeyDef<T> {
  return {
    default: defaultValue,
    validate(value) {
      return typeof value === 'string' && (allowed as readonly string[]).includes(value)
        ? (value as T)
        : undefined;
    },
  };
}

function computeLimitPoliciesValue(): RuntimeConfigKeyDef<ComputeLimitPolicyDocument> {
  return {
    default: cloneComputeLimitPolicyDocument(DEFAULT_COMPUTE_LIMIT_POLICIES),
    validate(value) {
      return parseComputeLimitPolicyDocument(value);
    },
  };
}

export const RUNTIME_CONFIG_SCHEMA = {
  defaultTtsProvider: stringValue('custom-openai'),
  changelogFeedUrl: stringValue('https://docs.openreader.richardr.dev/changelog/manifest.json'),
  signupPolicy: enumValue(['open', 'approval', 'closed'] as const, 'open'),
  // Guest (anonymous) sessions. Off by default; independent of signupPolicy.
  allowAnonymousSessions: runtimeBoolean(false),
  allowOAuthClientRegistration: runtimeBoolean(true),
  // Days without activity before the `expire-anonymous-users` task (off by
  // default) deletes a guest account and its data.
  anonymousUserIdleDays: positiveIntValue(90),
  limitNewAccountsPerIp: runtimeBoolean(false),
  newAccountsPerIp: positiveIntValue(5),
  newAccountsPerIpDays: positiveIntValue(30),
  limitNewGuestsPerIp: runtimeBoolean(false),
  newGuestsPerIp: positiveIntValue(10),
  // Historically the env semantics were "true unless explicitly 'false'",
  // i.e. the feature defaults to ON.
  enableTtsProvidersTab: booleanFlag(true),
  enableAudiobookExport: booleanFlag(true),
  enableDocxConversion: booleanFlag(true),
  showAllProviderModels: runtimeBoolean(true),
  showNarrationStoragePicker: runtimeBoolean(true),
  ttsCacheMaxSizeBytes: positiveIntValue(256 * 1024 * 1024),
  ttsCacheTtlMs: positiveIntValue(1000 * 60 * 30),
  ttsUpstreamMaxRetries: positiveIntValue(2),
  ttsUpstreamTimeoutMs: positiveIntValue(285_000, MAX_WORKER_TIMEOUT_MS),
  computeWhisperTimeoutMs: positiveIntValue(30_000, MAX_WORKER_TIMEOUT_MS),
  computePdfTimeoutMs: positiveIntValue(300_000, MAX_WORKER_TIMEOUT_MS),
  computePdfJobAttempts: positiveIntValue(3),
  computeOpStaleMs: positiveIntValue(30 * 60_000),
  computeLimitPolicies: computeLimitPoliciesValue(),
  // Maximum size (MB) accepted for a single document upload.
  maxUploadMb: positiveIntValue(200),
  limitAccountStorage: runtimeBoolean(false),
  accountStorageMb: positiveIntValue(10_240),
  limitGuestStorage: runtimeBoolean(false),
  guestStorageMb: positiveIntValue(1_024),
  limitGuestStoragePool: runtimeBoolean(false),
  guestStoragePoolMb: positiveIntValue(10_240),
  // How far ahead the worker generates a background ("disconnected") TTS playback
  // session. 'section' = just the current PDF page / EPUB chapter; 'document' =
  // the whole document from the current position onward, so background playback
  // continues even if the client stops. Worker-owned; see worker-owned planning.
  ttsPlaybackBackgroundExtent: enumValue(['section', 'document'] as const, 'section'),
} as const satisfies Record<string, RuntimeConfigKeyDef<unknown>>;

export type RuntimeConfigKey = keyof typeof RUNTIME_CONFIG_SCHEMA;

export type RuntimeConfig = {
  [K in RuntimeConfigKey]: typeof RUNTIME_CONFIG_SCHEMA[K] extends RuntimeConfigKeyDef<infer T>
    ? T
    : never;
};

const RUNTIME_KEYS = Object.keys(RUNTIME_CONFIG_SCHEMA) as RuntimeConfigKey[];

// --- Runtime config read cache ---------------------------------------------
// getRuntimeConfig() and getRuntimeConfigWithSources() previously issued a fresh
// `SELECT * FROM admin_settings` on every call. The hot internal broker routes
// (compute limit policy/consume) and the tts routes call getRuntimeConfig() on
// every request, so that round trip was inflating each function invocation's
// wall-clock duration — which is exactly what Vercel Fluid Compute bills for.
// A warm Fluid instance serves many concurrent invocations in the same process,
// so a short module-level cache collapses that round trip across them. Staleness
// is bounded by the TTL per instance; every admin write busts the cache in the
// process that served it, so an admin sees their own edit immediately and other
// instances catch up within one TTL.
type RuntimeConfigRows = Map<string, { value: unknown; source: string }>;

const RUNTIME_CONFIG_CACHE_TTL_MS = (() => {
  // Disable caching under test runners so a cached read never leaks across cases
  // that mutate admin_settings directly (bypassing the write-through bust).
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return 0;
  const raw = Number(process.env.RUNTIME_CONFIG_CACHE_TTL_MS);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return 15_000;
})();

type RuntimeConfigCacheState = {
  rows: { rows: RuntimeConfigRows; expiresAt: number } | null;
  // Last successful read, retained across invalidations purely as an error
  // fallback. A write busts `rows` (so the next read is fresh), but must not
  // erase this — otherwise a transient DB failure on that very next read would
  // leave `readAllRows()` with nothing and snap every key back to its built-in
  // default (which could, e.g., momentarily reopen signups). It is never
  // consulted on the normal cache-hit path, only when a read throws.
  lastKnownGood: RuntimeConfigRows | null;
  // Bumped on every invalidation. A read captures the generation before its
  // `db.select()` and only publishes its rows if it still matches — so a read
  // that started before a concurrent write cannot repopulate the cache with
  // pre-write rows after that write invalidated it.
  generation: number;
};

// Held on globalThis, not in module scope: the bundler can load this module
// more than once in one server process (route handlers and page rendering get
// separate copies under Turbopack). A write must bust the cache that pages
// read, not just the copy in the route that handled it.
const CACHE_STATE_KEY = Symbol.for('openreader.runtimeConfigCache');
const cacheState: RuntimeConfigCacheState = ((globalThis as Record<symbol, unknown>)[CACHE_STATE_KEY] ??= {
  rows: null,
  lastKnownGood: null,
  generation: 0,
}) as RuntimeConfigCacheState;

/**
 * Drop the in-process runtime-config read cache so the next read is fresh.
 * Called after every write. The last-known-good fallback snapshot is
 * deliberately preserved for read-error resilience.
 */
export function invalidateRuntimeConfigCache(): void {
  cacheState.rows = null;
  cacheState.generation += 1;
}

async function resolveImplicitDefaultTtsProvider(): Promise<string | undefined> {
  try {
    const rows = await db
      .select({ slug: adminProviders.slug })
      .from(adminProviders)
      .where(eq(adminProviders.enabled, 1))
      .orderBy(
        desc(adminProviders.updatedAt),
        desc(adminProviders.createdAt),
        asc(adminProviders.slug),
      );
    const slugs = (rows as Array<{ slug: string }>).map((row) => row.slug);
    // Prefer the conventional 'default-openai' slug when present, otherwise fall
    // back to the first enabled shared provider so a fresh instance with any
    // configured provider resolves to a real, usable provider rather than the
    // built-in 'custom-openai' placeholder.
    if (slugs.includes('default-openai')) return 'default-openai';
    return slugs[0];
  } catch (error) {
    logDegraded(serverLogger, {
      event: 'admin.runtime_config.default_provider_lookup.failed',
      msg: 'Implicit defaultTtsProvider lookup failed',
      step: 'resolve_implicit_default_provider',
      error,
    });
    return undefined;
  }
}

function buildDefaults(): RuntimeConfig {
  const out = {} as RuntimeConfig;
  for (const key of RUNTIME_KEYS) {
    (out as Record<string, unknown>)[key] = RUNTIME_CONFIG_SCHEMA[key].default;
  }
  return out;
}

async function readAllRows(options?: { forceFresh?: boolean }): Promise<RuntimeConfigRows> {
  const now = Date.now();
  if (
    RUNTIME_CONFIG_CACHE_TTL_MS > 0
    && !options?.forceFresh
    && cacheState.rows
    && now < cacheState.rows.expiresAt
  ) {
    return cacheState.rows.rows;
  }
  // Capture the generation before the read so a write that invalidates the cache
  // while this `db.select()` is in flight prevents us from publishing stale rows.
  const generationAtReadStart = cacheState.generation;
  try {
    const rows = await db.select().from(adminSettings);
    const out: RuntimeConfigRows = new Map();
    for (const row of rows as Array<{ key: string; valueJson: unknown; source: string }>) {
      const parsed = parseStoredValue(row.valueJson);
      out.set(row.key, { value: parsed, source: row.source });
    }
    if (RUNTIME_CONFIG_CACHE_TTL_MS > 0 && cacheState.generation === generationAtReadStart) {
      cacheState.rows = { rows: out, expiresAt: now + RUNTIME_CONFIG_CACHE_TTL_MS };
      // Keep the fallback snapshot in lockstep with a published read: same
      // generation guard, so an in-flight read that raced a write never
      // downgrades it to pre-write rows, and disabled under tests (TTL 0) so a
      // stale snapshot can't leak across cases that mutate admin_settings.
      cacheState.lastKnownGood = out;
    }
    return out;
  } catch (error) {
    logDegraded(serverLogger, {
      event: 'admin.runtime_config.read.failed',
      msg: 'Runtime config read failed',
      step: 'read_runtime_config_rows',
      error,
    });
    // A forced-fresh read promises DB truth: admin screens reconcile against it and
    // seeding decides inserts from it, so a fallback snapshot would mislead both.
    if (options?.forceFresh) throw error;
    // Prefer last-known-good config over snapping every key back to its default
    // during a transient DB blip (which could, e.g., momentarily reopen
    // signups). A recent write nulls the active cache but leaves the fallback
    // snapshot intact, so this still resolves the last successfully-read config.
    if (cacheState.rows) return cacheState.rows.rows;
    if (cacheState.lastKnownGood) return cacheState.lastKnownGood;
    return new Map();
  }
}

function parseStoredValue(stored: unknown): unknown {
  // Postgres jsonb returns the parsed value; SQLite text stores JSON strings.
  if (typeof stored === 'string') {
    try {
      return JSON.parse(stored);
    } catch {
      return stored;
    }
  }
  return stored;
}

function serializeForStorage(value: unknown): unknown {
  // Use JSON.stringify for SQLite-friendly text storage; Postgres jsonb
  // accepts a JS object, but a JSON string is equally valid (Postgres parses
  // it). Storing as string makes the two dialects behave identically.
  return JSON.stringify(value);
}

/** Resolve the full runtime config, DB overlaid on defaults. */
export async function getRuntimeConfig(): Promise<RuntimeConfig> {
  const out = buildDefaults();
  const rows = await readAllRows();
  let implicitDefaultTtsProvider: string | null | undefined;
  for (const key of RUNTIME_KEYS) {
    const row = rows.get(key);
    if (!row) {
      if (key === 'defaultTtsProvider') {
        if (implicitDefaultTtsProvider === undefined) {
          implicitDefaultTtsProvider = (await resolveImplicitDefaultTtsProvider()) ?? null;
        }
        if (implicitDefaultTtsProvider) {
          (out as Record<string, unknown>)[key] = implicitDefaultTtsProvider;
        }
      }
      continue;
    }
    const validated = RUNTIME_CONFIG_SCHEMA[key].validate(row.value);
    if (validated !== undefined) {
      (out as Record<string, unknown>)[key] = validated;
    }
  }
  return out;
}

function readWorkerOverrides<K extends typeof WORKER_GENERATION_SETTING_KEYS[number] | typeof WORKER_JOB_SETTING_KEYS[number]>(
  rows: RuntimeConfigRows, keys: readonly K[],
): Partial<Record<K, number>> {
  const overrides: Partial<Record<K, number>> = {};
  for (const key of keys) {
    const row = rows.get(key);
    if (!row) continue;
    const value = RUNTIME_CONFIG_SCHEMA[key].validate(row.value);
    if (value !== undefined) overrides[key] = value;
  }
  return overrides;
}

/** Read one fresh policy snapshot; omit unstored numeric settings so the worker can use its deployment fallback. */
export async function getWorkerRuntimeOverrides() {
  const rows = await readAllRows({ forceFresh: true });
  return {
    policy: RUNTIME_CONFIG_SCHEMA.computeLimitPolicies.validate(rows.get('computeLimitPolicies')?.value)
      ?? RUNTIME_CONFIG_SCHEMA.computeLimitPolicies.default,
    generation: readWorkerOverrides(rows, WORKER_GENERATION_SETTING_KEYS),
    jobs: readWorkerOverrides(rows, WORKER_JOB_SETTING_KEYS),
  };
}

/** Like getRuntimeConfig() but also reports the source of each value. */
export async function getRuntimeConfigWithSources(): Promise<{
  values: RuntimeConfig;
  sources: Record<RuntimeConfigKey, RuntimeConfigSource | 'default'>;
}> {
  const values = buildDefaults();
  const sources = {} as Record<RuntimeConfigKey, RuntimeConfigSource | 'default'>;
  // Admin inspection path: always reflect DB truth so an admin never sees a
  // stale cached value on the settings screen.
  const rows = await readAllRows({ forceFresh: true });
  let implicitDefaultTtsProvider: string | null | undefined;
  for (const key of RUNTIME_KEYS) {
    const row = rows.get(key);
    if (!row) {
      if (key === 'defaultTtsProvider') {
        if (implicitDefaultTtsProvider === undefined) {
          implicitDefaultTtsProvider = (await resolveImplicitDefaultTtsProvider()) ?? null;
        }
        if (implicitDefaultTtsProvider) {
          (values as Record<string, unknown>)[key] = implicitDefaultTtsProvider;
        }
      }
      sources[key] = 'default';
      continue;
    }
    const validated = RUNTIME_CONFIG_SCHEMA[key].validate(row.value);
    if (validated !== undefined) {
      (values as Record<string, unknown>)[key] = validated;
      sources[key] = (
        row.source === 'env-seed'
        || row.source === 'json-seed'
        ? row.source
        : 'admin'
      );
    } else {
      sources[key] = 'default';
    }
  }
  return { values, sources };
}

/**
 * Set a single runtime config key (admin write). Flips source to 'admin'.
 * Pass a transaction connection to make the write part of a larger change; the
 * caller then invalidates the cache again after its transaction commits.
 */
export async function setRuntimeConfigKey<K extends RuntimeConfigKey>(
  key: K,
  value: RuntimeConfig[K],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  conn: any = db,
): Promise<void> {
  const def = RUNTIME_CONFIG_SCHEMA[key] as RuntimeConfigKeyDef<RuntimeConfig[K]>;
  const validated = def.validate(value);
  if (validated === undefined) {
    throw new Error(`Invalid value for runtime config key "${key}"`);
  }
  const serialized = serializeForStorage(validated);
  const now = Date.now();
  await conn
    .insert(adminSettings)
    .values({ key, valueJson: serialized as never, source: 'admin', updatedAt: now })
    .onConflictDoUpdate({
      target: adminSettings.key,
      set: { valueJson: serialized as never, source: 'admin', updatedAt: now },
    });
  invalidateRuntimeConfigCache();
}

/** Delete a runtime config row (resets to default/implicit behavior). */
export async function clearRuntimeConfigKey(key: RuntimeConfigKey): Promise<void> {
  await db.delete(adminSettings).where(eq(adminSettings.key, key));
  invalidateRuntimeConfigCache();
}

/**
 * First-run seed from a parsed object. Only inserts keys that are absent,
 * never overwriting an existing row.
 */
export async function seedRuntimeConfigFromValues(
  input: Record<string, unknown>,
  source: RuntimeConfigSource = 'json-seed',
): Promise<{ seeded: RuntimeConfigKey[]; invalid: string[]; unknown: string[] }> {
  const seeded: RuntimeConfigKey[] = [];
  const invalid: string[] = [];
  const unknown: string[] = [];
  const validEntries: Array<{ key: RuntimeConfigKey; value: RuntimeConfig[RuntimeConfigKey] }> = [];
  // Seeding decides insert-vs-skip per key, so it must see live rows, not a
  // cached snapshot.
  const existing = await readAllRows({ forceFresh: true });
  const now = Date.now();

  for (const [rawKey, rawValue] of Object.entries(input)) {
    if (!RUNTIME_KEYS.includes(rawKey as RuntimeConfigKey)) {
      unknown.push(rawKey);
      continue;
    }
    const key = rawKey as RuntimeConfigKey;
    const def = RUNTIME_CONFIG_SCHEMA[key] as RuntimeConfigKeyDef<RuntimeConfig[RuntimeConfigKey]>;
    const validated = def.validate(rawValue);
    if (validated === undefined) {
      invalid.push(rawKey);
      continue;
    }
    validEntries.push({ key, value: validated });
  }

  if (unknown.length > 0 || invalid.length > 0) {
    return { seeded, invalid, unknown };
  }

  for (const entry of validEntries) {
    if (existing.has(entry.key)) continue;
    try {
      await db
        .insert(adminSettings)
        .values({
          key: entry.key,
          valueJson: serializeForStorage(entry.value) as never,
          source,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: adminSettings.key });
      seeded.push(entry.key);
    } catch (error) {
      logDegraded(serverLogger, {
        event: 'admin.runtime_config.seed.failed',
        msg: 'Runtime config seed failed',
        step: 'seed_runtime_config_key',
        context: { key: entry.key, source },
        error,
      });
    }
  }

  if (seeded.length > 0) invalidateRuntimeConfigCache();

  return { seeded, invalid, unknown };
}

export { RUNTIME_KEYS };
