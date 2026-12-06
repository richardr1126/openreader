import { getTaskSchedulerInfo } from './scheduler-info';

export type TaskSettingsPatch = { enabled?: boolean; intervalMs?: number };

export function parseTaskSettingsPatch(
  body: unknown,
): { ok: true; patch: TaskSettingsPatch } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Expected JSON object' };
  }
  const payload = body as Record<string, unknown>;
  const patch: TaskSettingsPatch = {};
  if (Object.hasOwn(payload, 'enabled')) {
    if (typeof payload.enabled !== 'boolean') {
      return { ok: false, error: 'enabled must be a boolean' };
    }
    patch.enabled = payload.enabled;
  }
  if (Object.hasOwn(payload, 'intervalMs')) {
    if (typeof payload.intervalMs !== 'number' || !Number.isFinite(payload.intervalMs) || payload.intervalMs <= 0) {
      return { ok: false, error: 'intervalMs must be a finite positive number' };
    }
    patch.intervalMs = Math.max(1, Math.floor(payload.intervalMs));
    const { minimumIntervalMs } = getTaskSchedulerInfo();
    if (patch.intervalMs < minimumIntervalMs) {
      return { ok: false, error: `intervalMs must be at least ${minimumIntervalMs} for this deployment` };
    }
  }
  if (Object.keys(patch).length === 0) return { ok: false, error: 'Expected enabled or intervalMs' };
  return { ok: true, patch };
}
