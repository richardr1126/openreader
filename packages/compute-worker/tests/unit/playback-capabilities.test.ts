import Fastify from 'fastify';
import { afterEach, expect, test, vi } from 'vitest';
import { registerPlaybackCapabilitiesRoute } from '../../src/api/routes/playback/capabilities';

const { assembleFlac, assembleStandalone } = vi.hoisted(() => ({
  assembleFlac: vi.fn(),
  assembleStandalone: vi.fn(),
}));

vi.mock('@openreader/tts/audio-format', () => ({
  assembleFlacPlaybackAudio: assembleFlac,
  assembleStandalonePlaybackAudio: assembleStandalone,
  decodeAudiobookPcm: async () => Buffer.from([1]),
  makeFlacPlaybackSilence: async () => Buffer.from([1]),
}));

afterEach(() => vi.useRealTimers());

test('shares concurrent probes and retries only unavailable formats after the negative TTL', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(60_000);
  let failFirst!: () => void;
  const initiallyUnavailable = new Promise<Buffer>((_, reject) => {
    failFirst = () => reject(new Error('Temporary FFmpeg spawn failure'));
  });
  assembleFlac.mockImplementationOnce(() => initiallyUnavailable).mockResolvedValue(Buffer.from([1]));
  assembleStandalone.mockResolvedValue(Buffer.from([1]));

  const app = Fastify();
  registerPlaybackCapabilitiesRoute({ app } as never);
  const probe = () => app.inject({ url: '/v1/tts-playback/capabilities' });
  try {
    const first = probe();
    const simultaneous = probe();
    await vi.waitFor(() => expect(assembleFlac).toHaveBeenCalledTimes(1));
    failFirst();
    const response = await first;
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ flac: false, wav: true, opus: true });
    expect((await simultaneous).json()).toEqual(response.json());
    const checkedAt = Date.now();
    vi.setSystemTime(checkedAt + 10_000);
    expect((await probe()).json()).toEqual(response.json());
    expect(assembleFlac).toHaveBeenCalledTimes(1);
    vi.setSystemTime(checkedAt + 30_000);
    expect((await probe()).json()).toEqual({ flac: true, wav: true, opus: true });
    expect(assembleFlac).toHaveBeenCalledTimes(2);
    expect(assembleStandalone).toHaveBeenCalledTimes(2);
  } finally {
    failFirst();
    await app.close();
  }
});
