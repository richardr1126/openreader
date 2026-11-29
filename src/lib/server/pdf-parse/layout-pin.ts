import { and, eq } from 'drizzle-orm';
import { db } from '@openreader/database';
import { documentSettings } from '@openreader/database/schema';
import { getComputeWorkerClient } from '@/lib/server/compute-worker/client';
import { documentKey } from '@/lib/server/documents/blobstore';
import type { PdfLayoutResolution } from '@/lib/server/compute-worker/protocol';
import { mergeDocumentSettings } from '@/lib/shared/document-settings';
import { nowTimestampMs } from '@/lib/shared/timestamps';
import type { PdfLayoutPin } from '@/types/document-settings';

/**
 * Each reader keeps the PDF layout (parser version) it first opened a document
 * with, so a parser release never changes its narration or highlights until it
 * chooses to update. The pin lives in the reader's document settings, written
 * only here; the settings route preserves it from client snapshots.
 */
type LayoutScope = { documentId: string; storageUserId: string };

export type PinnedPdfLayoutResolution = PdfLayoutResolution & {
  /** A newer layout exists that this reader has neither taken nor dismissed. */
  updateAvailable: boolean;
};

async function readStoredSettings({ documentId, storageUserId }: LayoutScope): Promise<Record<string, unknown> | null> {
  const [row] = await db.select({ dataJson: documentSettings.dataJson }).from(documentSettings)
    .where(and(eq(documentSettings.documentId, documentId), eq(documentSettings.userId, storageUserId)))
    .limit(1) as Array<{ dataJson: unknown }>;
  if (!row) return null;
  try {
    const value = typeof row.dataJson === 'string' ? JSON.parse(row.dataJson) : row.dataJson;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function readPin(stored: Record<string, unknown> | null): PdfLayoutPin | undefined {
  return mergeDocumentSettings(undefined, stored).pdfLayout;
}

/** Writes the pin alone, leaving the client's settings and their write time as they are. */
async function writePin(scope: LayoutScope, stored: Record<string, unknown> | null, pin: PdfLayoutPin): Promise<void> {
  const data = { schemaVersion: 1, ...stored, pdfLayout: pin };
  const dataJson = (process.env.POSTGRES_URL ? data : JSON.stringify(data)) as never;
  const updatedAt = nowTimestampMs();
  await db.insert(documentSettings)
    .values({ documentId: scope.documentId, userId: scope.storageUserId, dataJson, clientUpdatedAtMs: 0, updatedAt })
    .onConflictDoUpdate({ target: [documentSettings.documentId, documentSettings.userId], set: { dataJson, updatedAt } });
}

function resolveLayout(documentId: string, parserVersion: string | undefined): Promise<PdfLayoutResolution> {
  return getComputeWorkerClient().resolvePdfLayout({
    documentId,
    namespace: null,
    documentObjectKey: documentKey(documentId, null),
    ...(parserVersion ? { parserVersion } : {}),
  });
}

/** The layout this reader reads and narrates, pinning it the first time. */
export async function resolvePinnedPdfLayout(scope: LayoutScope): Promise<PinnedPdfLayoutResolution> {
  const stored = await readStoredSettings(scope);
  const pin = readPin(stored);
  const resolved = await resolveLayout(scope.documentId, pin?.parserVersion);
  const version = resolved.artifact?.parserVersion;
  if (version && version !== pin?.parserVersion) await writePin(scope, stored, { ...pin, parserVersion: version });
  return {
    ...resolved,
    updateAvailable: Boolean(version && version !== resolved.currentParserVersion
      && pin?.dismissedParserVersion !== resolved.currentParserVersion),
  };
}

/** Moves the reader to the current parser version, whose layout may still need parsing. */
export async function pinCurrentPdfLayout(scope: LayoutScope): Promise<PinnedPdfLayoutResolution> {
  const stored = await readStoredSettings(scope);
  const { currentParserVersion } = await resolveLayout(scope.documentId, undefined);
  await writePin(scope, stored, { parserVersion: currentParserVersion });
  return resolvePinnedPdfLayout(scope);
}

/** "Not now": the reader is not offered this version again. */
export async function dismissPdfLayoutUpdate(scope: LayoutScope): Promise<void> {
  const stored = await readStoredSettings(scope);
  const { currentParserVersion } = await resolveLayout(scope.documentId, undefined);
  await writePin(scope, stored, { ...readPin(stored), dismissedParserVersion: currentParserVersion });
}
