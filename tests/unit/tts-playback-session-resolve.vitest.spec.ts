import { beforeEach, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { resolveTtsPlaybackSession } from '@/lib/server/tts/playback-sessions';

const getSession = vi.fn();
vi.mock('@/lib/server/auth/auth', () => ({ requireAuthContext: vi.fn(async () => ({ userId: 'reader' })) }));
vi.mock('@/lib/server/compute-worker/client', () => ({
  isComputeWorkerAvailable: () => true,
  getComputeWorkerClient: () => ({ getTtsPlaybackSession: getSession }),
}));

const request = () => new NextRequest('http://localhost/api/tts/stream/session/cursor');

beforeEach(() => getSession.mockReset());

test('a session the worker no longer has reports it gone, so the tab starts a new one', async () => {
  getSession.mockResolvedValue(null);
  const response = await resolveTtsPlaybackSession(request(), 'session') as Response;
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ code: 'TTS_PLAYBACK_SESSION_GONE' });
});

test('another user\'s session stays a plain not-found', async () => {
  getSession.mockResolvedValue({ sessionId: 'session', userId: 'someone-else', expiresAt: Date.now() + 60_000 });
  const response = await resolveTtsPlaybackSession(request(), 'session') as Response;
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'Playback session not found' });
});
