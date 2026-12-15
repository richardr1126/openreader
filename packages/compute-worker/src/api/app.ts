import type { WorkerGenerationSettings, WorkerJobSettings } from '@openreader/runtime-config/compute-limit-broker';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import {
  credsAuthenticator,
  type ConnectionOptions,
} from '@nats-io/transport-node';
import {
  ensureComputeModels,
} from '../inference/runtime';
import {
  getComputeTimeoutConfig,
  getComputeOpStaleMs,
  livePlaybackSynthesisFallbackMs,
  getAvailableCpuCores,
  getOnnxThreadsPerJob,
  configureComputeJobConcurrency,
  buildLoggerConfig,
  normalizeNatsReplicas,
  parseNatsServers,
  readBoolEnv,
  readPositiveIntEnv,
  requireEnv,
} from '../infrastructure/config';
import { getTtsCredentialBrokerConfig } from '../infrastructure/credential-broker-config';
import { OperationOrchestrator } from '../operations/service';
import type {
  MaintenanceJobRequest,
  MaintenanceJobResult,
  AccountExportJobRequest,
  AccountExportJobResult,
  EmailDeliveryJobRequest,
  EmailDeliveryJobResult,
  ModelDownloadJobRequest,
  ModelDownloadJobResult,
  DocumentPreviewJobRequest,
  DocumentPreviewJobResult,
  DocumentConversionJobRequest,
  DocumentConversionJobResult,
  PdfLayoutJobRequest,
  PdfLayoutJobResult,
  TtsPlaybackPlanJobRequest,
  TtsPlaybackPlanJobResult,
  TtsPlaybackExportArtifactRequest,
  TtsPlaybackExportArtifactResult,
  TtsPlaybackJobRequest,
  TtsPlaybackJobResult,
} from '../operations/contracts';
import {
  JetStreamOperationEventStream,
  JetStreamOperationQueue,
  JetStreamOperationStateStore,
} from '../infrastructure/nats-adapters';
import { createJsonCodec } from '../infrastructure/json-codec';
import { createOperationReconciler } from '../operations/reconciliation';
import { createTerminalSettlement } from '../operations/terminal-settlement';
import { createOperationPublication } from '../operations/publication';
import {
  createArtifactStorage,
  createS3ClientFromEnv,
  normalizeS3Prefix,
} from '../infrastructure/storage';
import { createTtsPlaybackStorage } from '../playback/storage';
import { createReaderPresenceStore } from '../reader/presence';
import { buildTtsPlaybackOperationKey, ttsPlaybackSubjectFromOperationKey } from '../operations/keys';
import { createJobHandlers } from '../jobs/handlers';
import { createWorkerLoopController, type QueuedJob } from '../jobs/worker-loop';
import { fetchComputeLimitPolicy } from '../jobs/compute-limit-policy-broker';
import { notifyComputeAdmissionTerminal } from '../jobs/compute-limit-broker';
import { cloneComputeLimitPolicyDocument } from '@openreader/runtime-config/compute-limits';
import { ProviderCapacityCoordinator } from '../jobs/provider-capacity';
import { resolveTtsCredentialsFromBroker } from '../jobs/tts-credential-broker';
import { generateTTSBuffer, registerLocalTtsSynthesizer, resolveTtsUpstreamSettings } from '@openreader/tts/generate';
import { synthesizeKokoro } from '../inference/kokoro/engine';
import { createNatsSessionManager } from '../infrastructure/nats-session';
import { drainExhaustedJobs } from '../infrastructure/exhausted-jobs';
import { toErrorMessage } from '../infrastructure/errors';
import { listKvKeys } from '../infrastructure/kv-keys';
import { createMaintenanceHandler } from '../jobs/maintenance';
import {
  ACCOUNT_EXPORT_JOBS_SUBJECT,
  EMAIL_DELIVERY_JOBS_SUBJECT,
  MODEL_DOWNLOAD_JOBS_SUBJECT,
  EVENTS_STREAM_NAME,
  DOCUMENT_PREVIEW_JOBS_SUBJECT,
  DOCUMENT_CONVERSION_JOBS_SUBJECT,
  COMPUTE_STATE_TTL_MS,
  JOB_DEDUPE_WINDOW_MS,
  LAYOUT_JOBS_SUBJECT,
  NATS_API_TIMEOUT_MS,
  TTS_PLAYBACK_PLAN_JOBS_SUBJECT,
  TTS_PLAYBACK_EXPORT_JOBS_SUBJECT,
  TTS_PLAYBACK_JOBS_SUBJECT,
  TTS_PLAYBACK_DOCUMENT_JOBS_SUBJECT,
} from '../infrastructure/nats';
import { WORKER_ACK_WAIT_MS } from '../operations/delivery-policy';
import { registerHttpHooks } from './http-hooks';
import {
  registerComputeWorkerRoutes,
  type ComputeWorkerRouteDeps,
} from './routes';
import {
  apiErrorResponseSchema,
  artifactReferenceSchema,
  jsonSchema,
  operationErrorSchema,
  parsedPdfDocumentSchema,
  pdfLayoutProgressSchema,
  pdfLayoutResolutionSchema,
  computeOperationEventSchema,
  computeOperationSchema,
  accountExportArtifactMetadataSchema,
  accountExportProgressSchema,
  accountExportResolutionSchema,
  documentPreviewArtifactMetadataSchema,
  documentConversionArtifactMetadataSchema,
  documentConversionProgressSchema,
  documentConversionResolutionSchema,
  documentPreviewResolutionSchema,
  ttsPlaybackExportArtifactMetadataSchema,
  ttsPlaybackExportProgressSchema,
  ttsPlaybackExportArtifactResolutionSchema,
  ttsSentenceAlignmentSchema,
} from './schemas';
import { resolveStorageTransport } from '@openreader/runtime-config/storage-transport';

const INITIAL_POLICY_RETRY_MS = 5_000;

export type { ComputeWorkerRouteDeps } from './routes';

export interface CreateComputeWorkerAppOptions {
  host?: string;
  port?: number;
  workerToken?: string;
  routeDeps?: ComputeWorkerRouteDeps;
  disableWorkers?: boolean;
}

export interface ComputeWorkerApp {
  app: FastifyInstance;
  host: string;
  port: number;
  start(options?: { registerSignalHandlers?: boolean }): Promise<void>;
  close(): Promise<void>;
}

export async function createComputeWorkerApp(options: CreateComputeWorkerAppOptions = {}): Promise<ComputeWorkerApp> {
  const port = options.port ?? readPositiveIntEnv('PORT', 8081);
  const host = options.host ?? (process.env.COMPUTE_WORKER_HOST?.trim() || '0.0.0.0');
  const workerToken = options.workerToken ?? requireEnv('COMPUTE_WORKER_TOKEN');
  const disableWorkers = options.disableWorkers ?? false;
  // Test/control-plane instances intentionally disable all object access. A
  // real worker validates the shared browser/server storage contract at startup.
  if (!disableWorkers) {
    resolveStorageTransport(process.env);
    getTtsCredentialBrokerConfig();
    requireEnv('TTS_PLAYBACK_TOKEN_SECRET');
  }
  // The model loads on the first local Kokoro request, not here.
  registerLocalTtsSynthesizer(async (request, signal) => (await synthesizeKokoro(request, signal)).wav);
  const natsServers = parseNatsServers(requireEnv('NATS_URL'));
  const timeoutConfig = getComputeTimeoutConfig();

  let computePolicy = cloneComputeLimitPolicyDocument();
  let generation: WorkerGenerationSettings = {};
  let jobSettings: WorkerJobSettings = {};
  let computePolicyLastFetchedAt = 0;
  if (!disableWorkers) {
    try {
      ({ policy: computePolicy, generation, jobs: jobSettings } = await fetchComputeLimitPolicy());
      computePolicyLastFetchedAt = Date.now();
    } catch (error) {
      computePolicy.worker.maxExecutingPerWorker = 1;
      for (const resource of Object.keys(computePolicy.worker.resources)) {
        computePolicy.worker.resources[resource as keyof typeof computePolicy.worker.resources] = 1;
      }
      for (const action of Object.values(computePolicy.actions)) {
        if (action.execution) action.execution.maxConcurrentPerWorker = 1;
      }
      console.error('[compute-worker] Initial compute policy fetch failed; using conservative limits until refresh', error);
    }
  }
  const jobConcurrency = computePolicy.worker.maxExecutingPerWorker;
  configureComputeJobConcurrency(jobConcurrency);
  let computePolicyRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const whisperTimeoutMs = () => jobSettings.computeWhisperTimeoutMs ?? timeoutConfig.whisperTimeoutMs;
  const pdfTimeoutMs = () => jobSettings.computePdfTimeoutMs ?? timeoutConfig.pdfTimeoutMs;
  const pdfHardCapMs = timeoutConfig.pdfHardCapMs;
  const ttsPlaybackSegmentTimeoutMs = timeoutConfig.ttsPlaybackSegmentTimeoutMs;
  const defaultPdfAttempts = readPositiveIntEnv('COMPUTE_PDF_JOB_ATTEMPTS', 3);
  const pdfAttempts = () => jobSettings.computePdfJobAttempts ?? defaultPdfAttempts;
  const prewarmModels = readBoolEnv('COMPUTE_PREWARM_MODELS', false);
  const jobsStreamMaxBytes = readPositiveIntEnv('COMPUTE_JOBS_STREAM_MAX_BYTES', 256 * 1024 * 1024);
  const eventsStreamMaxBytes = readPositiveIntEnv('COMPUTE_EVENTS_STREAM_MAX_BYTES', 128 * 1024 * 1024);
  const jobStatesMaxBytes = readPositiveIntEnv('COMPUTE_JOB_STATES_MAX_BYTES', 64 * 1024 * 1024);
  const natsReplicas = normalizeNatsReplicas(readPositiveIntEnv('COMPUTE_NATS_REPLICAS', 1));
  const opStaleMs = () => jobSettings.computeOpStaleMs ?? getComputeOpStaleMs(whisperTimeoutMs(), pdfTimeoutMs());

  const connectOpts: ConnectionOptions = { servers: natsServers };
  const natsCreds = process.env.NATS_CREDS?.trim();
  const natsCredsFile = process.env.NATS_CREDS_FILE?.trim();

  if (natsCreds) {
    console.log('[compute-worker] Connecting to NATS using credentials string from NATS_CREDS');
    connectOpts.authenticator = credsAuthenticator(new TextEncoder().encode(natsCreds));
  } else if (natsCredsFile) {
    console.log(`[compute-worker] Connecting to NATS using credentials file: ${natsCredsFile}`);
    const { readFileSync } = await import('node:fs');
    const credsData = readFileSync(natsCredsFile);
    connectOpts.authenticator = credsAuthenticator(credsData);
  }

  let stopping = false;
  let inFlightHttp = 0;
  let activeSse = 0;
  let inFlightJobs = 0;
  let lastActivityAt = Date.now();
  let lastActivityReason = "startup";
  const markActivity = (reason: string): void => {
    lastActivityAt = Date.now();
    lastActivityReason = reason;
  };
  let sessionManager!: ReturnType<typeof createNatsSessionManager>;
  const ensureConnected = () => sessionManager.ensureConnected();
  const listKeys = async function* (filter: string) {
    const session = await ensureConnected();
    yield* listKvKeys({ js: session.js, jsm: session.jsm, bucket: 'compute_state', filter });
  };

  const s3Prefix = normalizeS3Prefix(process.env.S3_PREFIX);
  const storageDisabled = async (): Promise<never> => {
    throw new Error('S3 access is disabled for this worker app instance');
  };
  const storage = disableWorkers
    ? {
      readObject: storageDisabled,
      objectExists: storageDisabled,
      deleteObject: storageDisabled,
      listPrefix: storageDisabled,
      listPrefixPages: async function* () {
        yield await storageDisabled();
      },
      listChildPrefixes: storageDisabled,
      putObject: storageDisabled,
      putFile: storageDisabled,
      getParsedPdfRevision: storageDisabled,
      putParsedPdf: storageDisabled,
    }
    : createArtifactStorage({
      bucket: requireEnv('S3_BUCKET'),
      prefix: s3Prefix,
      client: createS3ClientFromEnv(requireEnv),
    });

  if (prewarmModels && !disableWorkers) {
    await ensureComputeModels();
  }

  const app = Fastify({
    logger: buildLoggerConfig(),
    logController: new LogController({ disableRequestLogging: true }),
  });
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'OpenReader Compute Worker API',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
          },
          operationEventTicket: {
            type: 'apiKey',
            in: 'query',
            name: 'token',
            description: 'Short-lived, read-only operation stream ticket signed by the app.',
          },
        },
        schemas: {
          ParsedPdfDocument: jsonSchema(parsedPdfDocumentSchema),
          TTSSentenceAlignment: jsonSchema(ttsSentenceAlignmentSchema),
          ArtifactReference: jsonSchema(artifactReferenceSchema),
          ErrorResponse: jsonSchema(apiErrorResponseSchema),
          OperationError: jsonSchema(operationErrorSchema),
          PdfLayoutProgress: jsonSchema(pdfLayoutProgressSchema),
          TtsPlaybackExportProgress: jsonSchema(ttsPlaybackExportProgressSchema),
          DocumentConversionProgress: jsonSchema(documentConversionProgressSchema),
          AccountExportProgress: jsonSchema(accountExportProgressSchema),
          TtsPlaybackExportArtifact: jsonSchema(ttsPlaybackExportArtifactMetadataSchema),
          AccountExportArtifact: jsonSchema(accountExportArtifactMetadataSchema),
          DocumentPreviewArtifact: jsonSchema(documentPreviewArtifactMetadataSchema),
          DocumentConversionArtifact: jsonSchema(documentConversionArtifactMetadataSchema),
          ComputeOperation: jsonSchema(computeOperationSchema),
          ComputeOperationEvent: jsonSchema(computeOperationEventSchema),
          PdfLayoutResolution: jsonSchema(pdfLayoutResolutionSchema),
          TtsPlaybackExportArtifactResolution: jsonSchema(ttsPlaybackExportArtifactResolutionSchema),
          DocumentPreviewResolution: jsonSchema(documentPreviewResolutionSchema),
          DocumentConversionResolution: jsonSchema(documentConversionResolutionSchema),
          AccountExportResolution: jsonSchema(accountExportResolutionSchema),
        },
      },
      security: [{ bearerAuth: [] }],
    },
  });
  app.log.info({
    jobConcurrency,
    whisperTimeoutMs: whisperTimeoutMs(),
    pdfTimeoutMs: pdfTimeoutMs(),
    pdfAttempts: pdfAttempts(),
    opStaleMs: opStaleMs(),
    availableCpuCores: getAvailableCpuCores(),
    onnxThreadsPerJob: getOnnxThreadsPerJob(),
    natsApiTimeoutMs: NATS_API_TIMEOUT_MS,
    natsReplicas,
    eventsStreamMaxBytes,
    pdfLayoutHardCapMs: pdfHardCapMs,
  }, 'compute runtime config');

  const layoutJobCodec = createJsonCodec<QueuedJob<PdfLayoutJobRequest>>();
  const ttsPlaybackJobCodec = createJsonCodec<QueuedJob<TtsPlaybackJobRequest>>();
  const ttsPlaybackPlanJobCodec = createJsonCodec<QueuedJob<TtsPlaybackPlanJobRequest>>();
  const ttsPlaybackExportJobCodec = createJsonCodec<QueuedJob<TtsPlaybackExportArtifactRequest>>();
  const documentPreviewJobCodec = createJsonCodec<QueuedJob<DocumentPreviewJobRequest>>();
  const documentConversionJobCodec = createJsonCodec<QueuedJob<DocumentConversionJobRequest>>();
  const accountExportJobCodec = createJsonCodec<QueuedJob<AccountExportJobRequest>>();
  const emailDeliveryJobCodec = createJsonCodec<QueuedJob<EmailDeliveryJobRequest>>();
  const modelDownloadJobCodec = createJsonCodec<QueuedJob<ModelDownloadJobRequest>>();
  const maintenanceJobCodec = createJsonCodec<QueuedJob<MaintenanceJobRequest>>();

  const defaultOperationStateStore = new JetStreamOperationStateStore<PdfLayoutJobResult | TtsPlaybackJobResult | TtsPlaybackPlanJobResult | TtsPlaybackExportArtifactResult | DocumentPreviewJobResult | DocumentConversionJobResult | AccountExportJobResult | EmailDeliveryJobResult | ModelDownloadJobResult | MaintenanceJobResult>({
    getKv: async () => (await ensureConnected()).kv,
    listKeys,
  });

  const defaultOperationEventStream = new JetStreamOperationEventStream<PdfLayoutJobResult | TtsPlaybackJobResult | TtsPlaybackPlanJobResult | TtsPlaybackExportArtifactResult | DocumentPreviewJobResult | DocumentConversionJobResult | AccountExportJobResult | EmailDeliveryJobResult | ModelDownloadJobResult | MaintenanceJobResult>({
    getJs: async () => (await ensureConnected()).js,
    getJsm: async () => (await ensureConnected()).jsm,
    eventsStreamName: EVENTS_STREAM_NAME,
  });
  const playbackStorage = createTtsPlaybackStorage({
    getKv: async () => (await ensureConnected()).kv,
    listKeys,
    storage,
    s3Prefix,
  });

  const operationQueue = new JetStreamOperationQueue({
    getJs: async () => (await ensureConnected()).js,
    layoutSubject: LAYOUT_JOBS_SUBJECT,
    ttsPlaybackSubject: TTS_PLAYBACK_JOBS_SUBJECT,
    ttsPlaybackDocumentSubject: TTS_PLAYBACK_DOCUMENT_JOBS_SUBJECT,
    ttsPlaybackPlanSubject: TTS_PLAYBACK_PLAN_JOBS_SUBJECT,
    ttsPlaybackExportSubject: TTS_PLAYBACK_EXPORT_JOBS_SUBJECT,
    documentPreviewSubject: DOCUMENT_PREVIEW_JOBS_SUBJECT,
    documentConversionSubject: DOCUMENT_CONVERSION_JOBS_SUBJECT,
    accountExportSubject: ACCOUNT_EXPORT_JOBS_SUBJECT,
    emailDeliverySubject: EMAIL_DELIVERY_JOBS_SUBJECT,
    modelDownloadSubject: MODEL_DOWNLOAD_JOBS_SUBJECT,
  });
  const linkPlaybackOperation = async (job: { kind: string; opId: string; payload: unknown }) => {
    if (job.kind !== 'tts_playback') return;
    const payload = job.payload as TtsPlaybackJobRequest;
    const session = await playbackStorage.sessions.getSession(payload.sessionId);
    const generationRunId = payload.generationRunId ?? null;
    if (!session || (session.generationRunId ?? null) !== generationRunId
      || (session.status !== 'queued' && session.status !== 'running')
      || session.workerOpId === job.opId) return;
    await playbackStorage.sessions.patchSessionIfGenerationRun(
      session.sessionId, generationRunId, { workerOpId: job.opId }, session.sessionInstanceId,
      { opId: job.opId, link: true },
    );
  };

  const terminalSettlement = createTerminalSettlement({
    store: defaultOperationStateStore,
    publish: async (state) => {
      if (state.status === 'failed' && state.kind === 'tts_playback') {
        const subject = ttsPlaybackSubjectFromOperationKey(state.opKey);
        const session = subject ? await playbackStorage.sessions.getSession(subject.sessionId) : null;
        // Publication expiry can win before the session link is written.
        const unlinkedExpiredRun = session && session.workerOpId == null && session.planObjectKey
          && state.error?.code === 'COMPUTE_WORK_NOT_STARTED'
          && buildTtsPlaybackOperationKey({
            ...session,
            planObjectKey: session.planObjectKey,
            generationRunId: session.generationRunId ?? undefined,
            generationExtent: session.generationExtent ?? undefined,
          }) === state.opKey
          && (await defaultOperationStateStore.getOpIndex(state.opKey))?.opId === state.opId;
        if (session && (session.workerOpId === state.opId || unlinkedExpiredRun)) {
          await playbackStorage.sessions.patchSessionIfGenerationRun(session.sessionId, session.generationRunId ?? null, {
            workerOpId: state.opId, status: 'failed', lastError: state.error?.message ?? 'Playback generation failed',
          }, session.sessionInstanceId, { opId: state.opId, link: Boolean(unlinkedExpiredRun) });
        }
      }
      await defaultOperationEventStream.append(state.opId, state);
    },
    notify: (result, snapshot) => {
      const kind = snapshot.kind;
      const admissionAction = kind === 'tts_playback'
        ? snapshot.opKey.split('|')[7]?.startsWith('document:') ? 'tts_playback_document' : undefined
        : kind === 'email_delivery' || kind === 'maintenance' || kind === 'model_download' ? undefined : kind;
      return notifyComputeAdmissionTerminal(result, admissionAction, snapshot.updatedAt);
    },
    logger: app.log,
  });
  const publication: ReturnType<typeof createOperationPublication> = createOperationPublication({
    store: defaultOperationStateStore,
    queue: operationQueue,
    beforePublish: linkPlaybackOperation,
    logger: app.log,
    // A publish that starts within this age is acknowledged, or times out,
    // before the stream forgets the job ID.
    get maxAgeMs() { return Math.min(opStaleMs(), JOB_DEDUPE_WINDOW_MS - NATS_API_TIMEOUT_MS); },
    expire: (job) => defaultOrchestrator.failUnpublishedJob(job),
  });
  const defaultOrchestrator = new OperationOrchestrator({
    queue: operationQueue,
    stateStore: defaultOperationStateStore,
    eventStream: defaultOperationEventStream,
    terminalSettlement,
    publication,
    config: {
      get opStaleMs() { return opStaleMs(); },
      maxCasRetries: 10,
    },
  });

  const operationStateStore = options.routeDeps?.operationStateStore ?? defaultOperationStateStore;
  const operationEventStream = options.routeDeps?.operationEventStream ?? defaultOperationEventStream;
  const orchestrator = options.routeDeps?.orchestrator ?? defaultOrchestrator;
  const reconciler = createOperationReconciler({
    stateStore: operationStateStore,
    orchestrator,
    get whisperTimeoutMs() { return whisperTimeoutMs(); },
    get pdfTimeoutMs() { return pdfTimeoutMs(); },
    pdfRecoveryMinMs: 2 * WORKER_ACK_WAIT_MS,
    get opStaleMs() { return opStaleMs(); },
    getGeneration: () => options.routeDeps ? 0 : sessionManager.getGeneration(),
    logger: app.log,
    legacySweepUntilMs: options.routeDeps ? undefined : Date.now() + COMPUTE_STATE_TTL_MS,
    ...(options.routeDeps ? {} : { onOperationTerminal: ({ operationId }) => terminalSettlement.flush(operationId) }),
  });
  const ensureOrphanedOpRecovery = () => reconciler.run();
  const getOpState = (opId: string) => reconciler.getOpState(opId);

  const { releaseHttp, hasWorkerBearer } = registerHttpHooks({
    app,
    workerToken,
    markActivity,
    onInFlightHttpChanged: (delta) => {
      inFlightHttp = Math.max(0, inFlightHttp + delta);
    },
  });

  const providerCapacity = new ProviderCapacityCoordinator(
    () => computePolicy,
    async () => (await ensureConnected()).kv,
    app.log,
  );

  const cleanup = registerComputeWorkerRoutes({
    app,
    deps: {
      orchestrator,
      operationStateStore,
      operationEventStream,
      artifactExists: options.routeDeps?.artifactExists ?? storage.objectExists,
    },
    storage,
    playbackStorage: options.routeDeps ? undefined : playbackStorage,
    s3Prefix,
    ensureOrphanedOpRecovery,
    get opStaleMs() { return opStaleMs(); },
    getOpState,
    getNatsConnected: () => sessionManager.isConnected(),
    getWorkerSettings: () => {
      const pdfAttempts = sessionManager.getReconciledPdfAttempts();
      return {
        values: {
          ...resolveTtsUpstreamSettings({
            ...generation,
            ttsUpstreamTimeoutMs: generation.ttsUpstreamTimeoutMs ?? livePlaybackSynthesisFallbackMs(ttsPlaybackSegmentTimeoutMs),
          }),
          computeWhisperTimeoutMs: whisperTimeoutMs(),
          computePdfTimeoutMs: pdfTimeoutMs(),
          computePdfJobAttempts: pdfAttempts?.value,
          computeOpStaleMs: opStaleMs(),
        },
        overrides: { ...generation, ...jobSettings, computePdfJobAttempts: pdfAttempts?.override },
      };
    },
    releaseHttp,
    hasWorkerBearer,
    markActivity,
    onActiveSseChanged: (delta) => {
      activeSse = Math.max(0, activeSse + delta);
    },
    ttsVoicePreview: {
      readObject: async key => new Uint8Array(await storage.readObject(key)),
      s3Prefix,
      resolveCredentials: resolveTtsCredentialsFromBroker,
      synthesize: generateTTSBuffer,
      acquireProviderCapacity: (input) => providerCapacity.acquire(input),
      synthesisTimeoutMs: ttsPlaybackSegmentTimeoutMs,
      getGenerationSettings: () => generation,
    },
    readerPresence: options.routeDeps ? undefined : createReaderPresenceStore({ connection: async () => (await ensureConnected()).nc }),
  });

  const jobHandlers = createJobHandlers({
    storage,
    playbackStorage,
    get whisperTimeoutMs() { return whisperTimeoutMs(); },
    get pdfTimeoutMs() { return pdfTimeoutMs(); },
    pdfHardCapMs,
    ttsPlaybackSegmentTimeoutMs,
    getGenerationSettings: () => generation,
    s3Prefix,
    logger: app.log,
    acquireProviderCapacity: (input) => providerCapacity.acquire(input),
    getProviderMaxConcurrent: (providerRef) => providerCapacity.configuredMaxConcurrent(providerRef),
    coolDownProviderCapacity: (providerRef, retryAfterSeconds) => (
      providerCapacity.coolDown(providerRef, retryAfterSeconds)
    ),
  });

  const workerLoops = createWorkerLoopController({
    orchestrator: defaultOrchestrator,
    handlers: { ...jobHandlers, runMaintenance: createMaintenanceHandler({ storage, s3Prefix, cleanup, logger: app.log }) },
    logger: app.log,
    getComputePolicy: () => computePolicy,
    get pdfAttempts() { return pdfAttempts(); },
    pdfCodec: layoutJobCodec,
    ttsPlaybackCodec: ttsPlaybackJobCodec,
    ttsPlaybackPlanCodec: ttsPlaybackPlanJobCodec,
    ttsPlaybackExportCodec: ttsPlaybackExportJobCodec,
    documentPreviewCodec: documentPreviewJobCodec,
    documentConversionCodec: documentConversionJobCodec,
    accountExportCodec: accountExportJobCodec,
    emailDeliveryCodec: emailDeliveryJobCodec,
    modelDownloadCodec: modelDownloadJobCodec,
    maintenanceCodec: maintenanceJobCodec,
    isOwnerActive: (owner) => sessionManager.isOwnerActive(owner),
    isStopping: () => stopping,
    markActivity,
    onInFlightJobsChanged: (delta) => {
      inFlightJobs = Math.max(0, inFlightJobs + delta);
    },
    onOperationTerminal: ({ operationId }) => terminalSettlement.flush(operationId),
  });

  let computePolicyRefresh: Promise<void> | null = null;
  let initialPolicyRetries = 0;
  const refreshComputePolicy = (): Promise<void> => {
    if (computePolicyRefresh) return computePolicyRefresh;
    computePolicyRefresh = fetchComputeLimitPolicy().then(async ({ policy: nextPolicy, generation: nextGeneration, jobs: nextJobs }) => {
      await sessionManager.applyPdfAttempts({
        value: nextJobs.computePdfJobAttempts ?? defaultPdfAttempts,
        override: nextJobs.computePdfJobAttempts,
      });
      jobSettings = nextJobs;
      computePolicy = nextPolicy;
      generation = nextGeneration;
      computePolicyLastFetchedAt = Date.now();
      configureComputeJobConcurrency(nextPolicy.worker.maxExecutingPerWorker);
      workerLoops.policyChanged();
    }).catch((error) => {
      app.log.error({ error: String(error) }, 'compute policy refresh failed');
    }).finally(() => {
      computePolicyRefresh = null;
    });
    return computePolicyRefresh;
  };

  const scheduleComputePolicyRefresh = (): void => {
    if (disableWorkers || stopping) return;
    // An embedded worker usually boots before the app it fetches policy from is
    // listening. Until one fetch succeeds it runs every action one at a time,
    // so retry soon instead of waiting a full refresh interval.
    const intervalMs = computePolicy.worker.policyRefreshSeconds * 1000;
    const delayMs = computePolicyLastFetchedAt === 0
      ? Math.min(intervalMs, INITIAL_POLICY_RETRY_MS * 2 ** initialPolicyRetries++)
      : intervalMs;
    computePolicyRefreshTimer = setTimeout(() => {
      // A disconnected worker has no active queue consumers. Broker traffic here
      // would prevent Railway from sleeping even though the worker is idle.
      if (!sessionManager.isConnected()) {
        scheduleComputePolicyRefresh();
        return;
      }
      void refreshComputePolicy().finally(scheduleComputePolicyRefresh);
    }, delayMs);
  };
  scheduleComputePolicyRefresh();

  sessionManager = createNatsSessionManager({
    connectOptions: connectOpts,
    logger: app.log,
    pdfAttempts: { value: pdfAttempts(), override: jobSettings.computePdfJobAttempts },
    jobsStreamMaxBytes,
    eventsStreamMaxBytes,
    jobStatesMaxBytes,
    natsReplicas,
    isStopping: () => stopping,
    resumeQueuedWork: !disableWorkers,
    disconnectWhenIdle: readBoolEnv('COMPUTE_NATS_DISCONNECT_WHEN_IDLE', false),
    getActivity: () => ({
      activeSse,
      inFlightHttp,
      inFlightJobs,
      lastActivityAt,
      lastActivityReason,
    }),
    markActivity,
    startWorkers: async (session) => {
      if (disableWorkers) return;
      if (Date.now() - computePolicyLastFetchedAt >= computePolicy.worker.policyRefreshSeconds * 1000) {
        await refreshComputePolicy();
      }
      workerLoops.start(session, {
        pdfLayout: session.layoutConsumer,
        ttsPlayback: session.ttsPlaybackConsumer,
        ttsPlaybackDocument: session.ttsPlaybackDocumentConsumer,
        ttsPlaybackPlan: session.ttsPlaybackPlanConsumer,
        ttsPlaybackExport: session.ttsPlaybackExportConsumer,
        documentPreview: session.documentPreviewConsumer,
        documentConversion: session.documentConversionConsumer,
        accountExport: session.accountExportConsumer,
        emailDelivery: session.emailDeliveryConsumer,
        modelDownload: session.modelDownloadConsumer,
        maintenance: session.maintenanceConsumer,
      });
    },
    stopWorkers: () => workerLoops.stop(),
    runReconciliation: async (session) => {
      const [exhausted, pending, publishing] = await Promise.all([
        drainExhaustedJobs({
          consumer: session.exhaustedJobsConsumer,
          streams: session.jsm.streams,
          settle: (job) => defaultOrchestrator.failExhaustedDelivery(job),
          logger: app.log,
        }),
        terminalSettlement.drain(),
        publication.drain(),
        reconciler.run({ force: true }),
      ]);
      return pending || exhausted || publishing;
    },
  });

  const close = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (computePolicyRefreshTimer) clearTimeout(computePolicyRefreshTimer);
    await app.close();
    await sessionManager.close();
  };

  const registerSignalHandlers = (): void => {
    const stopFromSignal = (): void => {
      // A POSIX group signal can be followed by the watcher's forwarded
      // signal. Neither a repeat nor the other signal may interrupt cleanup.
      if (stopping) return;
      void close().finally(() => process.exit(0));
    };
    process.on('SIGINT', stopFromSignal);
    process.on('SIGTERM', stopFromSignal);
  };

  return {
    app,
    host,
    port,
    async start(startOptions) {
      if (startOptions?.registerSignalHandlers) {
        registerSignalHandlers();
      }
      await app.listen({ host, port });
      app.log.info({ host, port }, 'compute worker listening');
      sessionManager.connectForQueuedWork();
    },
    close,
  };
}

export async function startComputeWorkerFromEnv(): Promise<void> {
  const runtime = await createComputeWorkerApp();
  await runtime.start({ registerSignalHandlers: true });
}
