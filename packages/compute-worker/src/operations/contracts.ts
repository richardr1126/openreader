import type { ModelComponentProgress, ModelDownloadProgress } from '../inference/model-download';
import type { ParsedPdfDocument } from '../api/types';
import type { WorkerOperationAction } from '@openreader/runtime-config/compute-limits';

export type {
  TTSAudioBuffer,
  TTSAudioBytes,
  TTSSentenceAlignment,
  TTSSentenceWord,
} from '../api/types';
export type {
  ParsedPdfBlockKind,
  ParsedPdfBlockFragment,
  ParsedPdfBlock,
  ParsedPdfPage,
  ParsedPdfDocument,
} from '../api/types';

/**
 * Every parser version a layout may still be stored under, newest first. A
 * reader keeps the version it opened a PDF with until it updates, so a new
 * version is added here rather than replacing the old one.
 */
export const PDF_PARSER_VERSIONS = [
  // Reads text that a page's /Rotate turns upright, as on landscape pages.
  'pp-doclayoutv3-onnx@800+pdfjs@4.8.69+graphic-text-v1+visual-lines-v2+page-rotation-v1',
  // Keeps subscripts with their word when a citation marker sits higher on the line.
  'pp-doclayoutv3-onnx@800+pdfjs@4.8.69+graphic-text-v1+visual-lines-v2',
  // Keeps mixed-font runs and inline math in their visual line (#263).
  'pp-doclayoutv3-onnx@800+pdfjs@4.8.69+graphic-text-v1+visual-lines-v1',
  // Keeps selectable text inside detected tables, charts and figures (#243).
  'pp-doclayoutv3-onnx@800+pdfjs@4.8.69+graphic-text-v1',
  'pp-doclayoutv3-onnx@800+pdfjs@4.8.69',
] as const;
export const PDF_PARSER_VERSION: string = PDF_PARSER_VERSIONS[0];
export const DOCUMENT_PREVIEW_RENDERER_VERSION = 'document-preview@pdfjs-4.8.69+epub-cover-v1';
export const DOCX_CONVERTER_VERSION = 'docx-to-pdf@libreoffice-v1';

export function encodeParserVersion(parserVersion: string, defaultVersion = PDF_PARSER_VERSION): string {
  return encodeURIComponent(parserVersion.trim() || defaultVersion);
}

export interface PdfLayoutJobBase {
  documentId: string;
  namespace: string | null;
}

export interface PdfLayoutJobRequest extends PdfLayoutJobBase {
  documentObjectKey: string;
}

export interface TtsPlaybackJobRequest {
  sessionId: string;
  userId: string;
  storageUserId: string;
  documentId: string;
  documentVersion: number;
  readerType: 'pdf' | 'epub' | 'html';
  settingsHash: string;
  settingsJson: unknown;
  planObjectKey: string;
  /**
   * Distinguishes bounded generation runs for the same session. Initial session
   * creation may omit this; cursor-driven continuations set a fresh token so the
   * operation dedupe key does not reuse a prior terminal run.
   */
  generationRunId?: string;
  /** Absolute epoch-ms expiry for the ephemeral playback session. */
  expiresAt?: number;
  /**
   * How many segments ahead of the client's playback cursor the worker may
   * generate while the client is connected (cursor is fresh). When the cursor
   * goes stale (client disconnected / JS suspended) the worker stops honoring
   * this window and generates forward up to the `backgroundExtent` boundary so
   * background playback survives. Omitted ⇒ a small default window.
   */
  aheadWindow?: number;
  /**
   * On disconnect, how far the worker keeps generating so background playback
   * continues without the client: 'section' = finish the current PDF page /
   * EPUB chapter; 'document' = generate to the end of the forward plan.
   */
  backgroundExtent?: 'section' | 'document';
  /**
   * Export/download runs are not playback-window bounded. They fill the whole
   * forward plan even while the cursor is fresh.
   */
  generationExtent?: 'window' | 'document';
  /**
   * Document runs only: regenerate segments whose sidecar recorded a terminal
   * synthesis error instead of keeping their silence replacement.
   */
  retryErroredSegments?: boolean;
  planning: {
    /** Optional absolute worker-plan ordinal selected by the UI from a known plan row. */
    selectedOrdinal?: number;
    maxBlockLength?: number;
    enforceSourceBoundaries?: boolean;
    language?: string;
    /**
     * Worker-owned derivation input. The worker reads the document artifact and
     * derives source units itself, so generation can continue independently of
     * the client. `extent` bounds how far ahead the worker generates.
     */
    documentSource?: {
      namespace: string | null;
      skipBlockKinds?: string[];
      extent: 'section' | 'document';
      /** HTML: parse as plain text (.txt) rather than markdown. */
      isPlainText?: boolean;
      layoutRevision?: string | null;
      /** PDF: the parser version whose layout the reader is pinned to. */
      parserVersion?: string;
    };
  };
}

export interface TtsPlaybackJobResult {
  sessionId: string;
  planObjectKey?: string;
  timing?: WorkerJobTiming;
}

export interface TtsPlaybackPlanJobRequest {
  userId: string;
  storageUserId: string;
  documentId: string;
  documentVersion: number;
  readerType: 'pdf' | 'epub' | 'html';
  settingsHash: string;
  settingsJson: unknown;
  planning: TtsPlaybackJobRequest['planning'];
}

export interface TtsPlaybackPlanJobResult {
  planObjectKey: string;
  planSignature: string;
  startOrdinal: number;
  plannedCount: number;
  timing?: WorkerJobTiming;
}

export type TtsPlaybackExportFormat = 'mp3' | 'm4b';

export interface TtsPlaybackExportArtifactRequest {
  artifactId: string;
  sessionId: string;
  userId: string;
  storageUserId: string;
  documentId: string;
  documentVersion: number;
  readerType: 'pdf' | 'epub' | 'html';
  settingsHash: string;
  settingsJson: unknown;
  planObjectKey: string;
  format: TtsPlaybackExportFormat;
  speed: number;
  /** Export one settled chapter (plan locator group) instead of the book. */
  chapterIndex?: number;
}

export interface TtsPlaybackExportArtifactMetadata {
  schemaVersion: 1;
  artifactId: string;
  sessionId: string;
  storageUserId: string;
  documentId: string;
  documentVersion: number;
  readerType: 'pdf' | 'epub' | 'html';
  settingsHash: string;
  planObjectKey: string;
  format: TtsPlaybackExportFormat;
  speed: number;
  objectKey: string;
  contentType: string;
  byteLength: number;
  generatedSegments?: number;
  skippedSegments?: number;
  plannedSegments?: number;
  chapterIndex?: number;
  dispositionFilename: string;
  sourceSessionId: string;
  sourcePlanObjectKey: string;
  status: 'ready';
  createdAt: number;
}

export interface TtsPlaybackExportArtifactResult {
  artifact: TtsPlaybackExportArtifactMetadata;
  timing?: WorkerJobTiming;
}

export type DocumentPreviewKind = 'card';

/** What a cover is drawn from: a PDF's first page, an EPUB's cover image, or a text document's opening page. */
export type DocumentPreviewSourceType = 'pdf' | 'epub' | 'markdown' | 'text';

export interface DocumentPreviewJobRequest {
  documentId: string;
  namespace: string | null;
  documentType: DocumentPreviewSourceType;
  sourceObjectKey: string;
  sourceLastModifiedMs: number;
  previewKind: DocumentPreviewKind;
  rendererVersion?: string;
  targetWidth?: number;
}

export interface DocumentPreviewArtifactMetadata {
  schemaVersion: 1;
  documentId: string;
  namespace: string | null;
  documentType: DocumentPreviewSourceType;
  sourceObjectKey: string;
  sourceLastModifiedMs: number;
  previewKind: DocumentPreviewKind;
  rendererVersion: string;
  objectKey: string;
  metadataObjectKey: string;
  contentType: 'image/jpeg';
  width: number;
  height: number | null;
  byteLength: number;
  eTag: string | null;
  status: 'ready';
  createdAt: number;
}

export interface DocumentPreviewJobResult {
  artifact: DocumentPreviewArtifactMetadata;
  timing?: WorkerJobTiming;
}

export interface DocumentConversionJobRequest {
  conversionId: string;
  namespace: string | null;
  sourceObjectKey: string;
  sourceLastModifiedMs: number;
  sourceContentType: string;
  sourceEtag?: string | null;
  converterVersion?: string;
}

export interface DocumentConversionArtifactMetadata {
  schemaVersion: 1;
  conversionId: string;
  namespace: string | null;
  sourceObjectKey: string;
  sourceLastModifiedMs: number;
  sourceContentType: string;
  sourceEtag: string | null;
  converterVersion: string;
  objectKey: string;
  metadataObjectKey: string;
  contentType: 'application/pdf';
  byteLength: number;
  documentId: string;
  status: 'ready';
  createdAt: number;
}

export interface DocumentConversionJobResult {
  artifact: DocumentConversionArtifactMetadata;
  timing?: WorkerJobTiming;
}

export interface AccountExportJobRequest {
  artifactId: string;
  userId: string;
  storageUserId: string;
  namespace: string | null;
  schemaVersion: number;
  manifestHash: string;
  manifestObjectKey: string;
}

export interface AccountExportArtifactMetadata {
  schemaVersion: 1;
  artifactId: string;
  userId: string;
  storageUserId: string;
  namespace: string | null;
  exportSchemaVersion: number;
  manifestHash: string;
  manifestObjectKey: string;
  objectKey: string;
  contentType: 'application/zip';
  byteLength: number;
  dispositionFilename: string;
  status: 'ready';
  createdAt: number;
}

export interface AccountExportJobResult {
  artifact: AccountExportArtifactMetadata;
  timing?: WorkerJobTiming;
}

export type EmailDeliveryPurpose = 'email_verification' | 'password_reset' | 'admin_test';

export interface EmailDeliveryJobRequest {
  deliveryId: string;
  purpose: EmailDeliveryPurpose;
  envelopeCiphertext: string;
  envelopeIv: string;
  expiresAt: number;
}

export interface EmailDeliveryJobResult {
  deliveryId: string;
  status: 'accepted';
  resendMessageId: string;
}

/** A model the worker can download ahead of first use. Only local Kokoro today. */
export type DownloadableModel = 'kokoro-82m';

export interface ModelDownloadJobRequest {
  model: DownloadableModel;
}

export interface ModelDownloadJobResult {
  model: DownloadableModel;
}

export const MAINTENANCE_TASKS = [
  'delete-users', 'expire-anonymous-users', 'reap-orphaned-blobs',
  'cleanup-temp-uploads', 'retry-storage-cleanups', 'repair-storage-usage',
] as const;
export type MaintenanceTask = typeof MAINTENANCE_TASKS[number];

export interface MaintenanceJobRequest {
  runId: string;
  task: MaintenanceTask;
  userIds?: string[];
  idleBefore?: number;
  activeSince?: number;
}

export interface MaintenanceProgress {
  phase: string;
  completed: number;
  failed: number;
}

export interface MaintenanceJobResult {
  summary: string;
  completed: number;
  failed: number;
}

export type PdfLayoutJobResult =
  | {
    parsed: ParsedPdfDocument;
    parsedObjectKey?: never;
    timing?: WorkerJobTiming;
  }
  | {
    parsed?: never;
    parsedObjectKey: string;
    timing?: WorkerJobTiming;
  };

export type WorkerJobState = 'queued' | 'running' | 'succeeded' | 'failed';

export interface WorkerJobErrorShape {
  message: string;
  code?: string;
}

export interface WorkerJobTiming {
  queueWaitMs?: number;
  s3FetchMs?: number;
  computeMs?: number;
}

export type PdfLayoutProgressPhase = 'download_model' | 'infer' | 'merge';

export interface PdfLayoutProgress {
  totalPages: number;
  pagesParsed: number;
  currentPage?: number;
  phase: PdfLayoutProgressPhase;
  downloadedBytes?: number;
  totalBytes?: number;
}

/**
 * Lightweight progress watermark for a TTS playback job, pushed to the client via
 * the operation-events SSE channel. `completedCount` is the authoritative count
 * of generated sidecars for the plan, including audio that existed before this
 * run. `completedThroughOrdinal` is the highest ordinal this run has settled
 * (completed or skipped): a lightweight wake-up watermark for live
 * playback/timeline refreshes and the run's generation frontier.
 */
export interface TtsPlaybackProgress {
  completedThroughOrdinal: number;
  completedCount: number;
  /** Terminal error sidecars intentionally omitted from playback/export audio. */
  skippedCount?: number;
  plannedCount: number;
  /** Segments whose exact word timing landed after their audio completed. */
  alignedCount?: number;
  phase?: 'downloading_model' | 'generating' | 'checking_cache';
  stopReason?: 'usage_limit' | 'provider_retired';
  downloadedBytes?: number;
  totalBytes?: number;
  /** Per-part progress while a multi-file model downloads (local Kokoro). */
  modelComponents?: ModelComponentProgress[];
}

export interface TtsPlaybackExportProgress {
  phase: 'assembling' | 'transcoding' | 'uploading';
  /** Artifact sources processed so far, including silence replacements. */
  completedSegments: number;
  plannedSegments: number;
  /** Total terminal-error segments represented by silence in this artifact. */
  skippedSegments?: number;
}

export interface DocumentConversionProgress {
  phase: 'fetching' | 'converting' | 'uploading';
}

export interface AccountExportProgress {
  phase: 'assembling' | 'uploading';
  completedFiles: number;
  plannedFiles: number;
}

export type WorkerOperationProgress =
  | PdfLayoutProgress
  | TtsPlaybackProgress
  | TtsPlaybackExportProgress
  | DocumentConversionProgress
  | AccountExportProgress
  | ModelDownloadProgress
  | MaintenanceProgress;

export type WorkerOperationKind =
  | 'pdf_layout'
  | 'tts_playback'
  | 'tts_playback_plan'
  | 'tts_playback_export'
  | 'document_preview'
  | 'document_conversion'
  | 'account_export'
  | 'email_delivery'
  | 'model_download'
  | 'maintenance';

/**
 * Kinds outside compute limits: email is queued by the app itself, and model
 * downloads are started by an admin.
 */
type UnlimitedOperationKind = 'email_delivery' | 'model_download' | 'maintenance';

/**
 * The two exhaustive sides keep worker operation kinds and the shared compute
 * policy vocabulary in lockstep. Adding either one fails type checking until
 * its counterpart and mapping are declared.
 */
export const WORKER_OPERATION_COMPUTE_ACTION = {
  pdf_layout: 'pdf_layout',
  tts_playback: 'tts_playback',
  // Whole-document runs are tts_playback operations published to their own
  // subject/consumer and scheduled under their own action.
  tts_playback_document: 'tts_playback',
  tts_playback_plan: 'tts_playback_plan',
  tts_playback_export: 'tts_playback_export',
  document_preview: 'document_preview',
  document_conversion: 'document_conversion',
  account_export: 'account_export',
} as const satisfies Record<Exclude<WorkerOperationKind, UnlimitedOperationKind>, WorkerOperationAction>
  & Record<WorkerOperationAction, Exclude<WorkerOperationKind, UnlimitedOperationKind>>;

/**
 * Per-kind operation policy. The exhaustive Record forces every new operation
 * kind to declare its policy here instead of growing kind-switches in the
 * state machine or worker loop.
 *
 * `reusesSucceeded`: whether a succeeded operation record satisfies a new
 * request for the same opKey. Kinds marked `false` treat durable artifacts
 * (playback segments, previews, conversions) as the reusable cache and replace
 * terminal operation records so each request re-verifies current artifact or
 * sidecar state. Playback-plan operations are reusable because their result is
 * the stable pointer to the plan artifact; cache clearing invalidates matching
 * operations before deleting that artifact.
 *
 * `enforcesQueueDeadline`: whether time waiting in the queue can expire work
 * or replace a queued operation. Running jobs always require a live heartbeat.
 *
 * `slowJobLogThresholdMs`: compute duration above which the worker loop logs
 * the job as slow.
 */
export const WORKER_OPERATION_KIND_POLICY: Record<WorkerOperationKind, {
  reusesSucceeded: boolean;
  enforcesQueueDeadline: boolean;
  slowJobLogThresholdMs: number;
}> = {
  pdf_layout: { reusesSucceeded: true, enforcesQueueDeadline: true, slowJobLogThresholdMs: 120_000 },
  tts_playback: { reusesSucceeded: false, enforcesQueueDeadline: true, slowJobLogThresholdMs: 30_000 },
  tts_playback_plan: { reusesSucceeded: true, enforcesQueueDeadline: true, slowJobLogThresholdMs: 30_000 },
  tts_playback_export: { reusesSucceeded: false, enforcesQueueDeadline: true, slowJobLogThresholdMs: 120_000 },
  document_preview: { reusesSucceeded: false, enforcesQueueDeadline: true, slowJobLogThresholdMs: 120_000 },
  document_conversion: { reusesSucceeded: false, enforcesQueueDeadline: true, slowJobLogThresholdMs: 120_000 },
  account_export: { reusesSucceeded: true, enforcesQueueDeadline: true, slowJobLogThresholdMs: 120_000 },
  email_delivery: { reusesSucceeded: true, enforcesQueueDeadline: true, slowJobLogThresholdMs: 10_000 },
  // The files on disk are the cache; each request checks them again.
  model_download: { reusesSucceeded: false, enforcesQueueDeadline: true, slowJobLogThresholdMs: 600_000 },
  // Waiting behind a storage sweep does not invalidate durable cleanup intent.
  maintenance: { reusesSucceeded: true, enforcesQueueDeadline: false, slowJobLogThresholdMs: 600_000 },
};

export interface PdfLayoutOperationRequest {
  kind: 'pdf_layout';
  opKey: string;
  payload: PdfLayoutJobRequest;
}

export interface TtsPlaybackOperationRequest {
  kind: 'tts_playback';
  opKey: string;
  payload: TtsPlaybackJobRequest;
}

export interface TtsPlaybackPlanOperationRequest {
  kind: 'tts_playback_plan';
  opKey: string;
  payload: TtsPlaybackPlanJobRequest;
}

export interface TtsPlaybackExportArtifactOperationRequest {
  kind: 'tts_playback_export';
  opKey: string;
  payload: TtsPlaybackExportArtifactRequest;
}

export interface DocumentPreviewOperationRequest {
  kind: 'document_preview';
  opKey: string;
  payload: DocumentPreviewJobRequest;
}

export interface DocumentConversionOperationRequest {
  kind: 'document_conversion';
  opKey: string;
  payload: DocumentConversionJobRequest;
}

export interface AccountExportOperationRequest {
  kind: 'account_export';
  opKey: string;
  payload: AccountExportJobRequest;
}

export interface EmailDeliveryOperationRequest {
  kind: 'email_delivery';
  opKey: string;
  payload: EmailDeliveryJobRequest;
}

export interface ModelDownloadOperationRequest {
  kind: 'model_download';
  opKey: string;
  payload: ModelDownloadJobRequest;
}

export interface MaintenanceOperationRequest {
  kind: 'maintenance';
  opKey: string;
  payload: MaintenanceJobRequest;
}

export type WorkerOperationRequest =
  | PdfLayoutOperationRequest
  | TtsPlaybackOperationRequest
  | TtsPlaybackPlanOperationRequest
  | TtsPlaybackExportArtifactOperationRequest
  | DocumentPreviewOperationRequest
  | DocumentConversionOperationRequest
  | AccountExportOperationRequest
  | EmailDeliveryOperationRequest
  | ModelDownloadOperationRequest
  | MaintenanceOperationRequest;

export interface WorkerOperationState<Result = unknown> {
  opId: string;
  opKey: string;
  kind: WorkerOperationKind;
  jobId: string;
  status: WorkerJobState;
  queuedAt: number;
  updatedAt: number;
  startedAt?: number;
  /** JetStream delivery that most recently claimed execution of this job. */
  deliveryAttempt?: number;
  /** New operations are reconciled from durable publication/delivery evidence. */
  durableDelivery?: true;
  result?: Result;
  error?: WorkerJobErrorShape;
  timing?: WorkerJobTiming;
  progress?: WorkerOperationProgress;
}

export interface WorkerOperationEvent<Result = unknown> {
  eventId: number;
  snapshot: WorkerOperationState<Result>;
}
