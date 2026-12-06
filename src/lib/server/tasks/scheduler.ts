import { runDueTasks } from './engine';
import { serverLogger } from '@/lib/server/logger';

import { TICK_INTERVAL_MS } from './scheduler-info';

const INITIAL_DELAY_MS = 10_000;

let started = false;

/**
 * Start the in-process scheduler loop. Intended for the long-lived self-hosted
 * server only — on Vercel a cron route drives the ticks instead. Idempotent:
 * repeated calls (e.g. dev HMR) start a single loop.
 */
export function startTaskScheduler(): void {
  if (started) return;
  started = true;

  // Tasks run one at a time, so a tick can outlast the interval; skip the
  // next tick rather than overlap it.
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await runDueTasks({ sequential: true });
    } catch (error) {
      serverLogger.warn(
        { event: 'tasks.scheduler.tick_failed', error: String(error) },
        'Task scheduler tick failed',
      );
    } finally {
      ticking = false;
    }
  };

  setTimeout(tick, INITIAL_DELAY_MS);
  const handle = setInterval(tick, TICK_INTERVAL_MS);
  // Don't keep the process alive solely for the scheduler.
  if (typeof handle.unref === 'function') handle.unref();
}
