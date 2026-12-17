import { ComputeWorkerClient } from '@/lib/server/compute-worker/client';

export async function getNarrationStorageCapabilities(): Promise<{ flac: boolean; wav: boolean; opus: boolean }> {
  try {
    const capabilities = await new ComputeWorkerClient().getPlaybackCapabilities();
    return { flac: capabilities.flac === true, wav: capabilities.wav === true, opus: capabilities.opus === true };
  } catch {
    return { flac: false, wav: false, opus: false };
  }
}
