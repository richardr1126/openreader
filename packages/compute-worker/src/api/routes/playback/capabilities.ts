import { assembleFlacPlaybackAudio, decodeAudiobookPcm, makeFlacPlaybackSilence } from '@openreader/tts/audio-format';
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

export function registerPlaybackCapabilitiesRoute({ app }: ComputeWorkerRouteContext): void {
  // The packaged FFmpeg binary is selected at boot. Probe the actual binary,
  // not its version number or the presence of a system FFmpeg on the app host.
  let probe: Promise<boolean> | undefined;
  app.get('/v1/tts-playback/capabilities', {
    schema: {
      security: [{ bearerAuth: [] }],
      response: {
        200: { type: 'object', required: ['flac'], properties: { flac: { type: 'boolean' } } },
      },
    },
  }, async (_, reply) => reply.header('Cache-Control', 'no-store').send({ flac: await (probe ??= probeFlacPlayback()) }));
}
