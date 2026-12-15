import type { Consumer, JetStreamClient, JetStreamManager } from '@nats-io/jetstream';
import { jetstream, jetstreamManager } from '@nats-io/jetstream';
import { Kvm } from '@nats-io/kv';
import { connect, type ConnectionOptions, type NatsConnection } from '@nats-io/transport-node';
import {
  ACCOUNT_EXPORT_CONSUMER_NAME,
  EMAIL_DELIVERY_CONSUMER_NAME,
  MODEL_DOWNLOAD_CONSUMER_NAME,
  COMPUTE_STATE_BUCKET,
  COMPUTE_STATE_TTL_MS,
  DOCUMENT_CONVERSION_CONSUMER_NAME,
  DOCUMENT_PREVIEW_CONSUMER_NAME,
  EXHAUSTED_JOBS_CONSUMER_NAME,
  EXHAUSTED_JOBS_STREAM_NAME,
  JOBS_STREAM_NAME,
  LAYOUT_CONSUMER_NAME,
  NATS_API_TIMEOUT_MS,
  TTS_PLAYBACK_CONSUMER_NAME,
  TTS_PLAYBACK_DOCUMENT_CONSUMER_NAME,
  TTS_PLAYBACK_EXPORT_CONSUMER_NAME,
  TTS_PLAYBACK_PLAN_CONSUMER_NAME,
  ensureJetStreamResources,
} from './nats';
import { toErrorMessage } from './errors';
import { MAINTENANCE_CONSUMER_NAME } from './nats';

const IDLE_DISCONNECT_MS = 120_000;
const IDLE_CHECK_INTERVAL_MS = 5_000;
const IDLE_STATUS_LOG_INTERVAL_MS = 60_000;
const RECOVERY_INTERVAL_MS = 15_000;
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

export interface NatsSession {
  nc: NatsConnection;
  js: JetStreamClient;
  jsm: JetStreamManager;
  kv: Awaited<ReturnType<Kvm['create']>>;
  layoutConsumer: Consumer;
  ttsPlaybackConsumer: Consumer;
  ttsPlaybackDocumentConsumer: Consumer;
  ttsPlaybackPlanConsumer: Consumer;
  ttsPlaybackExportConsumer: Consumer;
  documentPreviewConsumer: Consumer;
  documentConversionConsumer: Consumer;
  accountExportConsumer: Consumer;
  emailDeliveryConsumer: Consumer;
  modelDownloadConsumer: Consumer;
  maintenanceConsumer: Consumer;
  exhaustedJobsConsumer: Consumer;
}

interface NatsSessionLogger {
  info(data: unknown, message?: string): void;
  info(message: string): void;
  error(data: unknown, message?: string): void;
}

export interface NatsActivitySnapshot {
  activeSse: number;
  inFlightHttp: number;
  inFlightJobs: number;
  lastActivityAt: number;
  lastActivityReason: string;
}

export function createNatsSessionManager(input: {
  connectOptions: ConnectionOptions;
  logger: NatsSessionLogger;
  pdfAttempts: { value: number; override?: number };
  jobsStreamMaxBytes: number;
  eventsStreamMaxBytes: number;
  jobStatesMaxBytes: number;
  natsReplicas: number;
  isStopping: () => boolean;
  resumeQueuedWork: boolean;
  disconnectWhenIdle: boolean;
  getActivity: () => NatsActivitySnapshot;
  markActivity: (reason: string) => void;
  startWorkers: (session: NatsSession) => Promise<void> | void;
  stopWorkers: () => Promise<void>;
  runReconciliation: (session: NatsSession) => Promise<boolean>;
}) {
  let session: NatsSession | null = null;
  let connecting: Promise<NatsSession> | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let recoveryTimer: NodeJS.Timeout | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  let lastIdleStatusLogAt = 0;
  let generation = -1;
  let reconciling = false;
  let hasPendingRecovery = false;
  let desiredPdfAttempts = input.pdfAttempts;
  let reconciledPdfAttempts: typeof desiredPdfAttempts | undefined;
  let pdfReconciliation: Promise<void> = Promise.resolve();
  const reconcilePdfAttempts = (current: NatsSession): Promise<void> => {
    const result = pdfReconciliation.then(async () => {
      let attempts: typeof desiredPdfAttempts;
      do {
        attempts = desiredPdfAttempts;
        const { config } = await current.jsm.consumers.info(JOBS_STREAM_NAME, LAYOUT_CONSUMER_NAME);
        if (config.max_deliver !== attempts.value) {
          await current.jsm.consumers.update(JOBS_STREAM_NAME, LAYOUT_CONSUMER_NAME, { max_deliver: attempts.value });
        }
        reconciledPdfAttempts = attempts;
      } while (attempts !== desiredPdfAttempts);
    });
    pdfReconciliation = result.catch(() => undefined);
    return result;
  };

  const connectForQueuedWork = (): void => {
    if (!input.resumeQueuedWork || input.isStopping()) return;
    void ensureConnected().catch((error: unknown) => {
      input.logger.error({ error: toErrorMessage(error) }, 'compute queue connection failed');
    });
  };

  const scheduleReconnect = (): void => {
    if (!input.resumeQueuedWork || input.isStopping() || reconnectTimer || session) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectForQueuedWork();
    }, reconnectDelayMs);
    reconnectTimer.unref?.();
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
  };

  const clearTimers = () => {
    if (idleTimer) clearInterval(idleTimer);
    if (recoveryTimer) clearInterval(recoveryTimer);
    idleTimer = null;
    recoveryTimer = null;
  };

  const disconnect = async (reason: string): Promise<void> => {
    const current = session;
    if (!current) return;
    const activity = input.getActivity();
    input.logger.info({
      reason,
      activeSse: activity.activeSse,
      inFlightHttp: activity.inFlightHttp,
      inFlightJobs: activity.inFlightJobs,
      idleForMs: Date.now() - activity.lastActivityAt,
    }, 'nats dropping connection');
    session = null;
    clearTimers();
    await current.nc.close().catch(() => undefined);
    await input.stopWorkers();
    input.logger.info({ reason }, 'nats disconnected');
  };

  const startTimers = () => {
    if (input.disconnectWhenIdle && !idleTimer) {
      idleTimer = setInterval(() => {
        if (!session || input.isStopping()) return;
        const activity = input.getActivity();
        const now = Date.now();
        const idleForMs = now - activity.lastActivityAt;
        if (now - lastIdleStatusLogAt >= IDLE_STATUS_LOG_INTERVAL_MS) {
          lastIdleStatusLogAt = now;
          input.logger.info({
            ...activity,
            idleForMs,
            disconnectEligible: !reconciling && !hasPendingRecovery && activity.activeSse === 0 && activity.inFlightHttp === 0
              && activity.inFlightJobs === 0
              && idleForMs >= IDLE_DISCONNECT_MS,
          }, 'nats idle status');
        }
        if (reconciling || hasPendingRecovery || activity.activeSse > 0 || activity.inFlightHttp > 0
          || activity.inFlightJobs > 0 || idleForMs < IDLE_DISCONNECT_MS) return;
        void disconnect('idle');
      }, IDLE_CHECK_INTERVAL_MS);
      idleTimer.unref?.();
    }
    if (!recoveryTimer) {
      recoveryTimer = setInterval(() => {
        if (!session || input.isStopping() || reconciling) return;
        reconciling = true;
        void input.runReconciliation(session)
          .then((pending) => { hasPendingRecovery = pending; })
          .catch((error) => {
            input.logger.error({ error: toErrorMessage(error) }, 'periodic operation reconciliation failed');
          })
          .finally(() => { reconciling = false; });
      }, RECOVERY_INTERVAL_MS);
      recoveryTimer.unref?.();
    }
  };

  const ensureConnected = async (): Promise<NatsSession> => {
    if (connecting) return connecting;
    if (session) return session;
    connecting = (async () => {
      const nc = await connect(input.connectOptions);
      try {
        const js = jetstream(nc, { timeout: NATS_API_TIMEOUT_MS });
        const jsm = await jetstreamManager(nc, { timeout: NATS_API_TIMEOUT_MS });
        const pdfAttempts = desiredPdfAttempts.value;
        await ensureJetStreamResources({
          jsm,
          pdfAttempts,
          jobsMaxBytes: input.jobsStreamMaxBytes,
          eventsMaxBytes: input.eventsStreamMaxBytes,
          natsReplicas: input.natsReplicas,
        });
        const kv = await new Kvm(js).create(COMPUTE_STATE_BUCKET, {
          replicas: input.natsReplicas,
          history: 1,
          ttl: COMPUTE_STATE_TTL_MS,
          max_bytes: input.jobStatesMaxBytes,
        });
        const next: NatsSession = {
          nc,
          js,
          jsm,
          kv,
          layoutConsumer: await js.consumers.get(JOBS_STREAM_NAME, LAYOUT_CONSUMER_NAME),
          ttsPlaybackConsumer: await js.consumers.get(JOBS_STREAM_NAME, TTS_PLAYBACK_CONSUMER_NAME),
          ttsPlaybackDocumentConsumer: await js.consumers.get(JOBS_STREAM_NAME, TTS_PLAYBACK_DOCUMENT_CONSUMER_NAME),
          ttsPlaybackPlanConsumer: await js.consumers.get(JOBS_STREAM_NAME, TTS_PLAYBACK_PLAN_CONSUMER_NAME),
          ttsPlaybackExportConsumer: await js.consumers.get(JOBS_STREAM_NAME, TTS_PLAYBACK_EXPORT_CONSUMER_NAME),
          documentPreviewConsumer: await js.consumers.get(JOBS_STREAM_NAME, DOCUMENT_PREVIEW_CONSUMER_NAME),
          documentConversionConsumer: await js.consumers.get(JOBS_STREAM_NAME, DOCUMENT_CONVERSION_CONSUMER_NAME),
          accountExportConsumer: await js.consumers.get(JOBS_STREAM_NAME, ACCOUNT_EXPORT_CONSUMER_NAME),
          emailDeliveryConsumer: await js.consumers.get(JOBS_STREAM_NAME, EMAIL_DELIVERY_CONSUMER_NAME),
          modelDownloadConsumer: await js.consumers.get(JOBS_STREAM_NAME, MODEL_DOWNLOAD_CONSUMER_NAME),
          maintenanceConsumer: await js.consumers.get(JOBS_STREAM_NAME, MAINTENANCE_CONSUMER_NAME),
          exhaustedJobsConsumer: await js.consumers.get(EXHAUSTED_JOBS_STREAM_NAME, EXHAUSTED_JOBS_CONSUMER_NAME),
        };
        await reconcilePdfAttempts(next);
        if (input.isStopping()) throw new Error('Compute worker is stopping');
        session = next;
        generation += 1;
        input.markActivity('nats_connected');
        await input.startWorkers(next);
        startTimers();
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
        void nc.closed().then(() => {
          if (session?.nc !== nc) return;
          session = null;
          clearTimers();
          scheduleReconnect();
        });
        input.logger.info('nats connected');
        return next;
      } catch (error) {
        if (session?.nc === nc) session = null;
        await nc.close().catch(() => undefined);
        throw error;
      }
    })();
    try {
      return await connecting;
    } catch (error) {
      scheduleReconnect();
      throw error;
    } finally {
      connecting = null;
    }
  };

  return {
    ensureConnected,
    connectForQueuedWork,
    disconnect,
    isConnected: () => session !== null,
    isOwnerActive: (owner: object) => session === owner,
    getGeneration: () => generation,
    getReconciledPdfAttempts: () => reconciledPdfAttempts,
    async applyPdfAttempts(attempts: typeof desiredPdfAttempts): Promise<void> {
      desiredPdfAttempts = attempts;
      const current = session;
      if (current) await reconcilePdfAttempts(current);
    },
    async close(): Promise<void> {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      clearTimers();
      await input.stopWorkers();
      const current = session;
      session = null;
      if (!current) return;
      try {
        await current.nc.drain();
      } catch {
        try {
          await current.nc.close();
        } catch {
          // Closing an already-closed session is harmless.
        }
      }
    },
  };
}
