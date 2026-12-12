export const DOCUMENT_SEGMENT_TIMEOUT_FLOOR_MS = 120_000;

export function resolvePlaybackSynthesisTimeout(fallbackMs: number, overrideMs?: number, wholeDocument = false): number {
  return overrideMs ?? Math.max(fallbackMs, wholeDocument ? DOCUMENT_SEGMENT_TIMEOUT_FLOOR_MS : 1_000);
}

const DEFAULT_COMPUTE_WHISPER_TIMEOUT_MS = 30_000;
const DEFAULT_COMPUTE_PDF_TIMEOUT_MS = 300_000;
const DEFAULT_COMPUTE_PDF_HARD_CAP_MS = 24 * 60 * 60 * 1000;
const DEFAULT_COMPUTE_OP_STALE_MIN_MS = 30 * 60_000;

export type ComputeTimeoutConfig = {
  whisperTimeoutMs: number;
  pdfTimeoutMs: number;
  pdfHardCapMs: number;
  ttsPlaybackSegmentTimeoutMs: number;
};

export type IdleTimeoutAndHardCapInput<T> = {
  run: (touchProgress: () => void, withIdleTimerPaused: <R>(work: () => Promise<R>) => Promise<R>) => Promise<T>;
  idleTimeoutMs: number;
  hardCapMs: number;
  label: string;
};

export function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

export function readBoolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

/** The client does not split commas itself, so a list must reach it as an array. */
export function parseNatsServers(value: string): string[] {
  const servers = value.split(',').map((server) => server.trim()).filter(Boolean);
  if (servers.length === 0) throw new Error('NATS_URL must contain at least one server');
  return servers;
}

export function normalizeNatsReplicas(value: number): number {
  return value === 3 || value === 5 ? value : 1;
}

export function buildLoggerConfig(): boolean | Record<string, unknown> {
  const format = process.env.LOG_FORMAT?.trim().toLowerCase() || 'pretty';
  const level = process.env.COMPUTE_LOG_LEVEL?.trim() || 'info';
  if (format === 'json') return { level, base: null };
  return {
    level,
    base: null,
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:standard',
        ignore: 'pid,hostname',
      },
    },
  };
}

let timeoutConfigCache: ComputeTimeoutConfig | null = null;

export function getComputeTimeoutConfig(): ComputeTimeoutConfig {
  if (timeoutConfigCache) return timeoutConfigCache;
  const whisperTimeoutMs = readPositiveIntEnv('COMPUTE_WHISPER_TIMEOUT_MS', DEFAULT_COMPUTE_WHISPER_TIMEOUT_MS);
  timeoutConfigCache = {
    whisperTimeoutMs,
    pdfTimeoutMs: readPositiveIntEnv('COMPUTE_PDF_TIMEOUT_MS', DEFAULT_COMPUTE_PDF_TIMEOUT_MS),
    pdfHardCapMs: DEFAULT_COMPUTE_PDF_HARD_CAP_MS,
    ttsPlaybackSegmentTimeoutMs: readPositiveIntEnv('COMPUTE_TTS_PLAYBACK_SEGMENT_TIMEOUT_MS', whisperTimeoutMs),
  };
  return timeoutConfigCache;
}

export function getComputeOpStaleMs(
  whisperTimeoutMs: number,
  pdfTimeoutMs: number,
): number {
  return readPositiveIntEnv(
    'COMPUTE_OP_STALE_MS',
    Math.max(DEFAULT_COMPUTE_OP_STALE_MIN_MS, Math.max(whisperTimeoutMs, pdfTimeoutMs) * 4),
  );
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function withIdleTimeoutAndHardCap<T>(input: IdleTimeoutAndHardCapInput<T>): Promise<T> {
  let idleTimer: NodeJS.Timeout | null = null;
  let hardCapTimer: NodeJS.Timeout | null = null;
  let settled = false;
  let idlePaused = false;
  let rejectTimeout!: (reason: unknown) => void;

  const clearTimers = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (hardCapTimer) {
      clearTimeout(hardCapTimer);
      hardCapTimer = null;
    }
  };

  const failTimeout = (kind: 'idle' | 'hard cap', timeoutMs: number) => {
    if (settled) return;
    settled = true;
    clearTimers();
    rejectTimeout(new Error(`${input.label} ${kind} timed out after ${timeoutMs}ms`));
  };

  const touchProgress = () => {
    if (settled || idlePaused) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => failTimeout('idle', input.idleTimeoutMs), input.idleTimeoutMs);
  };

  const withIdleTimerPaused = async <R>(work: () => Promise<R>): Promise<R> => {
    idlePaused = true;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    try {
      return await work();
    } finally {
      idlePaused = false;
      touchProgress();
    }
  };

  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
    hardCapTimer = setTimeout(() => failTimeout('hard cap', input.hardCapMs), input.hardCapMs);
    touchProgress();
  });

  try {
    const result = await Promise.race([input.run(touchProgress, withIdleTimerPaused), timeoutPromise]);
    settled = true;
    clearTimers();
    return result as T;
  } catch (error) {
    settled = true;
    clearTimers();
    throw error;
  }
}

let computeJobConcurrency = 1;

export function configureComputeJobConcurrency(value: number): void {
  computeJobConcurrency = Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
}

export function getComputeJobConcurrency(): number {
  return computeJobConcurrency;
}

export function getAvailableCpuCores(): number {
  if (typeof os.availableParallelism === 'function') {
    const value = os.availableParallelism();
    if (Number.isFinite(value) && value >= 1) return Math.floor(value);
  }
  const fallback = os.cpus().length;
  return Number.isFinite(fallback) && fallback >= 1 ? Math.floor(fallback) : 1;
}

export function getOnnxThreadsPerJob(): number {
  const concurrency = computeJobConcurrency;
  const usableCores = Math.max(1, getAvailableCpuCores() - 1);
  return Math.max(1, Math.floor(usableCores / concurrency));
}
import os from 'node:os';
