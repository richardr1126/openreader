import type { components, paths } from './generated';
import type { TtsStandaloneAudioFormat } from '@openreader/tts/types';

/** Worker storage calls walk a user's stored objects before answering. */
export const WORKER_STORAGE_TIMEOUT_MS = 10 * 60_000;

export type MaintenanceRequest = paths['/v1/maintenance/jobs']['post']['requestBody']['content']['application/json'];
export type MaintenanceResult = { summary: string; completed: number; failed: number };

export type ParsedPdfDocument = components['schemas']['ParsedPdfDocument'];
export type ParsedPdfPage = ParsedPdfDocument['pages'][number];
export type ParsedPdfBlock = ParsedPdfPage['blocks'][number];
export type ParsedPdfBlockKind = ParsedPdfBlock['kind'];
export type ParsedPdfBlockFragment = ParsedPdfBlock['fragments'][number];

export type TTSSentenceAlignment = components['schemas']['TTSSentenceAlignment'];
export type TTSSentenceWord = TTSSentenceAlignment['words'][number];

export type PdfLayoutProgress = NonNullable<components['schemas']['ComputeOperation']['progress']>;
export type ComputeOperationSubject = components['schemas']['ComputeOperation']['subject'];

export type ComputeOperation<Result = unknown> =
  Omit<components['schemas']['ComputeOperation'], 'result'>
  & { result?: Result };

export type ComputeOperationEvent<Result = unknown> = {
  eventId: number;
  snapshot: ComputeOperation<Result>;
};

export type PdfLayoutRequest =
  paths['/v1/pdf-layout/jobs']['post']['requestBody']['content']['application/json'];
export type TtsPlaybackRequest =
  paths['/v1/tts-playback/sessions/jobs']['post']['requestBody']['content']['application/json']
  & { generationExtent?: 'window' | 'document' };
export type TtsVoicePreviewRequest =
  paths['/v1/tts-playback/voice-previews']['post']['requestBody']['content']['application/json'];
export type TtsSpeechRequest =
  paths['/v1/tts/speech']['post']['requestBody']['content']['application/json'];
export type TtsPlaybackSessionPrepareRequest =
  paths['/v1/tts-playback/sessions/prepare']['post']['requestBody']['content']['application/json'];
export type TtsPlaybackSessionPrepareResponse =
  paths['/v1/tts-playback/sessions/prepare']['post']['responses'][200]['content']['application/json'];
export type TtsPlaybackCursorResponse =
  paths['/v1/tts-playback/sessions/{sessionId}/cursor']['put']['responses'][200]['content']['application/json'];
export type TtsPlaybackCursorUpdateRequest =
  paths['/v1/tts-playback/sessions/{sessionId}/cursor']['put']['requestBody']['content']['application/json'];
export type TtsPlaybackPlanRequest =
  Omit<TtsPlaybackRequest, 'sessionId' | 'planObjectKey' | 'generationRunId' | 'expiresAt' | 'aheadWindow' | 'backgroundExtent' | 'generationExtent' | 'retryErroredSegments'>;
export type TtsPlaybackPlanResolveRequest =
  paths['/v1/tts-playback/plans/resolve']['post']['requestBody']['content']['application/json'];
export type TtsPlaybackSessionResolveRequest =
  paths['/v1/tts-playback/sessions/resolve']['post']['requestBody']['content']['application/json'];
export type TtsPlaybackSessionResolution =
  paths['/v1/tts-playback/sessions/resolve']['post']['responses'][200]['content']['application/json'];
export type TtsPlaybackExportArtifactRequest =
  paths['/v1/tts-playback/exports/jobs']['post']['requestBody']['content']['application/json'];
export type TtsPlaybackExportArtifactResolution =
  paths['/v1/tts-playback/exports/resolve']['post']['responses'][200]['content']['application/json'];
export type TtsPlaybackExportArtifactMetadata =
  NonNullable<TtsPlaybackExportArtifactResolution['artifact']>;
export type TtsPlaybackSessionCancelResponse =
  paths['/v1/tts-playback/sessions/{sessionId}/cancel']['post']['responses'][200]['content']['application/json'];
export type TtsPlaybackExportProgressRequest =
  paths['/v1/tts-playback/exports/progress']['post']['requestBody']['content']['application/json'];
export type TtsPlaybackExportProgressSummary =
  paths['/v1/tts-playback/exports/progress']['post']['responses'][200]['content']['application/json'];
export type TtsPlaybackCachedVariants =
  paths['/v1/tts-playback/cached-variants']['post']['responses'][200]['content']['application/json']['variants'];
export type TtsPlaybackCompletedSegments =
  paths['/v1/tts-playback/segments/completed']['post']['responses'][200]['content']['application/json'];
export type DocumentPreviewRequest =
  paths['/v1/document-previews/jobs']['post']['requestBody']['content']['application/json'];
export type DocumentPreviewResolution =
  paths['/v1/document-previews/resolve']['post']['responses'][200]['content']['application/json'];
export type DocumentPreviewArtifactMetadata =
  NonNullable<DocumentPreviewResolution['artifact']>;
export type DocumentConversionRequest =
  paths['/v1/document-conversions/docx/jobs']['post']['requestBody']['content']['application/json'];
export type DocumentConversionResolution =
  paths['/v1/document-conversions/docx/resolve']['post']['responses'][200]['content']['application/json'];
export type DocumentConversionArtifactMetadata =
  NonNullable<DocumentConversionResolution['artifact']>;
export type AccountExportRequest =
  paths['/v1/account-exports/jobs']['post']['requestBody']['content']['application/json'];
export type AccountExportResolveRequest =
  paths['/v1/account-exports/resolve']['post']['requestBody']['content']['application/json'];
export type AccountExportResolution =
  paths['/v1/account-exports/resolve']['post']['responses'][200]['content']['application/json'];
export type AccountExportArtifactMetadata =
  NonNullable<AccountExportResolution['artifact']>;
export type DownloadableModel =
  paths['/v1/models/{model}']['get']['parameters']['path']['model'];
export type ModelStatus =
  paths['/v1/models/{model}']['get']['responses'][200]['content']['application/json'];

export type PdfLayoutResult = {
  parsedObjectKey: string;
  timing?: components['schemas']['ComputeOperation']['timing'];
};

export type TtsPlaybackPlanResult = {
  planObjectKey: string;
  planSignature: string;
  startOrdinal: number;
  plannedCount: number;
  timing?: components['schemas']['ComputeOperation']['timing'];
};

export type TtsPlaybackExportArtifactResult = {
  artifact: TtsPlaybackExportArtifactMetadata;
  timing?: components['schemas']['ComputeOperation']['timing'];
};

export type TtsPlaybackSessionState = {
  schemaVersion: 1;
  sessionId: string;
  sessionInstanceId?: string;
  userId: string;
  storageUserId: string;
  documentId: string;
  documentVersion: number;
  readerType: 'pdf' | 'epub' | 'html';
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';
  workerOpId?: string | null;
  settingsHash: string;
  settingsJson: unknown;
  aheadWindow?: number | null;
  backgroundExtent?: 'section' | 'document' | null;
  generationExtent?: 'window' | 'document' | null;
  playbackActive?: boolean;
  generationRunId?: string | null;
  generationSatisfiedFromOrdinal?: number | null;
  generationSatisfiedThroughOrdinal?: number | null;
  planning?: unknown;
  generationStartOrdinal: number;
  cursorOrdinal: number;
  cursorUpdatedAt: number | null;
  planObjectKey: string | null;
  expiresAt: number;
  lastError: string | null;
  stopReason?: 'usage_limit' | 'provider_retired' | null;
  updatedAt: number;
};

export type TtsPlaybackCompletedSegment = {
  ordinal: number;
  segmentKey: string | null;
  audioKey: string;
  audioFormat?: TtsStandaloneAudioFormat;
  durationMs: number;
  alignmentJson: string | null;
  alignmentSource: 'exact' | null;
  updatedAt: number | null;
};

export type PdfLayoutResolveRequest =
  paths['/v1/pdf-layout/resolve']['post']['requestBody']['content']['application/json'];
export type PdfLayoutResolution = {
  artifact: { objectKey: string; layoutRevision: string | null; parserVersion: string } | null;
  currentParserVersion: string;
  operation: ComputeOperation<PdfLayoutResult> | null;
};

export type TtsPlaybackCacheReclaimRequest =
  paths['/v1/tts-playback/cache/reclaim']['post']['requestBody']['content']['application/json'];
export type TtsPlaybackCacheReclaimResponse =
  paths['/v1/tts-playback/cache/reclaim']['post']['responses'][200]['content']['application/json'];
export type UserStorageUsageRequest =
  paths['/v1/user-storage/usage']['post']['requestBody']['content']['application/json'];
export type UserStorageUsageReport =
  paths['/v1/user-storage/usage']['post']['responses'][200]['content']['application/json'];

export type ReaderAnswer =
  paths['/v1/reader-presence/{userKey}/answers/{queryId}']['put']['requestBody']['content']['application/json'];
export type ReaderOutcomeReport =
  paths['/v1/reader-presence/{userKey}/outcomes/{commandId}']['put']['requestBody']['content']['application/json'];
export type ReaderPresence =
  paths['/v1/reader-presence/{userKey}']['get']['responses'][200]['content']['application/json'];
export type ReaderCommand =
  paths['/v1/reader-presence/{userKey}/readers/{readerId}/commands']['post']['requestBody']['content']['application/json'];
export type ReaderCommandResult =
  paths['/v1/reader-presence/{userKey}/readers/{readerId}/commands']['post']['responses'][200]['content']['application/json'];
export type ReaderApprovalRequest =
  paths['/v1/reader-presence/{userKey}/approval']['post']['requestBody']['content']['application/json'];
export type ReaderApprovalResult =
  paths['/v1/reader-presence/{userKey}/approval']['post']['responses'][200]['content']['application/json'];
