import { playbackOutlineKey, type OutlineEntry } from '../../../../../src/lib/shared/chapters';
import { isNotFound, type ArtifactStorage } from '../../infrastructure/storage';

/** A sidecar enriches released immutable plans without changing their identity. */
export async function readPlaybackOutline(storage: Pick<ArtifactStorage, 'readObject'>, planObjectKey: string): Promise<OutlineEntry[] | null> {
  try {
    const artifact = JSON.parse(Buffer.from(await storage.readObject(playbackOutlineKey(planObjectKey))).toString('utf8')) as { schemaVersion: number; outline: OutlineEntry[] };
    if (artifact.schemaVersion !== 1 || !Array.isArray(artifact.outline)) throw new Error('Invalid playback outline artifact');
    return artifact.outline;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}
