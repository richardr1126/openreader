import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { putUserPreferences } from '@/lib/client/api/user-state';
import { PUT } from '@/app/api/user/state/preferences/route';

const { scope, select, values } = vi.hoisted(() => ({
  scope: vi.fn(),
  select: vi.fn(),
  values: vi.fn(),
}));

vi.mock('@/lib/server/user/resolve-state-scope', () => ({ resolveUserStateScope: scope }));
vi.mock('@/lib/server/runtime-config', () => ({ getResolvedRuntimeConfig: async () => ({}) }));
vi.mock('@/lib/server/admin/providers', () => ({ listAdminProviders: async () => [] }));
vi.mock('@/lib/server/compute-worker/client', () => ({ isComputeWorkerAvailable: () => false }));
vi.mock('@/lib/server/reader/presence', () => ({ readerUserKey: (id: string) => id }));
vi.mock('@openreader/database', () => ({ db: { select, insert: () => ({ values }) } }));

beforeEach(() => {
  vi.resetAllMocks();
  scope.mockResolvedValue({ ownerUserId: 'account-b' });
  select.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [] }) }) });
  values.mockReturnValue({ onConflictDoUpdate: async () => undefined });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    PUT(new NextRequest(new Request(new URL(url, 'http://localhost'), init))));
});

afterEach(() => { vi.unstubAllGlobals(); });

test('a queued EQ save cannot write to the new account or the old account', async () => {
  await expect(putUserPreferences({ playbackEq: { enabled: true, lowDb: 0, midDb: 5, highDb: 0, deess: false } },
    { expectedAccountId: 'account-a' })).rejects.toThrow('The signed-in account changed');
  expect(select).not.toHaveBeenCalled();
  expect(values).not.toHaveBeenCalled();
});

test('matching the account permits normal writes; legacy payloads keep cookie ownership', async () => {
  await expect(putUserPreferences({ audioPlayerSpeed: 1.5 }, { expectedAccountId: 'account-b' }))
    .resolves.toMatchObject({ applied: true, preferences: { audioPlayerSpeed: 1.5 } });
  await expect(putUserPreferences({ audioPlayerSpeed: 1.75 }))
    .resolves.toMatchObject({ applied: true, preferences: { audioPlayerSpeed: 1.75 } });
  expect(values.mock.calls.map(([row]) => row.userId)).toEqual(['account-b', 'account-b']);
});
