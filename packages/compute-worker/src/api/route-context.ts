import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {
  MaintenanceJobResult,
  AccountExportJobResult,
  EmailDeliveryJobResult,
  ModelDownloadJobResult,
  DocumentConversionJobResult,
  DocumentPreviewJobResult,
  PdfLayoutJobResult,
  TtsPlaybackExportArtifactResult,
  TtsPlaybackJobResult,
  TtsPlaybackPlanJobResult,
  WorkerJobTiming,
  WorkerOperationEvent,
  WorkerOperationRequest,
  WorkerOperationState,
} from '../operations/contracts';
import type { StreamedOperationState } from '../operations/recovery';
import type { ReconciliationStateStore } from '../operations/reconciliation';
import type { ArtifactStorage } from '../infrastructure/storage';
import { toErrorMessage } from '../infrastructure/errors';
import type { TtsPlaybackStorage } from '../playback/storage';
import type { TtsVoicePreviewDeps } from '../jobs/playback/voice-preview';
import type { ReaderPresenceStore } from '../reader/presence';

export { toErrorMessage } from '../infrastructure/errors';

export type WorkerRouteResult =
  | PdfLayoutJobResult
  | TtsPlaybackJobResult
  | TtsPlaybackPlanJobResult
  | TtsPlaybackExportArtifactResult
  | DocumentPreviewJobResult
  | DocumentConversionJobResult
  | AccountExportJobResult
  | EmailDeliveryJobResult
  | ModelDownloadJobResult
  | MaintenanceJobResult;

export interface OperationEventStreamLike {
  subscribe(input: {
    opId: string;
    sinceEventId?: number;
    onEvent: (event: WorkerOperationEvent<WorkerRouteResult>) => void | Promise<void>;
    onError?: (error: unknown) => void;
  }): Promise<() => void>;
}

export interface OperationStateStoreLike extends ReconciliationStateStore {}

export interface OrchestratorLike {
  enqueueOrReuse(request: WorkerOperationRequest, options?: { replaceOpId?: string }): Promise<WorkerOperationState>;
  markFailedIfUnchanged?(input: {
    current: StreamedOperationState;
    expectedRevision: number;
    error: { message: string; code?: string } | string;
    updatedAt?: number;
    timing?: WorkerJobTiming;
  }): Promise<unknown>;
}

export interface ComputeWorkerRouteDeps {
  orchestrator: OrchestratorLike;
  operationStateStore: OperationStateStoreLike;
  operationEventStream: OperationEventStreamLike;
  artifactExists?: (key: string) => Promise<boolean>;
}

export interface ComputeWorkerRouteContext {
  app: FastifyInstance;
  deps: ComputeWorkerRouteDeps;
  storage: ArtifactStorage;
  playbackStorage?: TtsPlaybackStorage;
  s3Prefix: string;
  ensureOrphanedOpRecovery: () => Promise<void>;
  opStaleMs: number;
  getOpState: (opId: string) => Promise<StreamedOperationState | null>;
  getNatsConnected: () => boolean;
  getWorkerSettings: () => import('@openreader/runtime-config/compute-limit-broker').WorkerSettingsSnapshot;
  releaseHttp: (request: FastifyRequest) => void;
  hasWorkerBearer: (request: FastifyRequest) => boolean;
  markActivity: (reason: string) => void;
  onActiveSseChanged: (delta: number) => void;
  /** Credential broker, provider limiter, and synthesis bound for in-request voice previews. */
  ttsVoicePreview: TtsVoicePreviewDeps;
  /** Live reader presence and commands; absent in route tests that do not use NATS. */
  readerPresence?: ReaderPresenceStore;
}

export function errorCode(error: unknown): string | null {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : null;
}

export function isMissingObjectError(error: unknown): boolean {
  const maybe = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  const message = toErrorMessage(error).toLowerCase();
  return maybe.$metadata?.httpStatusCode === 404
    || maybe.name === 'NotFound'
    || maybe.name === 'NoSuchKey'
    || maybe.Code === 'NotFound'
    || maybe.Code === 'NoSuchKey'
    || message.includes('specified key does not exist')
    || message.includes('no such key');
}

export function isTerminalStatus(status: import('../operations/contracts').WorkerJobState): boolean {
  return status === 'succeeded' || status === 'failed';
}
