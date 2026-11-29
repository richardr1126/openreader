import { isNotFound, type ArtifactStorage } from '../infrastructure/storage';
import { ttsPlaybackExportArtifactScopePrefix } from '../storage/artifact-addressing';
import { deletePrefix, findExportArtifactPrefixesByMetadata, storageUserHash } from '../storage/prefix-cleanup';
import type { TtsPlaybackResetScope } from './storage';

export type TtsPlaybackCacheClearScope = TtsPlaybackResetScope & {
  namespace: string | null;
  readerType?: 'pdf' | 'epub' | 'html';
};

export type TtsPlaybackCacheClearResult = {
  deletedAudioObjects: number;
  deletedSidecarObjects: number;
  deletedPlanObjects: number;
  deletedExportObjects: number;
};

const PLAN_READ_BATCH = 8;

/**
 * Plan folders are keyed by document content, which other users can share, so
 * only this owner's plans are deleted. A plan written before plans recorded an
 * owner, or one that no longer parses, has no way to say whose it is and is
 * deleted as before.
 */
async function deleteOwnedPlans(storage: ArtifactStorage, planPrefix: string, storageUserId: string): Promise<number> {
  const keys = await storage.listPrefix(planPrefix);
  let deleted = 0;
  for (let index = 0; index < keys.length; index += PLAN_READ_BATCH) {
    await Promise.all(keys.slice(index, index + PLAN_READ_BATCH).map(async (key) => {
      let bytes: ArrayBuffer;
      try {
        bytes = await storage.readObject(key);
      } catch (error) {
        // A plan deleted since the listing is already gone. Any other read
        // failure fails the clear rather than guessing whose plan it is.
        if (isNotFound(error)) return;
        throw error;
      }
      let owner: unknown;
      try {
        owner = (JSON.parse(Buffer.from(bytes).toString('utf8')) as { storageUserId?: unknown }).storageUserId;
      } catch {
        owner = undefined; // An unreadable plan is unusable to every owner.
      }
      if (owner !== undefined && owner !== storageUserId) return;
      await storage.deleteObject(key);
      deleted += 1;
    }));
  }
  return deleted;
}

export async function clearTtsPlaybackArtifacts(input: {
  storage: ArtifactStorage;
  s3Prefix: string;
  scope: TtsPlaybackCacheClearScope;
}): Promise<TtsPlaybackCacheClearResult> {
  const { storage, s3Prefix, scope } = input;
  const version = typeof scope.documentVersion === 'number' && Number.isFinite(scope.documentVersion)
    ? Math.max(0, Math.floor(scope.documentVersion))
    : null;
  const settingsHash = scope.settingsHash?.trim() || null;
  if (settingsHash !== null && version === null) {
    throw new Error('A settings-scoped playback clear requires a document version');
  }
  const nsSegment = scope.namespace ? `ns/${scope.namespace}/` : '';
  const versionSegment = version === null ? '' : `${version}/`;
  const variantSegment = settingsHash === null ? versionSegment : `${versionSegment}${settingsHash}/`;
  const audioPrefix = `${s3Prefix}/tts_playback_segments_audio_v1/${nsSegment}users/${encodeURIComponent(scope.storageUserId)}/docs/${scope.documentId}/${variantSegment}`;
  const sidecarPrefix = `${s3Prefix}/tts_playback_segments_v1/users/${storageUserHash(scope.storageUserId)}/docs/${scope.documentId}/${variantSegment}`;
  // Plans are voice-independent and shared by every settings variant, so a
  // settings-scoped clear (reclaiming one unused variant) leaves them alone.
  const planPrefix = settingsHash !== null
    ? null
    : version === null
      ? `${s3Prefix}/tts_playback_plan_v1/${scope.documentId}/`
      : scope.readerType
        ? `${s3Prefix}/tts_playback_plan_v1/${scope.documentId}/${version}/${scope.readerType}/`
        : `${s3Prefix}/tts_playback_plan_v1/${scope.documentId}/${version}/`;

  const [deletedAudioObjects, deletedSidecarObjects, deletedPlanObjects] = await Promise.all([
    deletePrefix(storage, audioPrefix),
    deletePrefix(storage, sidecarPrefix),
    planPrefix === null ? 0 : deleteOwnedPlans(storage, planPrefix, scope.storageUserId),
  ]);

  // Export artifacts are user/document-scoped, so the whole scope prefix can
  // be dropped directly; only a version-bounded clear needs metadata reads.
  const exportScopePrefix = ttsPlaybackExportArtifactScopePrefix({
    storageUserId: scope.storageUserId,
    documentId: scope.documentId,
    prefix: s3Prefix,
  });
  let deletedExportObjects: number;
  if (version === null) {
    deletedExportObjects = await deletePrefix(storage, exportScopePrefix);
  } else {
    const exportPrefixes = await findExportArtifactPrefixesByMetadata({
      storage,
      exportRoot: exportScopePrefix,
      ownsMetadata: (metadata) => Number(metadata.documentVersion) === version
        && (settingsHash === null || metadata.settingsHash === settingsHash),
    });
    deletedExportObjects = (await Promise.all(
      exportPrefixes.map((prefix) => deletePrefix(storage, prefix)),
    )).reduce((total, count) => total + count, 0);
  }

  return { deletedAudioObjects, deletedSidecarObjects, deletedPlanObjects, deletedExportObjects };
}
