export const TICK_INTERVAL_MS = 60_000;
export const VERCEL_TICK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type TaskSchedulerInfo = {
  mode: 'self-hosted' | 'vercel-cron';
  tickIntervalMs: number;
  minimumIntervalMs: number;
};

export function getTaskSchedulerInfo(): TaskSchedulerInfo {
  if (process.env.VERCEL) {
    return {
      mode: 'vercel-cron',
      tickIntervalMs: VERCEL_TICK_INTERVAL_MS,
      minimumIntervalMs: VERCEL_TICK_INTERVAL_MS,
    };
  }
  return {
    mode: 'self-hosted',
    tickIntervalMs: TICK_INTERVAL_MS,
    minimumIntervalMs: TICK_INTERVAL_MS,
  };
}

