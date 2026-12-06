import { db } from '@openreader/database';
import { scheduledTasks } from '@openreader/database/schema';
import { TASK_REGISTRY } from './registry';
import { parseTaskSettingsPatch, type TaskSettingsPatch } from './settings';

export type ScheduledTasksSeed = Record<string, TaskSettingsPatch>;

export function parseScheduledTasksSeed(value: unknown): ScheduledTasksSeed {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Seed JSON scheduledTasks must be an object');
  }
  return Object.fromEntries(Object.entries(value).map(([key, settings]) => {
    const path = `Seed JSON scheduledTasks.${key}`;
    if (!Object.hasOwn(TASK_REGISTRY, key)) throw new Error(`${path}: unknown task`);
    const parsed = parseTaskSettingsPatch(settings);
    if (!parsed.ok) throw new Error(`${path}: ${parsed.error}`);
    for (const field of Object.keys(settings)) {
      if (field !== 'enabled' && field !== 'intervalMs') throw new Error(`${path}: unknown field ${field}`);
    }
    return [key, parsed.patch];
  }));
}

export async function seedScheduledTasks(seed: ScheduledTasksSeed): Promise<void> {
  const now = Date.now();
  const rows = Object.entries(seed).map(([key, patch]) => {
    const def = TASK_REGISTRY[key];
    return {
      key,
      enabled: patch.enabled ?? def.defaultEnabled ?? true,
      intervalMs: patch.intervalMs ?? def.defaultIntervalMs,
      lastStatus: 'idle',
      nextRunAt: now,
    };
  });
  if (rows.length) await db.insert(scheduledTasks).values(rows).onConflictDoNothing();
}
