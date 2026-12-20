import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { db } from '@openreader/database';
import { userPreferences } from '@openreader/database/schema';
import { type SyncedPreferencesPatch } from '@/types/user-state';
import { resolveUserStateScope } from '@/lib/server/user/resolve-state-scope';
import { coerceTimestampMs, nowTimestampMs } from '@/lib/shared/timestamps';
import { listAdminProviders } from '@/lib/server/admin/providers';
import { getResolvedRuntimeConfig } from '@/lib/server/runtime-config';
import { errorToLog, serverLogger } from '@/lib/server/logger';
import { errorResponse } from '@/lib/server/errors/next-response';
import { getComputeWorkerClient, isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import { readerUserKey } from '@/lib/server/reader/presence';
import {
  sanitizePreferencesPatch,
  type PreferenceNormalizationContext,
} from '@/lib/server/user/preferences-normalize';

export const dynamic = 'force-dynamic';

function serializePreferencesForDb(payload: Record<string, unknown>): Record<string, unknown> | string {
  if (process.env.POSTGRES_URL) return payload;
  return JSON.stringify(payload);
}

function deserializePreferences(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function loadPreferenceNormalizationContext(): Promise<PreferenceNormalizationContext> {
  const [runtimeConfig, providers] = await Promise.all([
    getResolvedRuntimeConfig(),
    listAdminProviders(),
  ]);
  return {
    showAllProviderModels: runtimeConfig.showAllProviderModels,
    sharedProviders: providers
      .filter((entry) => entry.enabled)
      .map((entry) => ({
        slug: entry.slug,
        providerType: entry.providerType,
        defaultModel: entry.defaultModel,
        defaultInstructions: entry.defaultInstructions,
        defaultModelOptions: entry.defaultModelOptions,
      })),
  };
}

function parseStoredPreferences(
  value: unknown,
  context: PreferenceNormalizationContext,
): { patch: SyncedPreferencesPatch; migrated: boolean } {
  const payload = deserializePreferences(value);
  const sanitized = sanitizePreferencesPatch(payload, context, { fillMissingProvider: true });
  return { ...sanitized, migrated: sanitized.migrated || '_meta' in payload };
}

function normalizeClientUpdatedAtMs(value: unknown): number {
  const normalized = coerceTimestampMs(value, nowTimestampMs());
  if (normalized <= 0) return nowTimestampMs();
  return normalized;
}

function preferenceRow(userId: string) {
  return db.select({
    dataJson: userPreferences.dataJson,
    clientUpdatedAtMs: userPreferences.clientUpdatedAtMs,
  }).from(userPreferences).where(eq(userPreferences.userId, userId)).limit(1);
}

function unchangedPreferenceRow(userId: string, row: { dataJson: unknown; clientUpdatedAtMs: number }) {
  // The client timestamp orders requests but isn't a unique revision. Two
  // tabs can send the same millisecond, so match the data snapshot too.
  return and(
    eq(userPreferences.userId, userId),
    eq(userPreferences.clientUpdatedAtMs, row.clientUpdatedAtMs),
    eq(userPreferences.dataJson, row.dataJson),
  );
}

export async function GET(req: NextRequest) {
  try {
    const normalizationContext = await loadPreferenceNormalizationContext();
    const scope = await resolveUserStateScope(req);
    if (scope instanceof Response) return scope;

    const [row] = await preferenceRow(scope.ownerUserId);
    const stored = parseStoredPreferences(row?.dataJson, normalizationContext);
    const storedPatch = stored.patch;
    const clientUpdatedAtMs = Number(row?.clientUpdatedAtMs ?? 0);

    if (row && stored.migrated) {
      const updatedAt = nowTimestampMs();
      await db
        .update(userPreferences)
        .set({
          dataJson: serializePreferencesForDb(storedPatch),
          updatedAt,
        })
        .where(unchangedPreferenceRow(scope.ownerUserId, row));
    }

    return NextResponse.json({
      preferences: storedPatch,
      clientUpdatedAtMs,
      hasStoredPreferences: Boolean(row),
    });
  } catch (error) {
    serverLogger.error({
      event: 'user.preferences.load.failed',
      error: errorToLog(error),
    }, 'Failed to load user preferences');
    return errorResponse(error, {
      apiErrorMessage: 'Failed to load user preferences',
      normalize: { code: 'USER_PREFERENCES_LOAD_FAILED', errorClass: 'db' },
    });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const scope = await resolveUserStateScope(req);
    if (scope instanceof Response) return scope;

    const body = (await req.json().catch(() => null)) as
      | { patch?: unknown; clientUpdatedAtMs?: unknown; expectedAccountId?: unknown }
      | null;
    // A delayed preference write must not follow a newer login cookie into a
    // different account. This value can only reject, never select the owner.
    if (body?.expectedAccountId !== undefined && body.expectedAccountId !== scope.ownerUserId) {
      return NextResponse.json({ error: 'The signed-in account changed. Try again.' }, { status: 409 });
    }
    const normalizationContext = await loadPreferenceNormalizationContext();
    const patch = sanitizePreferencesPatch(
      body?.patch,
      normalizationContext,
      { fillMissingProvider: false },
    ).patch;
    const clientUpdatedAtMs = normalizeClientUpdatedAtMs(body?.clientUpdatedAtMs);

    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ error: 'No valid preferences provided' }, { status: 400 });
    }

    let mergedPatch: SyncedPreferencesPatch | undefined;
    for (let attempt = 0; attempt < 5; ++attempt) {
      const [existing] = await preferenceRow(scope.ownerUserId);
      const existingUpdated = Number(existing?.clientUpdatedAtMs ?? 0);
      const existingPatch = parseStoredPreferences(existing?.dataJson, normalizationContext).patch;

      if (existing && clientUpdatedAtMs < existingUpdated) {
        return NextResponse.json({
          preferences: existingPatch,
          clientUpdatedAtMs: existingUpdated,
          applied: false,
        });
      }

      const candidate = { ...existingPatch, ...patch };
      const values = {
        dataJson: serializePreferencesForDb(candidate),
        clientUpdatedAtMs,
        updatedAt: nowTimestampMs(),
      };
      // Preserve whole-key normalization and replacement, but never write a
      // merge based on a superseded snapshot or a just-created row.
      const updated = existing
        ? await db.update(userPreferences).set(values).where(unchangedPreferenceRow(scope.ownerUserId, existing))
          .returning({ userId: userPreferences.userId })
        : await db.insert(userPreferences).values({ userId: scope.ownerUserId, ...values })
          .onConflictDoNothing({ target: [userPreferences.userId] }).returning({ userId: userPreferences.userId });
      if (updated.length) {
        mergedPatch = candidate;
        break;
      }
    }
    if (!mergedPatch) {
      return NextResponse.json({ error: 'Preferences changed while saving. Try again.' }, { status: 409 });
    }

    // Choosing a sharing default answers any app waiting on it, and closes the question on every page.
    if (patch.readerSharing && patch.readerSharing !== 'ask' && isComputeWorkerAvailable()) {
      await getComputeWorkerClient().readerSharingAnswered(readerUserKey(scope.ownerUserId)).catch((error: unknown) => {
        serverLogger.warn({ event: 'reader.sharing.answer_notify_failed', error: errorToLog(error) }, 'Could not tell waiting apps about the sharing answer');
      });
    }

    return NextResponse.json({
      preferences: mergedPatch,
      clientUpdatedAtMs,
      applied: true,
    });
  } catch (error) {
    serverLogger.error({
      event: 'user.preferences.update.failed',
      error: errorToLog(error),
    }, 'Failed to update user preferences');
    return errorResponse(error, {
      apiErrorMessage: 'Failed to update user preferences',
      normalize: { code: 'USER_PREFERENCES_UPDATE_FAILED', errorClass: 'db' },
    });
  }
}
