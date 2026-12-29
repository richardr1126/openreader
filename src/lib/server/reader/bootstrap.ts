import { GetObjectCommand } from '@aws-sdk/client-s3';
import { and, eq } from 'drizzle-orm';
import { db } from '@openreader/database';
import {
  documentSettings,
  documents,
  userDocumentProgress,
  userPreferences,
} from '@openreader/database/schema';
import type { NextRequest } from 'next/server';
import { DEFAULT_DOCUMENT_SETTINGS, type DocumentSettings } from '@/types/document-settings';
import type { BaseDocument } from '@/types/documents';
import type { ParsedPdfDocument } from '@/types/parsed-pdf';
import type {
  ReaderBootstrapResult,
  ReaderPayload,
} from '@/types/reader-bootstrap';
import { mergeDocumentSettings } from '@/lib/shared/document-settings';
import type { ReadingPosition } from '@/lib/shared/reading-position';
import {
  createOrReuseCurrentPdfParseOperation,
} from '@/lib/server/pdf-parse/operation';
import { recordPinnedPdfLayoutReplacement, resolvePinnedPdfLayout } from '@/lib/server/pdf-parse/layout-pin';
import {
  isCurrentPdfParseOperationAuthoritative,
} from '@/lib/server/pdf-parse/snapshot';
import { getResolvedRuntimeConfig } from '@/lib/server/runtime-config';
import {
  ComputeAdmissionLimitedError,
  createAdmittedComputeOperation,
} from '@/lib/server/compute-limits/run-admitted';
import { getS3Config, getS3InternalClient } from '@/lib/server/storage/s3';
import {
  resolveSegmentDocumentScope,
  type ResolvedSegmentDocumentScope,
} from '@/lib/server/tts/segments-auth';
import { nowTimestampMs } from '@/lib/shared/timestamps';
import { toBaseDocument, type StoredDocumentRow } from '@/lib/server/documents/document-row';
import { detectTextLanguage } from '@/lib/server/documents/text-language';
import { resolvePdfOperationReadiness } from './bootstrap-progress';
import { resolveReaderPlaybackPlan, type PreparedReaderPlan } from './playback';

type DocumentRow = StoredDocumentRow & { userId: string };

export type ReaderBootstrapResolution = {
  result: ReaderBootstrapResult;
  operationId?: string;
};

export type ReaderBootstrapResolveOptions = {
  markOpened?: boolean;
  retryPdf?: boolean;
  /** Report the parse without starting one. */
  observeOnly?: boolean;
  /** Let an admission refusal reach the caller, with its retry time. */
  throwAdmissionLimit?: boolean;
};

export function storedRecord(value: unknown): Record<string, unknown> {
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

function toReadingPosition(row: {
  segmentKey: string | null;
  segmentOrdinal: number;
} | undefined): ReadingPosition | null {
  if (!row) return null;
  return {
    segmentKey: row.segmentKey ?? null,
    segmentOrdinal: Math.max(0, Number(row.segmentOrdinal ?? 0)),
  };
}

export async function ensurePdfReady(
  documentId: string,
  scope: ResolvedSegmentDocumentScope,
  options: ReaderBootstrapResolveOptions,
): Promise<ReaderBootstrapResolution | { parsedDocument: ParsedPdfDocument; layoutUpdateAvailable: boolean }> {
  const input = {
    documentId,
    namespace: null,
  };
  // A redo pins the reader before queuing a replacement. Only follow the
  // worker's canonical operation for that pinned layout, not caller input.
  const layoutScope = { documentId, storageUserId: scope.storageUserId };
  let resolved = await resolvePinnedPdfLayout(layoutScope);
  const failedResult = resolved.operation?.status === 'failed'
    ? resolvePdfOperationReadiness(resolved.operation)?.result
    : undefined;
  const retryRequested = options.retryPdf && !options.observeOnly
    && failedResult?.status === 'error' && failedResult.retryable;
  if (resolved.replacementPending && (retryRequested || (!resolved.artifact && !resolved.operation))) {
    return { result: { status: 'error', message: 'A new PDF layout redo is already starting. Try again shortly.', retryable: true } };
  }
  const retryFailed = retryRequested && !resolved.replacementPending;
  const replacement = retryFailed ? resolved.replacement : undefined;
  const forceToken = replacement ? `retry:${replacement.operationId}` : undefined;
  if (retryFailed || (!resolved.artifact && !resolved.operation)) {
    if (options.observeOnly) {
      return { result: { status: 'error', message: 'PDF preparation has not started.', retryable: true } };
    }
    const runtimeConfig = await getResolvedRuntimeConfig();
    try {
      const operation = await createAdmittedComputeOperation({
        policy: runtimeConfig.computeLimitPolicies,
        action: 'pdf_layout',
        requestKey: `${documentId}:${scope.documentVersion}:${forceToken ?? 'current'}`,
        subject: {
          userId: scope.userId,
          isAnonymous: scope.isAnonymousUser,
        },
        create: () => createOrReuseCurrentPdfParseOperation({ ...input, ...(forceToken ? { forceToken } : {}) }),
      });
      const recorded = !replacement || await recordPinnedPdfLayoutReplacement(
        layoutScope, resolved.currentParserVersion, operation.opId, {
          failedOperationId: replacement.operationId, previousParserVersion: replacement.parserVersion,
        },
      );
      resolved = !recorded || operation.status === 'succeeded'
        ? await resolvePinnedPdfLayout(layoutScope)
        : { ...resolved, artifact: null, operation };
    } catch (error) {
      if (!(error instanceof ComputeAdmissionLimitedError) || options.throwAdmissionLimit) throw error;
      return {
        result: {
          status: 'error',
          message: 'PDF preparation is temporarily rate limited. Please try again shortly.',
          retryable: true,
        },
      };
    }
  }
  const currentOperation = resolved.operation;
  if (currentOperation && isCurrentPdfParseOperationAuthoritative(resolved)) {
    const readiness = resolvePdfOperationReadiness(currentOperation);
    if (readiness) return readiness;
  }
  if (resolved.artifact) {
    try {
      const object = await getS3InternalClient().send(new GetObjectCommand({
        Bucket: getS3Config().bucket,
        Key: resolved.artifact.objectKey,
      }));
      const body = await object.Body?.transformToString();
      if (!body) throw new Error('Parsed PDF artifact is empty');
      const parsedDocument = JSON.parse(body) as ParsedPdfDocument;
      if (!Array.isArray(parsedDocument.pages)) {
        throw new Error('Parsed PDF artifact does not contain pages');
      }
      return { parsedDocument, layoutUpdateAvailable: resolved.updateAvailable };
    } catch {
      return {
        result: {
          status: 'error',
          message: 'PDF preparation completed without a readable artifact.',
          retryable: true,
        },
      };
    }
  }
  return {
    result: {
      status: 'error',
      message: 'PDF preparation completed without a readable artifact.',
      retryable: true,
    },
  };
}


/** Samples a bounded prefix so large PDFs do not allocate a second full text. */
export function detectParsedPdfLanguage(parsedDocument: ParsedPdfDocument): string | null {
  const samples: string[] = [];
  let remaining = 60_000;
  for (const page of parsedDocument.pages) {
    for (const block of page.blocks) {
      if (remaining <= 0) break;
      const text = block.text.slice(0, remaining);
      samples.push(text);
      remaining -= text.length + 1;
    }
    if (remaining <= 0) break;
  }
  return detectTextLanguage(samples.join(' '));
}

export async function resolveReaderBootstrapState(
  request: NextRequest,
  documentId: string,
  options: ReaderBootstrapResolveOptions = {},
): Promise<ReaderBootstrapResolution | Response> {
  const scope = await resolveSegmentDocumentScope(request, documentId);
  if (scope instanceof Response) return scope;
  const preparation = await resolveOwnedReaderPreparation(request, documentId, scope, { ...options, markOpened: true });
  if (preparation instanceof Response || 'result' in preparation) return preparation;
  const { document, settings, settingsRevision, initialPosition, readyPlan, parsedPdfDocument, layoutUpdateAvailable } = preparation;
  const playback = { request: readyPlan.request, seekLayout: await readyPlan.loadInitialTimeline() };
  let payload: ReaderPayload;
  if (document.type === 'pdf') {
    if (!parsedPdfDocument) {
      return {
        result: {
          status: 'error',
          message: 'PDF preparation completed without a readable artifact.',
          retryable: true,
        },
      };
    }
    payload = {
      documentId,
      readerType: 'pdf',
      document: { ...document, type: 'pdf' },
      settings,
      settingsRevision,
      plan: readyPlan.plan,
      playback,
      initialPosition,
      parsedDocument: parsedPdfDocument,
      layoutUpdateAvailable,
    };
  } else if (document.type === 'epub') {
    payload = {
      documentId,
      readerType: 'epub',
      document: { ...document, type: 'epub' },
      settings,
      settingsRevision,
      plan: readyPlan.plan,
      playback,
      initialPosition,
    };
  } else {
    payload = {
      documentId,
      readerType: 'html',
      document: { ...document, type: 'html' },
      settings,
      settingsRevision,
      plan: readyPlan.plan,
      playback,
      initialPosition,
    };
  }
  return {
    result: {
      status: 'ready',
      payload,
    },
  };
}

type OwnedReaderPreparation = {
  document: BaseDocument;
  settings: DocumentSettings;
  settingsRevision: number;
  initialPosition: ReadingPosition | null;
  readyPlan: PreparedReaderPlan;
  parsedPdfDocument: ParsedPdfDocument | null;
  layoutUpdateAvailable: boolean;
};

/** Resolve the canonical plan without opening the reader or reading cached audio. */
export async function resolveOwnedReaderPreparation(
  request: NextRequest,
  documentId: string,
  scope: ResolvedSegmentDocumentScope,
  options: ReaderBootstrapResolveOptions = {},
): Promise<ReaderBootstrapResolution | OwnedReaderPreparation | Response> {
  let parsedPdfDocument: ParsedPdfDocument | null = null;
  let layoutUpdateAvailable = false;
  if (scope.readerType === 'pdf') {
    const pdfState = await ensurePdfReady(documentId, scope, options);
    if ('result' in pdfState) return pdfState;
    parsedPdfDocument = pdfState.parsedDocument;
    layoutUpdateAvailable = pdfState.layoutUpdateAvailable;
  }

  const [documentRows, settingsRows, progressRows, preferenceRows] = await Promise.all([
    db.select().from(documents).where(and(
      eq(documents.id, documentId),
      eq(documents.userId, scope.storageUserId),
    )).limit(1),
    db.select({ dataJson: documentSettings.dataJson, clientUpdatedAtMs: documentSettings.clientUpdatedAtMs }).from(documentSettings).where(and(
      eq(documentSettings.documentId, documentId),
      eq(documentSettings.userId, scope.storageUserId),
    )).limit(1),
    db.select({
      segmentKey: userDocumentProgress.segmentKey,
      segmentOrdinal: userDocumentProgress.segmentOrdinal,
    }).from(userDocumentProgress).where(and(
      eq(userDocumentProgress.documentId, documentId),
      eq(userDocumentProgress.userId, scope.userId),
    )).limit(1),
    db.select({ dataJson: userPreferences.dataJson }).from(userPreferences)
      .where(eq(userPreferences.userId, scope.userId)).limit(1),
  ]);
  const row = documentRows[0] as DocumentRow | undefined;
  if (!row) return Response.json({ error: 'Document not found' }, { status: 404 });
  if (row.type !== 'pdf' && row.type !== 'epub' && row.type !== 'html') {
    return {
      result: {
        status: 'error',
        message: `Document type "${row.type}" does not have a reader.`,
        retryable: false,
      },
    };
  }
  const settings = mergeDocumentSettings(
    DEFAULT_DOCUMENT_SETTINGS,
    storedRecord(settingsRows[0]?.dataJson),
  );
  const settingsRevision = Number(settingsRows[0]?.clientUpdatedAtMs ?? 0);
  const initialPosition = toReadingPosition(progressRows[0]);
  // Reuse the worker's parsed text; never parse a PDF again in the app.
  const detectedLanguage = !row.language && parsedPdfDocument ? detectParsedPdfLanguage(parsedPdfDocument) : null;
  const documentLanguage = row.language || detectedLanguage;
  const planResult = await resolveReaderPlaybackPlan(
    request, documentId, scope, settings, storedRecord(preferenceRows[0]?.dataJson), documentLanguage,
  );
  if ('result' in planResult) return planResult;

  const document: BaseDocument = toBaseDocument({ ...row, language: documentLanguage });
  if (options.markOpened || detectedLanguage) {
    await db.update(documents).set({
      ...(options.markOpened ? { recentlyOpenedAt: nowTimestampMs() } : {}),
      ...(detectedLanguage ? { language: detectedLanguage } : {}),
    }).where(and(
      eq(documents.id, documentId),
      eq(documents.userId, scope.storageUserId),
    ));
  }
  return { document, settings, settingsRevision, initialPosition, readyPlan: planResult, parsedPdfDocument, layoutUpdateAvailable };
}
