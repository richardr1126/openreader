import { ComputeWorkerClient } from '@/lib/server/compute-worker/client';

export async function supportsFlacStorage(): Promise<boolean> {
  try {
    return (await new ComputeWorkerClient().getPlaybackCapabilities()).flac === true;
  } catch {
    return false;
  }
}
