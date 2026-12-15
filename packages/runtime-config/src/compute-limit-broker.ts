import { COMPUTE_ACTIONS, type WorkerOperationAction } from './compute-limits';

/** Stable storage cap codes and their text, shared by the app, worker and browser. */
export const STORAGE_LIMIT_MESSAGES = {
  ACCOUNT_STORAGE_LIMIT_REACHED: 'Account storage limit reached.',
  GUEST_STORAGE_LIMIT_REACHED: 'Guest storage limit reached.',
  GUEST_STORAGE_POOL_FULL: 'Total guest storage limit reached.',
} as const;
export type StorageLimitCode = keyof typeof STORAGE_LIMIT_MESSAGES;
export const isStorageLimitCode = (value: unknown): value is StorageLimitCode =>
  typeof value === 'string' && Object.hasOwn(STORAGE_LIMIT_MESSAGES, value);

export interface TtsSynthesisConsumeRequest {
  action: 'tts_synthesis';
  sessionId: string;
  userId: string;
  eventKey: string;
  characters: number;
}

export interface TtsSynthesisConsumeResponse {
  allowed: boolean;
  charged: boolean;
  idempotent: boolean;
  retryAfterMs: number;
  storageLimit?: StorageLimitCode;
  usage: {
    used: number;
    limit: number;
    remaining: number;
    resetAt: number;
  } | null;
}

export const WORKER_GENERATION_SETTING_KEYS = [
  'ttsUpstreamTimeoutMs', 'ttsUpstreamMaxRetries', 'ttsCacheMaxSizeBytes', 'ttsCacheTtlMs',
] as const;

export type WorkerGenerationSettings = Partial<Record<typeof WORKER_GENERATION_SETTING_KEYS[number], number>>;

export const WORKER_JOB_SETTING_KEYS = [
  'computeWhisperTimeoutMs', 'computePdfTimeoutMs', 'computePdfJobAttempts', 'computeOpStaleMs',
] as const;
export type WorkerJobSettings = Partial<Record<typeof WORKER_JOB_SETTING_KEYS[number], number>>;

export const WORKER_SETTING_KEYS = [...WORKER_GENERATION_SETTING_KEYS, ...WORKER_JOB_SETTING_KEYS] as const;
export type WorkerSettingKey = typeof WORKER_SETTING_KEYS[number];
export const REQUIRED_WORKER_READBACK_KEYS = WORKER_SETTING_KEYS.filter(key => key !== 'computePdfJobAttempts');
export interface WorkerSettingsSnapshot {
  values: Record<typeof REQUIRED_WORKER_READBACK_KEYS[number], number> & { computePdfJobAttempts?: number };
  overrides: Partial<Record<WorkerSettingKey, number>>;
}

export const MAX_WORKER_TIMEOUT_MS = 2_147_483_647;
const workerTimerKeys = new Set<string>(['ttsUpstreamTimeoutMs', 'computeWhisperTimeoutMs', 'computePdfTimeoutMs']);

function parseWorkerSettings<K extends string>(value: unknown, keys: readonly K[]): Partial<Record<K, number>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const settings: Partial<Record<K, number>> = {};
  for (const key of keys) {
    if (!Object.hasOwn(raw, key)) continue;
    const setting = raw[key];
    if (typeof setting !== 'number' || !Number.isSafeInteger(setting) || setting <= 0
      || (workerTimerKeys.has(key) && setting > MAX_WORKER_TIMEOUT_MS)) return null;
    settings[key] = setting;
  }
  return settings;
}

export const parseWorkerGenerationSettings = (value: unknown): WorkerGenerationSettings | null =>
  parseWorkerSettings(value, WORKER_GENERATION_SETTING_KEYS);
export const parseWorkerJobSettings = (value: unknown): WorkerJobSettings | null =>
  parseWorkerSettings(value, WORKER_JOB_SETTING_KEYS);

export function parseWorkerSettingsSnapshot(value: unknown): WorkerSettingsSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const values = parseWorkerSettings(raw.values, WORKER_SETTING_KEYS);
  const overrides = parseWorkerSettings(raw.overrides, WORKER_SETTING_KEYS);
  return values && overrides && REQUIRED_WORKER_READBACK_KEYS.every(key => values[key] !== undefined)
    ? { values: values as WorkerSettingsSnapshot['values'], overrides }
    : null;
}

export interface ComputeLimitPolicyBrokerResponse {
  policy: import('./compute-limits').ComputeLimitPolicyDocument;
  policyVersion: number;
  generation?: WorkerGenerationSettings;
  jobs?: WorkerJobSettings;
}

export interface ComputeAdmissionTerminalRequest {
  operationId: string;
  state: 'succeeded' | 'failed' | 'cancelled';
}

export const COMPUTE_ADMISSION_ACTION_HEADER = 'x-openreader-compute-admission-action';
export const COMPUTE_ADMISSION_FINISHED_AT_HEADER = 'x-openreader-compute-admission-finished-at';
export type ComputeTerminalAdmissionAction = Exclude<WorkerOperationAction, 'tts_playback'>;

export function isComputeTerminalAdmissionAction(value: unknown): value is ComputeTerminalAdmissionAction {
  return COMPUTE_ACTIONS.some((action) => action === value
    && action !== 'tts_playback' && action !== 'tts_synthesis' && action !== 'document_intake');
}

function isNonemptyBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

export function parseTtsSynthesisConsumeRequest(value: unknown): TtsSynthesisConsumeRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length !== 5
    || record.action !== 'tts_synthesis'
    || !isNonemptyBoundedString(record.sessionId, 256)
    || !isNonemptyBoundedString(record.userId, 256)
    || !isNonemptyBoundedString(record.eventKey, 512)
    || typeof record.characters !== 'number'
    || !Number.isSafeInteger(record.characters)
    || record.characters <= 0
  ) return null;
  return {
    action: 'tts_synthesis',
    sessionId: record.sessionId,
    userId: record.userId,
    eventKey: record.eventKey,
    characters: record.characters,
  };
}

export function parseComputeAdmissionTerminalRequest(value: unknown): ComputeAdmissionTerminalRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 2
    || !isNonemptyBoundedString(record.operationId, 512)
    || (record.state !== 'succeeded' && record.state !== 'failed' && record.state !== 'cancelled')) return null;
  return { operationId: record.operationId, state: record.state };
}

export function parseTtsSynthesisConsumeResponse(value: unknown): TtsSynthesisConsumeResponse | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length !== (record.storageLimit === undefined ? 5 : 6)
    || (record.storageLimit !== undefined && !isStorageLimitCode(record.storageLimit))
    || typeof record.allowed !== 'boolean'
    || typeof record.charged !== 'boolean'
    || typeof record.idempotent !== 'boolean'
    || typeof record.retryAfterMs !== 'number'
    || !Number.isSafeInteger(record.retryAfterMs)
    || record.retryAfterMs < 0
  ) return null;
  let usage: TtsSynthesisConsumeResponse['usage'] = null;
  if (record.usage !== null) {
    if (!record.usage || typeof record.usage !== 'object' || Array.isArray(record.usage)) return null;
    const raw = record.usage as Record<string, unknown>;
    if (Object.keys(raw).length !== 4 || !['used', 'limit', 'remaining', 'resetAt'].every((key) => (
      typeof raw[key] === 'number' && Number.isSafeInteger(raw[key]) && Number(raw[key]) >= 0
    ))) return null;
    usage = {
      used: raw.used as number,
      limit: raw.limit as number,
      remaining: raw.remaining as number,
      resetAt: raw.resetAt as number,
    };
  }
  return {
    allowed: record.allowed,
    charged: record.charged,
    idempotent: record.idempotent,
    retryAfterMs: record.retryAfterMs,
    usage,
    ...(isStorageLimitCode(record.storageLimit) ? { storageLimit: record.storageLimit } : {}),
  };
}
