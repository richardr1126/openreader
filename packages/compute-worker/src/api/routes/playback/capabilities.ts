import { assembleFlacPlaybackAudio, assembleStandalonePlaybackAudio, decodeAudiobookPcm, makeFlacPlaybackSilence } from '@openreader/tts/audio-format';
import { pcmToWav } from '@openreader/tts/openrouter';
import type { ComputeWorkerRouteContext } from '../../route-context';

const NEGATIVE_PROBE_TTL_MS = 30_000;

function cacheCapabilityProbe(check: () => Promise<boolean>): () => Promise<boolean> {
  let cached: Promise<boolean> | undefined;
  let retryAt = 0;
  return () => {
    if (cached && Date.now() < retryAt) return cached;
    retryAt = Infinity;
    cached = check().then((supported) => {
      if (!supported) retryAt = Date.now() + NEGATIVE_PROBE_TTL_MS;
      return supported;
    });
    return cached;
  };
}

export async function probeFlacPlayback(signal = AbortSignal.timeout(5_000)): Promise<boolean> {
  try {
    const sample = Buffer.from(pcmToWav(new Uint8Array(480), 24000));
    const flac = await assembleFlacPlaybackAudio([sample, sample], 20, signal);
    await makeFlacPlaybackSilence(flac, 20, signal);
    return (await decodeAudiobookPcm(flac, signal)).length > 0;
  } catch {
    return false;
  }
}

export async function probeStandalonePlayback(
  format: 'wav' | 'opus', signal = AbortSignal.timeout(5_000),
): Promise<boolean> {
  try {
    const sample = Buffer.from(pcmToWav(new Uint8Array(480), 24000));
    const audio = await assembleStandalonePlaybackAudio([sample, sample], 20, format, signal);
    return (await decodeAudiobookPcm(audio, signal)).length > 0;
  } catch {
    return false;
  }
}

export function registerPlaybackCapabilitiesRoute({ app }: ComputeWorkerRouteContext): void {
  // The packaged FFmpeg binary is selected at boot. Probe the actual binary,
  // not its version number or the presence of a system FFmpeg on the app host.
  const flacProbe = cacheCapabilityProbe(probeFlacPlayback);
  const wavProbe = cacheCapabilityProbe(() => probeStandalonePlayback('wav'));
  const opusProbe = cacheCapabilityProbe(() => probeStandalonePlayback('opus'));
  app.get('/v1/tts-playback/capabilities', {
    schema: {
      security: [{ bearerAuth: [] }],
      response: {
        200: { type: 'object', required: ['flac'], properties: {
          flac: { type: 'boolean' }, wav: { type: 'boolean' }, opus: { type: 'boolean' },
        } },
      },
    },
  }, async (_, reply) => {
    const [flac, wav, opus] = await Promise.all([flacProbe(), wavProbe(), opusProbe()]);
    return reply.header('Cache-Control', 'no-store').send({ flac, wav, opus });
  });
}
