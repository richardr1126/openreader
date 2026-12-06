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

// The initiating request has a 60-second hosted deadline. An abandoned
// request must not permanently suppress retries after the server exits.
const REPLACEMENT_REQUEST_LEASE_MS = 120_000;

const hasLiveReplacementRequest = (pin: PdfLayoutPin | undefined) => Boolean(
  pin?.replacementRequestId && (pin.replacementRequestExpiresAtMs ?? 0) > Date.now(),
);

export type PinnedPdfLayoutResolution = PdfLayoutResolution & {
  /** A newer layout exists that this reader has neither taken nor dismissed. */
  updateAvailable: boolean;
  replacement?: { operationId: string; parserVersion: string };
  replacementPending?: boolean;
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
  const replacementPending = hasLiveReplacementRequest(pin);
  if (pin?.replacementOperationId) {
    const replacement = await getComputeWorkerClient().getOperation<PdfLayoutResult>(pin.replacementOperationId);
    if (pin.parserVersion && replacement?.subject.kind === 'pdf_layout' && replacement.subject.documentId === scope.documentId
      && replacement.subject.namespace === null) {
      if (replacement.status !== 'succeeded') {
        return {
          ...resolved, operation: replacement, updateAvailable: false,
          replacement: { operationId: replacement.opId, parserVersion: pin.parserVersion },
          replacementPending,
        };
      }
      // Confirm the published version against the worker's artifact reference.
      // This also covers a parser rollout between the version lookup and admission.
      const objectKey = replacement.result?.parsedObjectKey;
      const published = objectKey && resolved.artifact?.objectKey !== objectKey
        ? (await resolveLayout(scope.documentId, undefined)).artifact
        : resolved.artifact;
      await clearPinnedPdfLayoutReplacement(
        scope, pin.replacementOperationId, published?.objectKey === objectKey ? published?.parserVersion : undefined,
      );
      return resolvePinnedPdfLayout(scope);
    }
    await clearPinnedPdfLayoutReplacement(scope, pin.replacementOperationId);
    return resolvePinnedPdfLayout(scope);
  }
  const version = resolved.artifact?.parserVersion;
  // Pins the layout served: the first one opened, or the newest stored one
  // when the pinned version's layout is gone. A pin moved meanwhile wins.
  if (version && version !== pin?.parserVersion && !replacementPending) {
    const winner = await writePin(scope, stored => stored?.parserVersion === pin?.parserVersion
      && !stored?.replacementOperationId && !hasLiveReplacementRequest(stored)
      ? { dismissedParserVersion: stored?.dismissedParserVersion, parserVersion: version }
      : null);
    // A concurrent explicit replacement takes precedence over automatic fallback.
    if (winner?.parserVersion !== version || winner.replacementOperationId || hasLiveReplacementRequest(winner)) {
      return resolvePinnedPdfLayout(scope);
    }
  }
  return {
    ...resolved,
    replacementPending,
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

/** Reserve the explicit redo before admission so a late response cannot supersede a newer redo. */
export async function beginPinnedPdfLayoutReplacement(scope: LayoutScope, requestId: string): Promise<string> {
  const { currentParserVersion } = await resolveLayout(scope.documentId, undefined);
  const expiresAtMs = Date.now() + REPLACEMENT_REQUEST_LEASE_MS;
  await writePin(scope, stored => ({
    parserVersion: currentParserVersion,
    replacementRequestId: requestId,
    replacementRequestExpiresAtMs: expiresAtMs,
    replacementOperationId: stored?.parserVersion === currentParserVersion ? stored.replacementOperationId : undefined,
  }));
  return currentParserVersion;
}

/** Record only the result of the currently owned request, or a retry of the same failed operation. */
export async function recordPinnedPdfLayoutReplacement(
  scope: LayoutScope,
  parserVersion: string,
  opId: string,
  owner: { requestId: string } | { failedOperationId: string; previousParserVersion: string },
): Promise<boolean> {
  const pin = await writePin(scope, stored => {
    if (!stored) return null;
    const requestPending = hasLiveReplacementRequest(stored);
    if ('requestId' in owner) {
      if (!requestPending || stored.replacementRequestId !== owner.requestId || stored.parserVersion !== parserVersion) return null;
    } else if (requestPending || stored.replacementOperationId !== owner.failedOperationId
      || stored.parserVersion !== owner.previousParserVersion) return null;
    return {
      ...stored, parserVersion, replacementRequestId: undefined,
      replacementRequestExpiresAtMs: undefined, replacementOperationId: opId,
    };
  });
  return pin?.parserVersion === parserVersion && pin.replacementOperationId === opId;
}

export async function abandonPinnedPdfLayoutReplacement(scope: LayoutScope, requestId: string): Promise<void> {
  await writePin(scope, stored => stored?.replacementRequestId === requestId
    ? { ...stored, replacementRequestId: undefined, replacementRequestExpiresAtMs: undefined }
    : null);
}

async function clearPinnedPdfLayoutReplacement(scope: LayoutScope, opId: string, publishedParserVersion?: string): Promise<void> {
  await writePin(scope, stored => stored?.replacementOperationId === opId
    ? {
        ...stored, replacementOperationId: undefined,
        parserVersion: !hasLiveReplacementRequest(stored) && publishedParserVersion
          ? publishedParserVersion : stored.parserVersion,
      }
    : null);
}

/** "Not now": the reader is not offered this version again. */
export async function dismissPdfLayoutUpdate(scope: LayoutScope): Promise<void> {
  const { currentParserVersion } = await resolveLayout(scope.documentId, undefined);
  await writePin(scope, (stored) => ({ ...stored, dismissedParserVersion: currentParserVersion }));
}
