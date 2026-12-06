import { and, eq } from 'drizzle-orm';
import { db } from '@openreader/database';
import { documentSettings } from '@openreader/database/schema';
import { getComputeWorkerClient } from '@/lib/server/compute-worker/client';
import { documentKey } from '@/lib/server/documents/blobstore';
import { updateDocumentSettingsRow } from '@/lib/server/documents/settings-row';
import type { PdfLayoutResolution, PdfLayoutResult } from '@/lib/server/compute-worker/protocol';
import { mergeDocumentSettings } from '@/lib/shared/document-settings';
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

async function readPin({ documentId, storageUserId }: LayoutScope): Promise<PdfLayoutPin | undefined> {
  const [row] = await db.select({ dataJson: documentSettings.dataJson }).from(documentSettings)
    .where(and(eq(documentSettings.documentId, documentId), eq(documentSettings.userId, storageUserId)))
    .limit(1) as Array<{ dataJson: unknown }>;
  if (!row) return undefined;
  try {
    const value = typeof row.dataJson === 'string' ? JSON.parse(row.dataJson) : row.dataJson;
    return mergeDocumentSettings(undefined, value).pdfLayout;
  } catch {
    return undefined;
  }
}

/**
 * Applies `change` to the pin as stored when the write lands, leaving the
 * client's settings and their write time as they are. A null change writes
 * nothing.
 */
async function writePin(scope: LayoutScope, change: (pin: PdfLayoutPin | undefined) => PdfLayoutPin | null): Promise<PdfLayoutPin | undefined> {
  let result: PdfLayoutPin | undefined;
  await updateDocumentSettingsRow({ documentId: scope.documentId, userId: scope.storageUserId }, (row) => {
    const data = row?.data ?? {};
    const stored = mergeDocumentSettings(undefined, data).pdfLayout;
    const pin = change(stored);
    result = pin ?? stored;
    return pin ? { data: { schemaVersion: 1, ...data, pdfLayout: pin }, clientUpdatedAtMs: row?.clientUpdatedAtMs ?? 0 } : null;
  });
  return result;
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
  const pin = await readPin(scope);
  const resolved = await resolveLayout(scope.documentId, pin?.parserVersion);
  if (pin?.replacementOperationId) {
    const replacement = await getComputeWorkerClient().getOperation<PdfLayoutResult>(pin.replacementOperationId);
    if (replacement?.subject.kind === 'pdf_layout' && replacement.subject.documentId === scope.documentId
      && replacement.subject.namespace === null) {
      if (replacement.status !== 'succeeded') {
        return { ...resolved, operation: replacement, updateAvailable: false };
      }
      // Read again after observing publication; the first lookup could predate it.
      await clearPinnedPdfLayoutReplacement(scope, pin.replacementOperationId);
      return resolvePinnedPdfLayout(scope);
    }
    await clearPinnedPdfLayoutReplacement(scope, pin.replacementOperationId);
    return resolvePinnedPdfLayout(scope);
  }
  const version = resolved.artifact?.parserVersion;
  // Pins the layout served: the first one opened, or the newest stored one
  // when the pinned version's layout is gone. A pin moved meanwhile wins.
  if (version && version !== pin?.parserVersion) {
    const winner = await writePin(scope, (stored) => (stored?.parserVersion === pin?.parserVersion ? { dismissedParserVersion: stored?.dismissedParserVersion, parserVersion: version } : null));
    // Another request pinned first: serve its layout, so every request agrees.
    if (winner?.parserVersion !== version) return resolvePinnedPdfLayout(scope);
  }
  return {
    ...resolved,
    updateAvailable: Boolean(version && version !== resolved.currentParserVersion
      && pin?.dismissedParserVersion !== resolved.currentParserVersion),
  };
}

/** Moves the reader to the current parser version, whose layout may still need parsing. */
export async function pinCurrentPdfLayout(scope: LayoutScope): Promise<PinnedPdfLayoutResolution> {
  const { currentParserVersion } = await resolveLayout(scope.documentId, undefined);
  await writePin(scope, () => ({ parserVersion: currentParserVersion }));
  return resolvePinnedPdfLayout(scope);
}

/** Record only an operation created by the server for this reader's selected version. */
export async function recordPinnedPdfLayoutReplacement(scope: LayoutScope, parserVersion: string, opId: string): Promise<void> {
  await writePin(scope, stored => stored?.parserVersion === parserVersion
    ? { ...stored, replacementOperationId: opId }
    : null);
}

export async function clearPinnedPdfLayoutReplacement(scope: LayoutScope, opId: string): Promise<void> {
  await writePin(scope, stored => {
    if (!stored || stored.replacementOperationId !== opId) return null;
    const { replacementOperationId: _replacement, ...pin } = stored;
    return pin;
  });
}

/** "Not now": the reader is not offered this version again. */
export async function dismissPdfLayoutUpdate(scope: LayoutScope): Promise<void> {
  const { currentParserVersion } = await resolveLayout(scope.documentId, undefined);
  await writePin(scope, (stored) => ({ ...stored, dismissedParserVersion: currentParserVersion }));
}
