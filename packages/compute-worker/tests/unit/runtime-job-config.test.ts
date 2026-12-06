import { afterEach, expect, test, vi } from 'vitest';
import { getComputeOpStaleMs } from '../../src/infrastructure/config';

afterEach(() => vi.unstubAllEnvs());

test('derives the fallback stale age from the effective timeouts', () => {
  vi.stubEnv('COMPUTE_OP_STALE_MS', undefined);
  expect(getComputeOpStaleMs(30_000, 300_000)).toBe(1_800_000);
  expect(getComputeOpStaleMs(30_000, 600_000)).toBe(2_400_000);
});

test('still accepts a deployment stale-age override', () => {
  vi.stubEnv('COMPUTE_OP_STALE_MS', '4800000');
  expect(getComputeOpStaleMs(30_000, 600_000)).toBe(4_800_000);
});
