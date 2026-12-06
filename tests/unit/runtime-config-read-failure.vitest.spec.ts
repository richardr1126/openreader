import { expect, test, vi } from 'vitest';

// A query builder that chains like drizzle's and rejects only when awaited.
function failingQuery(): PromiseLike<never> & Record<string, unknown> {
  const query: PromiseLike<never> & Record<string, unknown> = {
    then: (onFulfilled, onRejected) => Promise.reject(new Error('database unavailable')).then(onFulfilled, onRejected),
  };
  for (const method of ['from', 'where', 'orderBy', 'limit']) query[method] = () => query;
  return query;
}

vi.mock('@openreader/database', () => ({ db: { select: () => failingQuery() } }));

vi.mock('@/lib/server/admin/seed', () => ({ ensureAdminSeed: async () => true }));

const { getRuntimeConfigWithSources, getRuntimeConfig } = await import('@/lib/server/admin/settings');

test('an admin read-back fails instead of returning a fallback snapshot', async () => {
  await expect(getRuntimeConfigWithSources()).rejects.toThrow('database unavailable');
});

test('a runtime read still degrades to a fallback when the database is unavailable', async () => {
  await expect(getRuntimeConfig()).resolves.toBeTruthy();
});

test('worker broker returns service unavailable instead of clearing applied settings', async () => {
  const { NextRequest } = await import('next/server');
  const { GET } = await import('@/app/api/internal/compute/limits/policy/route');
  const token = 'test-policy-broker-key';
  vi.stubEnv('COMPUTE_CREDENTIAL_BROKER_TOKEN', token);
  try {
    const request = new NextRequest('http://localhost/api/internal/compute/limits/policy', {
      headers: { Authorization: 'Bearer ' + token },
    });
    const result = await GET(request);
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ error: 'BROKER_UNAVAILABLE' });
  } finally {
    vi.unstubAllEnvs();
  }
});
