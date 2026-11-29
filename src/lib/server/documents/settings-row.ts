import { and, eq, isNull } from 'drizzle-orm';
import { db } from '@openreader/database';
import { documentSettings } from '@openreader/database/schema';
import { nowTimestampMs } from '@/lib/shared/timestamps';

export type StoredDocumentSettingsRow = { data: Record<string, unknown>; clientUpdatedAtMs: number };

type SettingsKey = { documentId: string; userId: string };

const MAX_ATTEMPTS = 5;

function parseData(value: unknown): Record<string, unknown> {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * The one writer of a reader's document settings row. The client's settings
 * and the server-owned layout pin share the row, so each write is computed
 * from the row as stored and only lands if nothing wrote it in between;
 * otherwise it is computed again from the newer row. `change` returns null to
 * leave the row as it is. Resolves to whether a write landed.
 */
export async function updateDocumentSettingsRow(
  key: SettingsKey,
  change: (row: StoredDocumentSettingsRow | null) => StoredDocumentSettingsRow | null,
): Promise<boolean> {
  const where = and(eq(documentSettings.documentId, key.documentId), eq(documentSettings.userId, key.userId));
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const [row] = await db.select({
      dataJson: documentSettings.dataJson,
      clientUpdatedAtMs: documentSettings.clientUpdatedAtMs,
      updatedAt: documentSettings.updatedAt,
    }).from(documentSettings).where(where).limit(1) as Array<{ dataJson: unknown; clientUpdatedAtMs: number; updatedAt: number | null }>;
    const next = change(row ? { data: parseData(row.dataJson), clientUpdatedAtMs: Number(row.clientUpdatedAtMs ?? 0) } : null);
    if (!next) return false;
    const dataJson = (process.env.POSTGRES_URL ? next.data : JSON.stringify(next.data)) as never;
    // Strictly increasing, so two writes in one millisecond still tell apart.
    const previousUpdatedAt = row?.updatedAt == null ? null : Number(row.updatedAt);
    const updatedAt = Math.max(nowTimestampMs(), (previousUpdatedAt ?? 0) + 1);
    const written = row
      ? await db.update(documentSettings)
        .set({ dataJson, clientUpdatedAtMs: next.clientUpdatedAtMs, updatedAt })
        .where(and(where, previousUpdatedAt === null ? isNull(documentSettings.updatedAt) : eq(documentSettings.updatedAt, previousUpdatedAt)))
        .returning({ documentId: documentSettings.documentId })
      : await db.insert(documentSettings)
        .values({ ...key, dataJson, clientUpdatedAtMs: next.clientUpdatedAtMs, updatedAt })
        .onConflictDoNothing()
        .returning({ documentId: documentSettings.documentId });
    if ((written as unknown[]).length > 0) return true;
  }
  throw new Error('Document settings kept changing during the update');
}
