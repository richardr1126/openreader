import type {
  PdfLayoutRequest,
  PdfLayoutResolution,
  PdfLayoutResolveRequest,
  PdfLayoutResult,
  DocumentPreviewRequest,
  DocumentPreviewResolution,
  DocumentConversionRequest,
  DocumentConversionResolution,
  AccountExportRequest,
  AccountExportResolveRequest,
  AccountExportResolution,
  DownloadableModel,
  ModelStatus,
  TtsPlaybackRequest,
  TtsPlaybackSessionPrepareRequest,
  TtsPlaybackSessionPrepareResponse,
  TtsPlaybackCursorResponse,
  TtsPlaybackCursorUpdateRequest,
  TtsPlaybackExportArtifactRequest,
  TtsPlaybackExportArtifactResolution,
  TtsPlaybackCompletedSegments,
  TtsPlaybackExportProgressRequest,
  TtsPlaybackExportProgressSummary,
  TtsPlaybackPlanRequest,
  TtsPlaybackPlanResolveRequest,
  TtsPlaybackSessionCancelResponse,
  TtsPlaybackSessionState,
  TtsPlaybackCompletedSegment,
  TtsPlaybackSessionResolution,
  TtsPlaybackSessionResolveRequest,
  TtsPlaybackCacheReclaimRequest,
  TtsPlaybackCacheReclaimResponse,
  UserStorageUsageReport,
  UserStorageUsageRequest,
  TtsSpeechRequest,
  TtsVoicePreviewRequest,
  ComputeOperation,
  TtsPlaybackCachedVariants,
  ReaderApprovalRequest,
  ReaderApprovalResult,
  ReaderCommand,
  ReaderCommandResult,
  ReaderPresence,
  ReaderAnswer,
  ReaderOutcomeReport,
} from './protocol';
import { WORKER_STORAGE_TIMEOUT_MS } from './protocol';

export type TtsVoicePreviewResult =
  | { ok: true; audio: ArrayBuffer }
  | { ok: false; status: number; code: string | null; retryAfterMs: number | null };

class WorkerHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs: number | null = null,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'WorkerHttpError';
  }
}

/** The worker's status and error code for a request it refused, else null. */
export function computeWorkerRefusal(error: unknown): { status: number; code: string | null } | null {
  return error instanceof WorkerHttpError ? { status: error.status, code: error.code } : null;
}

// A hung worker must not hold callers forever, including those holding a lock.
const WORKER_REQUEST_TIMEOUT_MS = 60_000;

/**
 * The worker could not serve the request at all: unreachable (for example
 * while it redeploys) or failing server-side, as opposed to rejecting it.
 */
export function isComputeWorkerUnavailableError(error: unknown): boolean {
  if (error instanceof WorkerHttpError) return error.status >= 500;
  if (error instanceof DOMException && error.name === 'TimeoutError') return true;
  // `fetch` rejects with a TypeError when the connection itself fails.
  return error instanceof TypeError && error.message === 'fetch failed';
}

export function isComputeWorkerEndpointMissingError(error: unknown): boolean {
  return error instanceof WorkerHttpError && error.status === 404;
}

/** The worker's schema rejected the request body or parameters. */
export function isComputeWorkerInvalidRequestError(error: unknown): boolean {
  return error instanceof WorkerHttpError && error.status === 400;
}

/** The worker refused because the request conflicts with work in progress. */
export function isComputeWorkerConflictError(error: unknown): boolean {
  return error instanceof WorkerHttpError && error.status === 409;
}

function readRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for compute worker client`);
  return value;
}

function normalizeWorkerBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('COMPUTE_WORKER_URL is empty');
  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : (/^(localhost|127(?:\.\d{1,3}){3})(:\d+)?(\/|$)/.test(trimmed)
      ? `http://${trimmed}`
      : `https://${trimmed}`);
  const parsed = new URL(withScheme);
  parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  return parsed.toString().replace(/\/+$/, '');
}

export function getComputeWorkerConfigFromEnv(): { baseUrl: string; token: string } {
  return {
    baseUrl: normalizeWorkerBaseUrl(readRequiredEnv('COMPUTE_WORKER_URL')),
    token: readRequiredEnv('COMPUTE_WORKER_TOKEN'),
  };
}

export function getComputeWorkerPublicBaseUrl(): string {
  const publicUrl = process.env.COMPUTE_WORKER_PUBLIC_URL?.trim();
  return normalizeWorkerBaseUrl(publicUrl || readRequiredEnv('COMPUTE_WORKER_URL'));
}

export function isComputeWorkerAvailable(): boolean {
  try {
    getComputeWorkerConfigFromEnv();
    return true;
  } catch {
    return false;
  }
}

function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.floor(seconds * 1000));
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

export class ComputeWorkerClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(config = getComputeWorkerConfigFromEnv()) {
    this.baseUrl = config.baseUrl;
    this.token = config.token;
  }

  createPdfLayoutOperation(input: PdfLayoutRequest): Promise<ComputeOperation<PdfLayoutResult>> {
    return this.requestJson('POST', '/v1/pdf-layout/jobs', input);
  }

  createDocumentPreviewOperation(input: DocumentPreviewRequest): Promise<ComputeOperation> {
    return this.requestJson('POST', '/v1/document-previews/jobs', input);
  }

  createDocumentConversionOperation(input: DocumentConversionRequest): Promise<ComputeOperation> {
    return this.requestJson('POST', '/v1/document-conversions/docx/jobs', input);
  }

  createAccountExportOperation(input: AccountExportRequest): Promise<ComputeOperation> {
    return this.requestJson('POST', '/v1/account-exports/jobs', input);
  }

  createMaintenanceOperation(input: import('./protocol').MaintenanceRequest): Promise<ComputeOperation<import('./protocol').MaintenanceResult>> {
    return this.requestJson('POST', '/v1/maintenance/jobs', input, { signal: AbortSignal.timeout(10_000) });
  }

  createEmailDeliveryOperation(input: {
    deliveryId: string;
    purpose: 'email_verification' | 'password_reset' | 'admin_test';
    envelopeCiphertext: string;
    envelopeIv: string;
    expiresAt: number;
  }): Promise<ComputeOperation> {
    return this.requestJson('POST', '/v1/email-deliveries/jobs', input);
  }

  getModelStatus(model: DownloadableModel): Promise<ModelStatus> {
    return this.requestJson('GET', `/v1/models/${model}`);
  }

  createModelDownloadOperation(model: DownloadableModel): Promise<ComputeOperation> {
    return this.requestJson('POST', `/v1/models/${model}/download`);
  }

  cancelModelDownload(model: DownloadableModel): Promise<{ cancelled: boolean }> {
    return this.requestJson('POST', `/v1/models/${model}/cancel`);
  }

  async removeModel(model: DownloadableModel): Promise<void> {
    await this.requestJson('DELETE', `/v1/models/${model}`);
  }

  resolvePdfLayout(input: PdfLayoutResolveRequest): Promise<PdfLayoutResolution> {
    return this.requestJson('POST', '/v1/pdf-layout/resolve', {
      documentId: input.documentId,
      namespace: input.namespace,
      documentObjectKey: input.documentObjectKey,
      ...(input.parserVersion ? { parserVersion: input.parserVersion } : {}),
    });
  }

  resolveDocumentPreview(input: Omit<DocumentPreviewRequest, 'targetWidth'>): Promise<DocumentPreviewResolution> {
    return this.requestJson('POST', '/v1/document-previews/resolve', input);
  }

  resolveDocumentConversion(input: DocumentConversionRequest): Promise<DocumentConversionResolution> {
    return this.requestJson('POST', '/v1/document-conversions/docx/resolve', input);
  }

  resolveAccountExport(input: AccountExportResolveRequest): Promise<AccountExportResolution> {
    return this.requestJson('POST', '/v1/account-exports/resolve', input);
  }

  createTtsPlaybackOperation(
    input: TtsPlaybackRequest,
    init?: { signal?: AbortSignal },
  ): Promise<ComputeOperation> {
    return this.requestJson('POST', '/v1/tts-playback/sessions/jobs', input, init);
  }

  createTtsPlaybackPlanOperation(input: TtsPlaybackPlanRequest): Promise<ComputeOperation> {
    return this.requestJson('POST', '/v1/tts-playback/plans/jobs', input);
  }

  /** Refuses (409 PLAN_LAYOUT_CHANGED) a held `planObjectKey` from another layout. */
  resolveTtsPlaybackPlanOperation(input: TtsPlaybackPlanResolveRequest): Promise<ComputeOperation | null> {
    return this.requestJson('POST', '/v1/tts-playback/plans/resolve', input);
  }

  prepareTtsPlaybackSession(
    input: TtsPlaybackSessionPrepareRequest,
    init?: { signal?: AbortSignal },
  ): Promise<TtsPlaybackSessionPrepareResponse> {
    return this.requestJson('POST', '/v1/tts-playback/sessions/prepare', input, init);
  }

  createTtsPlaybackExportArtifactOperation(input: TtsPlaybackExportArtifactRequest): Promise<ComputeOperation> {
    return this.requestJson('POST', '/v1/tts-playback/exports/jobs', input);
  }

  /** Every speech setting this document version has segment audio for, newest first. */
  async listTtsPlaybackCachedVariants(input: {
    storageUserId: string;
    documentId: string;
    documentVersion: number;
  }): Promise<TtsPlaybackCachedVariants> {
    const { variants } = await this.requestJson<{ variants: TtsPlaybackCachedVariants }>(
      'POST', '/v1/tts-playback/cached-variants', input, { signal: AbortSignal.timeout(WORKER_STORAGE_TIMEOUT_MS) });
    return variants;
  }

  resolveTtsPlaybackSession(input: TtsPlaybackSessionResolveRequest): Promise<TtsPlaybackSessionResolution> {
    return this.requestJson('POST', '/v1/tts-playback/sessions/resolve', input);
  }

  resolveTtsPlaybackExportArtifact(input: {
    artifactId: string;
    storageUserId: string;
    documentId: string;
    documentVersion: number;
    settingsHash: string;
    format: 'mp3' | 'm4b';
    speed: number;
  }): Promise<TtsPlaybackExportArtifactResolution> {
    return this.requestJson('POST', '/v1/tts-playback/exports/resolve', input);
  }

  async getTtsPlaybackExportArtifact(input: {
    artifactId: string;
    storageUserId: string;
    documentId: string;
  }): Promise<NonNullable<TtsPlaybackExportArtifactResolution['artifact']> | null> {
    try {
      const query = new URLSearchParams({
        storageUserId: input.storageUserId,
        documentId: input.documentId,
      });
      return await this.requestJson('GET', `/v1/tts-playback/exports/${encodeURIComponent(input.artifactId)}?${query.toString()}`);
    } catch (error) {
      if (error instanceof WorkerHttpError && error.status === 404) return null;
      throw error;
    }
  }

  /** Deletes one built audiobook file; its segment audio stays cached. */
  async deleteTtsPlaybackExportArtifact(input: {
    artifactId: string;
    storageUserId: string;
    documentId: string;
  }): Promise<void> {
    const query = new URLSearchParams({ storageUserId: input.storageUserId, documentId: input.documentId });
    await this.requestJson('DELETE', `/v1/tts-playback/exports/${encodeURIComponent(input.artifactId)}?${query.toString()}`);
  }

  async getTtsPlaybackExportProgress(
    input: TtsPlaybackExportProgressRequest,
  ): Promise<TtsPlaybackExportProgressSummary | null> {
    try {
      return await this.requestJson('POST', '/v1/tts-playback/exports/progress', input);
    } catch (error) {
      if (error instanceof WorkerHttpError && error.status === 404) return null;
      throw error;
    }
  }

  listTtsPlaybackScopeCompletedSegments(
    input: TtsPlaybackExportProgressRequest,
  ): Promise<TtsPlaybackCompletedSegments> {
    return this.requestJson('POST', '/v1/tts-playback/segments/completed', input);
  }

  cancelTtsPlaybackSession(
    sessionId: string,
    observedGenerationRunId: string | null,
  ): Promise<TtsPlaybackSessionCancelResponse> {
    return this.requestJson(
      'POST',
      `/v1/tts-playback/sessions/${encodeURIComponent(sessionId)}/cancel`,
      { generationRunId: observedGenerationRunId },
    );
  }

  async getTtsPlaybackSession(sessionId: string): Promise<TtsPlaybackSessionState | null> {
    try {
      return await this.requestJson('GET', `/v1/tts-playback/sessions/${encodeURIComponent(sessionId)}`);
    } catch (error) {
      if (error instanceof WorkerHttpError && error.status === 404) return null;
      throw error;
    }
  }

  listTtsPlaybackSegments(input: {
    sessionId: string;
    minOrdinal?: number;
    limit?: number;
  }): Promise<{ sessionId: string; segments: TtsPlaybackCompletedSegment[]; erroredOrdinals?: number[] }> {
    const search = new URLSearchParams();
    if (input.minOrdinal !== undefined) search.set('minOrdinal', String(input.minOrdinal));
    if (input.limit !== undefined) search.set('limit', String(input.limit));
    const suffix = search.size > 0 ? `?${search.toString()}` : '';
    return this.requestJson('GET', `/v1/tts-playback/sessions/${encodeURIComponent(input.sessionId)}/segments${suffix}`);
  }

  updateTtsPlaybackCursor(
    input: TtsPlaybackCursorUpdateRequest & { sessionId: string },
  ): Promise<TtsPlaybackCursorResponse> {
    const { sessionId, ...body } = input;
    return this.requestJson(
      'PUT',
      `/v1/tts-playback/sessions/${encodeURIComponent(sessionId)}/cursor`,
      body,
    );
  }

  clearTtsPlaybackScope(input: {
    storageUserId: string;
    documentId: string;
    documentVersion?: number;
    readerType?: 'pdf' | 'epub' | 'html';
    namespace: string | null;
  }, init?: { signal?: AbortSignal }): Promise<{
    deletedAudioObjects: number;
    deletedSidecarObjects: number;
    deletedPlanObjects: number;
    deletedExportObjects: number;
    invalidatedPlaybackSessions: number;
    invalidatedJobOperations: number;
  }> {
    return this.requestJson('POST', '/v1/tts-playback/cache/clear', input, init ?? { signal: AbortSignal.timeout(WORKER_STORAGE_TIMEOUT_MS) });
  }

  reclaimTtsPlaybackCache(
    input: TtsPlaybackCacheReclaimRequest,
    init?: { signal?: AbortSignal },
  ): Promise<TtsPlaybackCacheReclaimResponse> {
    return this.requestJson('POST', '/v1/tts-playback/cache/reclaim', input, init ?? { signal: AbortSignal.timeout(WORKER_STORAGE_TIMEOUT_MS) });
  }

  getUserStorageUsage(
    input: UserStorageUsageRequest,
    init?: { signal?: AbortSignal },
  ): Promise<UserStorageUsageReport> {
    return this.requestJson('POST', '/v1/user-storage/usage', input, init ?? { signal: AbortSignal.timeout(WORKER_STORAGE_TIMEOUT_MS) });
  }

  cleanupUserStorage(input: {
    storageUserId: string;
    namespace: string | null;
    documentIds: string[];
  }): Promise<{ deletedObjects: number; deletedDocumentArtifacts: number }> {
    return this.requestJson('POST', '/v1/user-storage/cleanup', input, { signal: AbortSignal.timeout(WORKER_STORAGE_TIMEOUT_MS) });
  }

  /**
   * Synthesizes a short in-memory voice sample. Nothing is persisted, so the
   * result never touches the canonical timeline or segment cache. A worker
   * rejection is returned with its stable code instead of thrown, because the
   * caller relays it to the browser.
   */
  async synthesizeTtsVoicePreview(
    input: TtsVoicePreviewRequest,
    init?: { signal?: AbortSignal },
  ): Promise<TtsVoicePreviewResult> {
    return this.synthesizeClip('/v1/tts-playback/voice-previews', input, init);
  }

  /** Speaks a paragraph or two for an API caller, in memory like a preview. */
  async synthesizeTtsSpeech(
    input: TtsSpeechRequest,
    init?: { signal?: AbortSignal },
  ): Promise<TtsVoicePreviewResult> {
    return this.synthesizeClip('/v1/tts/speech', input, init);
  }

  private async synthesizeClip(
    path: string,
    input: TtsVoicePreviewRequest | TtsSpeechRequest,
    init?: { signal?: AbortSignal },
  ): Promise<TtsVoicePreviewResult> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'audio/mpeg, application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
      ...(init?.signal ? { signal: init.signal } : {}),
      cache: 'no-store',
    });
    if (response.ok) return { ok: true, audio: await response.arrayBuffer() };
    const body = await response.json().catch(() => null) as { code?: unknown } | null;
    return {
      ok: false,
      status: response.status,
      code: typeof body?.code === 'string' ? body.code : null,
      retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')),
    };
  }

  async getOperation<Result>(opId: string, init?: { signal?: AbortSignal }): Promise<ComputeOperation<Result> | null> {
    try {
      return await this.requestJson('GET', `/v1/operations/${encodeURIComponent(opId)}`, undefined, init);
    } catch (error) {
      if (error instanceof WorkerHttpError && error.status === 404) return null;
      throw error;
    }
  }

  async openOperationEvents(opId: string, input?: {
    sinceEventId?: string | null;
    lastEventId?: string | null;
    signal?: AbortSignal;
  }): Promise<Response> {
    const url = new URL(`${this.baseUrl}/v1/operations/${encodeURIComponent(opId)}/events`);
    if (input?.sinceEventId) url.searchParams.set('sinceEventId', input.sinceEventId);
    return fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'text/event-stream',
        ...(input?.lastEventId ? { 'Last-Event-ID': input.lastEventId } : {}),
      },
      cache: 'no-store',
      signal: input?.signal,
    });
  }

  /** One open tab's answer to the question it was asked. */
  async answerReaderQuery(userKey: string, queryId: string, answer: ReaderAnswer): Promise<void> {
    await this.requestJson('PUT', `/v1/reader-presence/${userKey}/answers/${encodeURIComponent(queryId)}`, answer);
  }

  async reportReaderOutcome(userKey: string, commandId: string, report: ReaderOutcomeReport): Promise<void> {
    await this.requestJson('PUT', `/v1/reader-presence/${userKey}/outcomes/${encodeURIComponent(commandId)}`, report);
  }

  /** Asks the user's open tabs; null when none is open and sharing. */
  async getReaderPresence(userKey: string): Promise<ReaderPresence | null> {
    try {
      return await this.requestJson('GET', `/v1/reader-presence/${userKey}`, undefined, { signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      if (error instanceof WorkerHttpError && error.status === 404) return null;
      throw error;
    }
  }

  /** Null when that reader view is no longer open. */
  async sendReaderCommand(userKey: string, readerId: string, command: ReaderCommand): Promise<ReaderCommandResult | null> {
    try {
      return await this.requestJson('POST', `/v1/reader-presence/${userKey}/readers/${encodeURIComponent(readerId)}/commands`, command, { signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      if (error instanceof WorkerHttpError && error.status === 404) return null;
      throw error;
    }
  }

  /** Asks the user's open pages whether to share their reader, waiting up to a minute for an answer. */
  async askReaderApproval(userKey: string, request: ReaderApprovalRequest): Promise<ReaderApprovalResult> {
    return this.requestJson('POST', `/v1/reader-presence/${userKey}/approval`, request, { signal: AbortSignal.timeout(75_000) });
  }

  /** The user answered: waiting calls go on, and the question closes on every page. */
  async readerSharingAnswered(userKey: string): Promise<void> {
    await this.requestJson('POST', `/v1/reader-presence/${userKey}/answered`);
  }

  openReaderCommands(userKey: string, readerId: string, signal?: AbortSignal): Promise<Response> {
    return fetch(`${this.baseUrl}/v1/reader-presence/${userKey}/readers/${encodeURIComponent(readerId)}/commands`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'text/event-stream' },
      cache: 'no-store',
      signal,
    });
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    init?: { signal?: AbortSignal },
  ): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/json',
        ...(method === 'POST' || method === 'PUT' ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(method === 'POST' || method === 'PUT' ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: init?.signal ?? AbortSignal.timeout(WORKER_REQUEST_TIMEOUT_MS),
      cache: 'no-store',
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new WorkerHttpError(
        `Worker request failed (${method} ${path}): ${response.status}${detail ? ` ${detail}` : ''}`,
        response.status,
        parseRetryAfterMs(response.headers.get('retry-after')),
        parseErrorCode(detail),
      );
    }
    if (response.status === 204) return undefined as T;
    const parsed = await response.json() as T;
    return parsed;
  }
}

function parseErrorCode(detail: string): string | null {
  try {
    const code = (JSON.parse(detail) as { code?: unknown } | null)?.code;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

let client: ComputeWorkerClient | null = null;

export function getComputeWorkerClient(): ComputeWorkerClient {
  client ??= new ComputeWorkerClient();
  return client;
}
