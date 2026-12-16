import { assembleFlacPlaybackAudio, assembleStandalonePlaybackAudio, decodeAudiobookPcm, makeFlacPlaybackSilence } from '@openreader/tts/audio-format';
import { pcmToWav } from '@openreader/tts/openrouter';
import type { ComputeWorkerRouteContext } from '../../route-context';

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
  let probe: Promise<{ flac: boolean; wav: boolean; opus: boolean }> | undefined;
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
    probe ??= Promise.all([probeFlacPlayback(), probeStandalonePlayback('wav'), probeStandalonePlayback('opus')])
      .then(([flac, wav, opus]) => ({ flac, wav, opus }));
    return reply.header('Cache-Control', 'no-store').send(await probe);
  });
}
