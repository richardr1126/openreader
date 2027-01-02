import Fastify from 'fastify';
import { expect, test, vi } from 'vitest';
import { createTtsPlaybackToken } from '@openreader/tts/playback-token';
import { readOggOpusSpeechAudio, readWaveSpeechAudio, transcodeToFlac } from '@openreader/tts/audio-format';
import { registerPlaybackAudioRoutes } from '../../src/api/routes/playback/audio';
import type { ComputeWorkerRouteContext } from '../../src/api/route-context';
import type { PlaybackSessionReadModel } from '../../src/api/playback/session-read-model';
import type { PlaybackSessionController } from '../../src/api/playback/session-controller';

vi.mock('@openreader/tts/audio-format', async (importOriginal) => ({
  ...await importOriginal<typeof import('@openreader/tts/audio-format')>(),
  getCbrSilenceFrameLengths: async () => [417, 418],
}));

test('wraps only an available FLAC segment from the signed plan without writing an artifact', async () => {
  const app = Fastify();
  // A high-rate stereo source still needs to be a valid silence reference.
  const sampleRate = 192_000;
  const wav = Buffer.alloc(44 + sampleRate / 10 * 4);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 4, 28);
  wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  const flac = await transcodeToFlac(wav);
  const session = { sessionId: 'flac-test', userId: 'user', storageUserId: 'user',
    documentId: 'doc', status: 'running', expiresAt: Date.now() + 60_000, planObjectKey: 'plan.json',
    settingsJson: { audioStorageFormat: 'flac', nativeSpeed: 0.5 } };
  const readObject = vi.fn(async () => Uint8Array.from(flac).buffer);
  const putObject = vi.fn();
  registerPlaybackAudioRoutes({ app, storage: { readObject, putObject }, markActivity: vi.fn() } as never, {
    readSession: async () => session,
    readPlanSegments: async () => [{ ordinal: 0, text: 'a'.repeat(1000) }, { ordinal: 3, text: 'Audio.' }, { ordinal: 4, text: 'MP3.' },
      { ordinal: 5, text: 'A failed sentence.' }, { ordinal: 6, text: 'Still generating.' }],
    readSegmentState: async (_: unknown, ordinal: number) => ordinal === 5 || ordinal === 0 ? { status: 'error', ordinal }
      : ordinal === 6 ? { status: 'pending', ordinal } : ({
      status: 'completed', ordinal, audioKey: ordinal === 3 ? 'segment.flac' : 'legacy.mp3',
      ...(ordinal === 3 ? { audioFormat: 'flac' } : {}),
    }),
  } as unknown as PlaybackSessionReadModel, {} as PlaybackSessionController);
  const token = createTtsPlaybackToken({ ...session, exp: session.expiresAt }, process.env.TTS_PLAYBACK_TOKEN_SECRET!);
  const u = '/v1/tts-playback/sessions/flac-test/audio';
  try {
    expect((await app.inject({ url: `${u}?token=${token}&fragmentOrdinal=9` })).statusCode).toBe(404);
    expect((await app.inject({ url: `${u}?token=${token}&fragmentOrdinal=4` })).statusCode).toBe(409);
    expect((await app.inject({ url: `${u}?token=invalid&fragmentOrdinal=3` })).statusCode).toBe(403);
    expect((await app.inject({ url: `${u}?token=${token}&fragmentOrdinal=5` })).statusCode).toBe(409);
    expect((await app.inject({ url: `${u}?token=${token}&fragmentOrdinal=5&flacAnchorOrdinal=0` })).statusCode).toBe(409);
    expect((await app.inject({ url: `${u}?token=${token}&fragmentOrdinal=5&flacAnchorOrdinal=4` })).statusCode).toBe(409);
    expect((await app.inject({ url: `${u}?token=${token}&fragmentOrdinal=0&flacAnchorOrdinal=0` })).statusCode).toBe(409);
    expect((await app.inject({ url: `${u}?token=${token}&fragmentOrdinal=3&flacAnchorOrdinal=3` })).statusCode).toBe(409);
    expect((await app.inject({ url: `${u}?token=${token}&fragmentOrdinal=6&flacAnchorOrdinal=3` })).statusCode).toBe(409);
    expect(readObject).not.toHaveBeenCalled();
    const res = await app.inject({ url: `${u}?token=${token}&fragmentOrdinal=3` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('audio/mp4');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.rawPayload.indexOf('fLaC')).toBeGreaterThan(0);
    expect(res.rawPayload.indexOf('moof')).toBeGreaterThan(0);
    expect(readObject).toHaveBeenCalledExactlyOnceWith('segment.flac', expect.any(AbortSignal));
    readObject.mockClear();
    const gap = await app.inject({ url: `${u}?token=${token}&fragmentOrdinal=5&flacAnchorOrdinal=3` });
    expect(gap.statusCode).toBe(200);
    expect(gap.headers['content-type']).toBe('audio/mp4');
    expect(gap.rawPayload.indexOf('moof')).toBeGreaterThan(0);
    expect(readObject).toHaveBeenCalledExactlyOnceWith('segment.flac', expect.any(AbortSignal));
    readObject.mockClear();
    const leadingGap = await app.inject({ url: `${u}?token=${token}&fragmentOrdinal=0&flacAnchorOrdinal=3` });
    expect(leadingGap.statusCode).toBe(200);
    expect(leadingGap.headers['content-type']).toBe('audio/mp4');
    expect(leadingGap.rawPayload.indexOf('moof')).toBeGreaterThan(0);
    expect(readObject).toHaveBeenCalledExactlyOnceWith('segment.flac', expect.any(AbortSignal));
    expect(putObject).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
}, 15_000);

test.each([
  ['wav', 'audio/wav'],
  ['opus', 'audio/ogg; codecs=opus'],
] as const)('serves original %s bytes only through the signed fragment route', async (format, mime) => {
  const app = Fastify();
  const source = Buffer.from([1, 0, 3, 250, 2]);
  const session = { sessionId: 'direct', userId: 'user', storageUserId: 'owner', documentId: 'doc',
    status: 'running', expiresAt: Date.now() + 60_000, planObjectKey: 'plan.json', generationStartOrdinal: 3,
    settingsJson: { audioStorageFormat: format, nativeSpeed: 0.5 } };
  const readObject = vi.fn(async () => Uint8Array.from(source).buffer);
  registerPlaybackAudioRoutes({ app, storage: { readObject }, markActivity: vi.fn() } as never, {
    readSession: async () => session,
    readPlanSegments: async () => [{ ordinal: 3, text: 'Audio.' }, { ordinal: 5, text: 'a'.repeat(1000) }],
    readSegmentState: async (_: unknown, ordinal: number) => ordinal === 5
      ? { status: 'error', ordinal }
      : { status: 'completed', ordinal, audioKey: 'stored-object', audioFormat: format },
  } as unknown as PlaybackSessionReadModel, {} as PlaybackSessionController);
  const secret = process.env.TTS_PLAYBACK_TOKEN_SECRET!;
  const token = createTtsPlaybackToken({ ...session, exp: session.expiresAt }, secret);
  const other = createTtsPlaybackToken({ ...session, documentId: 'other', exp: session.expiresAt }, secret);
  const url = '/v1/tts-playback/sessions/direct/audio';
  try {
    expect((await app.inject({ url: `${url}?token=${other}&fragmentOrdinal=3` })).statusCode).toBe(403);
    expect((await app.inject({ url: `${url}?token=${token}&fragmentOrdinal=4` })).statusCode).toBe(404);
    expect((await app.inject({ url: `${url}?token=${token}` })).statusCode).toBe(409);
    expect(readObject).not.toHaveBeenCalled();
    const result = await app.inject({ url: `${url}?token=${token}&fragmentOrdinal=3` });
    expect(result.statusCode).toBe(200);
    expect(result.headers['content-type']).toBe(mime);
    expect(result.headers['cache-control']).toBe('private, no-store');
    expect(result.rawPayload.equals(source)).toBe(true);
    expect(readObject).toHaveBeenCalledExactlyOnceWith('stored-object', expect.any(AbortSignal));
    const gap = await app.inject({ url: `${url}?token=${token}&fragmentOrdinal=5` });
    expect(gap.statusCode).toBe(200);
    expect(gap.headers['content-type']).toBe(mime);
    const readDuration = format === 'wav' ? readWaveSpeechAudio : readOggOpusSpeechAudio;
    expect(readDuration(gap.rawPayload)).toEqual({ sampleRateHz: 48_000, samples: 156 * 48_000 });
    expect(readObject).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

test.each([true, false])('cached bytes bypass slow refill; missing audio still waits (cached=%s)', async (cached) => {
  const app = Fastify({ forceCloseConnections: true });
  const session = { sessionId: 'slow-refill', userId: 'user', storageUserId: 'user', documentId: 'doc',
    status: 'running', expiresAt: Date.now() + 60_000, generationStartOrdinal: 1,
    cursorOrdinal: 1, planObjectKey: 'plan.json', settingsJson: {} };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const updateCursor = vi.fn(() => gate);
  const readObject = vi.fn(async () => Uint8Array.from([0xff, 0xfb]).buffer);
  const markActivity = vi.fn();
  let audioAvailable = cached;
  registerPlaybackAudioRoutes({ app, storage: { readObject }, markActivity } as never, {
    readSession: async () => session,
    readPlanSegments: async () => [{ ordinal: 1, text: 'Audio.' }],
    readSegmentState: async () => audioAvailable
      ? { status: 'completed', audioKey: 'audio.mp3' } : { status: 'pending' },
  } as unknown as PlaybackSessionReadModel, { updateCursor } as unknown as PlaybackSessionController);
  const token = createTtsPlaybackToken({ ...session, exp: session.expiresAt }, process.env.TTS_PLAYBACK_TOKEN_SECRET!);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  let received: Buffer | undefined;
  const response = fetch(`${address}/v1/tts-playback/sessions/${session.sessionId}/audio?token=${token}&fromOrdinal=1`, {
    headers: { range: 'bytes=0-1' },
  }).then(async (result) => {
    expect(result.status).toBe(206);
    received = Buffer.from(await result.arrayBuffer());
    return received;
  });
  try {
    await vi.waitFor(() => expect(updateCursor).toHaveBeenCalledWith('slow-refill', 1, { ensureGeneration: true }));
    if (cached) {
      await vi.waitFor(() => expect(received).toEqual(Buffer.from([0xff, 0xfb])));
      expect(readObject).toHaveBeenCalledTimes(1);
    } else {
      await vi.waitFor(() => expect(markActivity).toHaveBeenCalledWith('tts_playback_audio_wait'));
      audioAvailable = true;
      // Audio is now independently ready. A missing-audio request must still
      // await cursor coordination before the route's 400ms retry can read it.
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(readObject).not.toHaveBeenCalled();
      expect(received).toBeUndefined();
    }
    release();
    expect(await response).toEqual(Buffer.from([0xff, 0xfb]));
  } finally {
    release();
    await response;
    await app.close();
  }
});

test('answers the WebKit two-byte media probe with a bounded partial response', async () => {
  const app = Fastify();
  const session = {
    sessionId: 'range-session', userId: 'user', storageUserId: 'user', documentId: 'doc',
    status: 'running', expiresAt: Date.now() + 60_000, generationStartOrdinal: 0,
    cursorOrdinal: 0, planObjectKey: 'plan.json', settingsJson: {},
  };
  const readObject = vi.fn(async () => Uint8Array.from([0xff, 0xfb, 0x90, 0x00]).buffer);
  registerPlaybackAudioRoutes({
    app, storage: { readObject }, markActivity: vi.fn(),
  } as unknown as ComputeWorkerRouteContext, {
    readSession: async () => session,
    readPlanSegments: async () => [{ ordinal: 0, text: 'Ready audio.' }],
    readSegmentState: async () => ({ status: 'completed', audioKey: 'audio.mp3' }),
  } as unknown as PlaybackSessionReadModel, {} as PlaybackSessionController);
  try {
    const token = createTtsPlaybackToken({ ...session, exp: session.expiresAt }, process.env.TTS_PLAYBACK_TOKEN_SECRET!);
    const url = `/v1/tts-playback/sessions/${session.sessionId}/audio?token=`;
    const origin = 'https://reader.example.test';
    const response = await app.inject({
      method: 'GET', url: url + token,
      headers: { origin, range: 'bytes=0-1' },
    });
    expect(response.statusCode).toBe(206);
    expect(response.headers['access-control-allow-origin']).toBe('*');
    expect(response.headers['accept-ranges']).toBe('bytes');
    expect(response.headers['content-range']).toMatch(/^bytes 0-1\/\d+$/);
    expect(response.headers['content-length']).toBe('2');
    expect(response.rawPayload).toEqual(Buffer.from([0xff, 0xfb]));
    expect(readObject).toHaveBeenCalledTimes(1);
    const full = await app.inject({ url: url + token, headers: { origin } });
    expect(full.statusCode).toBe(200);
    expect(full.headers['access-control-allow-origin']).toBe('*');
    const unauthorized = await app.inject({ url: url + 'invalid', headers: { origin } });
    expect(unauthorized.statusCode).toBe(403);
    expect(unauthorized.headers['access-control-allow-origin']).toBeUndefined();
  } finally {
    await app.close();
  }
});

test.each([['mp3', 'citation'], ['wav', 'citation'], ['mp3', 'ruby'], ['wav', 'ruby']] as const)('retired %s playback preserves %s silence and stops at speech gaps', async (format, omitted) => {
  const app = Fastify();
  const session = {
    sessionId: 'retired-session', userId: 'user', storageUserId: 'owner', documentId: 'doc',
    status: 'succeeded', stopReason: 'provider_retired', expiresAt: Date.now() + 60_000,
    generationStartOrdinal: 0, cursorOrdinal: 0, planObjectKey: 'plan.json',
    settingsJson: { ...(format === 'wav' ? { audioStorageFormat: 'wav' } : {}), nativeSpeed: 1, speechText: { citations: true } },
  };
  const readObject = vi.fn(async (key: string) => Uint8Array.from([key.endsWith('0') ? 11 : 22, 42]).buffer);
  registerPlaybackAudioRoutes({ app, storage: { readObject }, markActivity: vi.fn() } as never, {
    readSession: async () => session,
    readPlanSegments: async () => [0, 1, 2, 3].map(ordinal => ({ ordinal, ...(ordinal === 1 ? omitted === 'ruby' ? { text: 'reading', rubyOmittedRanges: [[0, 7]] } : { text: '[12]' } : { text: 'Hi.' }) })),
    readSegmentState: async (_: unknown, ordinal: number) => ordinal === 1 || ordinal === 2 ? { status: 'error', ordinal }
      : { status: 'completed', ordinal, audioKey: `audio/${ordinal}`, ...(format === 'wav' ? { audioFormat: 'wav' } : {}) },
  } as unknown as PlaybackSessionReadModel, { updateCursor: async () => undefined } as never);
  const token = createTtsPlaybackToken({ ...session, exp: session.expiresAt }, process.env.TTS_PLAYBACK_TOKEN_SECRET!);
  const url = `/v1/tts-playback/sessions/${session.sessionId}/audio?token=${token}`;
  try {
    if (format === 'wav') {
      expect((await app.inject({ url: url + '&fragmentOrdinal=0' })).rawPayload).toEqual(Buffer.from([11, 42]));
      const intentional = await app.inject({ url: url + '&fragmentOrdinal=1' });
      expect(intentional.statusCode).toBe(200); expect(readWaveSpeechAudio(intentional.rawPayload)).toBeTruthy();
      const gap = await app.inject({ url: url + '&fragmentOrdinal=2' });
      expect(gap.statusCode).toBe(409);
      expect(gap.json().error).toContain('OpenAI speech is retired');
      expect((await app.inject({ url: url + '&fragmentOrdinal=3' })).rawPayload).toEqual(Buffer.from([22, 42]));
    } else {
      const prefix = await app.inject({ url: url + '&fromOrdinal=0' });
      expect(prefix.statusCode).toBe(200);
      expect(prefix.rawPayload.subarray(0, 2)).toEqual(Buffer.from([11, 42]));
      expect(readObject.mock.calls.map(([key]) => key)).toEqual(['audio/0']);
      const seek = await app.inject({ url: url + '&fromOrdinal=3', headers: { range: 'bytes=0-1' } });
      expect(seek.statusCode).toBe(206);
      expect(seek.rawPayload).toEqual(Buffer.from([22, 42]));
    }
    expect(readObject.mock.calls.map(([key]) => key)).toEqual(['audio/0', 'audio/3']);
  } finally { await app.close(); }
});

test('stored JSON settings retain pause headroom in the same stream layout as object settings', async () => {
  const app = Fastify();
  const settings = { nativeSpeed: 1, providerType: 'custom-openai', voiceCustomization: { blockPauseMilliseconds: 2000 } };
  const session = {
    sessionId: 'pause-headroom', userId: 'user', storageUserId: 'user', documentId: 'doc',
    status: 'succeeded', expiresAt: Date.now() + 60_000, generationStartOrdinal: 0,
    cursorOrdinal: 0, planObjectKey: 'plan.json', settingsJson: settings as unknown,
  };
  registerPlaybackAudioRoutes({ app, storage: { readObject: async () => Uint8Array.from([0xff, 0xfb]).buffer },
    markActivity: vi.fn() } as never, {
    readSession: async () => session,
    readPlanSegments: async () => [{ ordinal: 0, text: 'Hi.' }],
    readSegmentState: async () => ({ status: 'completed', audioKey: 'audio.mp3' }),
  } as unknown as PlaybackSessionReadModel, {} as PlaybackSessionController);
  try {
    const token = createTtsPlaybackToken({ ...session, exp: session.expiresAt }, process.env.TTS_PLAYBACK_TOKEN_SECRET!);
    const totals: number[] = [];
    for (const value of [settings, JSON.stringify(settings)]) {
      session.settingsJson = value;
      const response = await app.inject({ method: 'GET',
        url: `/v1/tts-playback/sessions/${session.sessionId}/audio?token=${token}`, headers: { range: 'bytes=0-1' } });
      expect(response.statusCode).toBe(206);
      totals.push(Number(String(response.headers['content-range']).split('/')[1]));
    }
    expect(totals[0]).toBeGreaterThan(32_000);
    expect(totals[1]).toBe(totals[0]);
  } finally { await app.close(); }
});

test.each([0, 8000])('a direct start at ordinal %i needs no remote duration catalogue', async (fromOrdinal) => {
  const app = Fastify();
  const session = {
    sessionId: 'large-session', userId: 'user', storageUserId: 'user', documentId: 'doc',
    status: 'running', expiresAt: Date.now() + 60_000, generationStartOrdinal: fromOrdinal,
    cursorOrdinal: fromOrdinal, planObjectKey: 'plan.json', settingsJson: {},
  };
  const readSegmentIndexRows = vi.fn(async () => new Promise<never>(() => undefined));
  const readSegmentState = vi.fn(async (_session, ordinal) => ({
    status: 'completed', ordinal, audioKey: `audio/${ordinal}`, durationMs: 1000,
  }));
  const readObject = vi.fn(async () => Uint8Array.from([0xff, 0xfb, 0x90, 0x00]).buffer);
  registerPlaybackAudioRoutes({ app, storage: { readObject }, markActivity: vi.fn() } as never, {
    readSession: async () => session,
    readPlanSegments: async () => Array.from({ length: 10_000 }, (_, ordinal) => ({ ordinal, text: 'A cached sentence.' })),
    readSegmentIndexRows, readSegmentState,
  } as unknown as PlaybackSessionReadModel, { updateCursor: async () => undefined } as never);
  try {
    const token = createTtsPlaybackToken({ ...session, exp: session.expiresAt }, process.env.TTS_PLAYBACK_TOKEN_SECRET!);
    const response = await app.inject({
      method: 'GET', url: `/v1/tts-playback/sessions/${session.sessionId}/audio?token=${token}&fromOrdinal=${fromOrdinal}`,
      headers: { range: 'bytes=0-1' },
    });
    expect(response.statusCode).toBe(206);
    expect(response.rawPayload).toEqual(Buffer.from([0xff, 0xfb]));
    expect(readSegmentIndexRows).not.toHaveBeenCalled();
    expect(readSegmentState).toHaveBeenCalledExactlyOnceWith(session, fromOrdinal);
  } finally { await app.close(); }
});

test('locates a nonzero byte range using exact prefix durations in bounded reads', async () => {
  const app = Fastify();
  const session = {
    sessionId: 'prefix-session', userId: 'user', storageUserId: 'user', documentId: 'doc',
    status: 'running', expiresAt: Date.now() + 60_000, generationStartOrdinal: 0,
    cursorOrdinal: 0, planObjectKey: 'plan.json', settingsJson: {},
  };
  const readSegmentIndexRows = vi.fn(async (_session, window) => (
    Array.from({ length: window.limit }, (_, offset) => ({ ordinal: window.minOrdinal + offset, durationMs: 1000 }))
  ));
  const readSegmentState = vi.fn(async (_session, ordinal) => ({ status: 'completed', ordinal, audioKey: `audio/${ordinal}` }));
  registerPlaybackAudioRoutes({
    app, storage: { readObject: async (key: string) => Uint8Array.from([Number(key.split('/')[1]), 0xfa, 0xfb]).buffer },
    markActivity: vi.fn(),
  } as never, {
    readSession: async () => session,
    readPlanSegments: async () => Array.from({ length: 2234 }, (_, ordinal) => ({ ordinal, text: 'A long estimated sentence.' })),
    readSegmentIndexRows, readSegmentState,
  } as unknown as PlaybackSessionReadModel, { updateCursor: async () => undefined } as never);
  try {
    const token = createTtsPlaybackToken({ ...session, exp: session.expiresAt }, process.env.TTS_PLAYBACK_TOKEN_SECRET!);
    const response = await app.inject({
      method: 'GET', url: `/v1/tts-playback/sessions/${session.sessionId}/audio?token=${token}`,
      headers: { range: 'bytes=16000-16001' },
    });
    expect(response.statusCode).toBe(206);
    expect(response.rawPayload).toEqual(Buffer.from([1, 0xfa]));
    expect(readSegmentIndexRows).toHaveBeenCalledExactlyOnceWith(session, { minOrdinal: 0, limit: 32 });
    expect(readSegmentState).toHaveBeenCalledExactlyOnceWith(session, 1);
  } finally { await app.close(); }
});

test('serves real audio that runs longer than the text estimate without cutting it off', async () => {
  const app = Fastify();
  const session = {
    sessionId: 'slow-voice-session', userId: 'user', storageUserId: 'user', documentId: 'doc',
    status: 'succeeded', expiresAt: Date.now() + 60_000, generationStartOrdinal: 0,
    cursorOrdinal: 0, planObjectKey: 'plan.json', settingsJson: {},
  };
  // 'Hi.' estimates to ~9 frames (~3.8 KB); an expressive voice took 6 KB.
  const realAudio = Buffer.alloc(6000, 0xab);
  registerPlaybackAudioRoutes({
    app, storage: { readObject: async () => Uint8Array.from(realAudio).buffer }, markActivity: vi.fn(),
  } as unknown as ComputeWorkerRouteContext, {
    readSession: async () => session,
    readPlanSegments: async () => [{ ordinal: 0, text: 'Hi.' }],
    readSegmentState: async () => ({ status: 'completed', audioKey: 'audio.mp3' }),
  } as unknown as PlaybackSessionReadModel, {} as PlaybackSessionController);
  try {
    const token = createTtsPlaybackToken({ ...session, exp: session.expiresAt }, process.env.TTS_PLAYBACK_TOKEN_SECRET!);
    const response = await app.inject({
      method: 'GET', url: `/v1/tts-playback/sessions/${session.sessionId}/audio?token=${token}`,
    });
    expect(response.statusCode).toBe(200);
    expect(Number(response.headers['content-length'])).toBe(response.rawPayload.length);
    expect(response.rawPayload.subarray(0, realAudio.length)).toEqual(realAudio);
  } finally {
    await app.close();
  }
});
