import { afterEach, expect, test, vi } from 'vitest';
import { createTtsPlaybackSession, postTtsPlaybackCursor, PlaybackSessionGoneError, type PlaybackSessionStart } from '@/lib/client/api/tts';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test.each(['deadline', 'cancellation'])('session preparation propagates %s while keeping the other abort source', async (source) => {
  const deadline = new AbortController();
  const caller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  })));
  const payload: PlaybackSessionStart = {
    documentId: 'document', planId: 'plan', planSignature: 'signature', ordinal: 0,
  };
  const request = createTtsPlaybackSession(payload, caller.signal);
  const reason = source === 'deadline'
    ? new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    : new DOMException('Aborted', 'AbortError');
  const rejected = expect(request).rejects.toBe(reason);
  (source === 'deadline' ? deadline : caller).abort(reason);
  await rejected;
  expect(timeout).toHaveBeenCalledWith(30_000);
});

test('sends only the document plan identity and ordinal to the shared v1 API', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ sessionId: 'session' }, { status: 202 }));
  vi.stubGlobal('fetch', fetch);
  await createTtsPlaybackSession({ documentId: 'owned/id', planId: 'plan', planSignature: 'signature', ordinal: 2 });
  expect(fetch).toHaveBeenCalledWith('/api/v1/documents/owned%2Fid/playback/sessions', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ planId: 'plan', planSignature: 'signature', ordinal: 2 }),
  }));
});

test('a stale shared plan uses the web reader’s existing replan recovery', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
    error: { code: 'PLAYBACK_PLAN_CHANGED', message: 'Prepare the current reading plan.' },
  }, { status: 409 })));
  await expect(createTtsPlaybackSession({ documentId: 'document', planId: 'plan', planSignature: 'signature', ordinal: 0 }))
    .rejects.toMatchObject({ status: 409, code: 'PLAYBACK_PLAN_CHANGED' });
});

test.each(['PLAYBACK_SESSION_UNAVAILABLE', 'TTS_PLAYBACK_SESSION_GONE'])('cursor recovery recognizes %s in the v1 envelope', async code => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: { code, message: 'Session gone' } }, { status: 404 })));
  await expect(postTtsPlaybackCursor('/cursor', 0, { requireAcknowledgement: true, sessionInstanceId: 'instance' }))
    .rejects.toBeInstanceOf(PlaybackSessionGoneError);
});

test('an unavailable worker is not a lost playback session', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
    error: { code: 'PLAYBACK_SESSION_UNAVAILABLE', message: 'Worker unavailable' },
  }, { status: 503 })));
  await expect(postTtsPlaybackCursor('/cursor', 0, { requireAcknowledgement: true, sessionInstanceId: 'instance' }))
    .rejects.toThrow('Playback activation could not be confirmed');
});
