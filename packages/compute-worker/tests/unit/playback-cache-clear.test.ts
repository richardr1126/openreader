import { describe, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { clearTtsPlaybackArtifacts } from '../../src/playback/cache-clear';
import type { ArtifactStorage } from '../../src/infrastructure/storage';
import { listMemoryChildPrefixes } from '../fixtures/memory-storage';

class MemoryStorage implements ArtifactStorage {
  async putFile(): Promise<void> { throw new Error('not implemented'); }
  readonly objects = new Map<string, Buffer>();
  readonly modifiedAt = new Map<string, number>();

  async listChildPrefixes(prefix: string, options?: { startAfter?: string; limit?: number }) {
    return listMemoryChildPrefixes(this.objects.keys(), prefix, options);
  }

  async readObject(key: string): Promise<ArrayBuffer> {
    const value = this.objects.get(key);
    if (!value) throw new Error('not found');
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }

  async objectExists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async listPrefix(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix));
  }

  async *listPrefixPages(prefix: string) {
    yield [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, size: value.byteLength, lastModifiedMs: this.modifiedAt.get(key) ?? 0 }));
  }

  async putObject(key: string, body: Buffer | Uint8Array): Promise<void> {
    this.objects.set(key, Buffer.from(body));
  }

  async putParsedPdf(): Promise<string> {
    throw new Error('not implemented');
  }
}

describe('playback cache clear', () => {
  test('deletes only the requested playback scope and matching export artifacts', async () => {
    const storage = new MemoryStorage();
    const prefix = 'openreader-test';
    const documentId = 'a'.repeat(64);
    const foreignDocumentId = 'b'.repeat(64);
    const userHash = createHash('sha256').update('user-1').digest('hex');
    await storage.putObject(`${prefix}/tts_playback_segments_audio_v1/users/user-1/docs/${documentId}/3/settings/audio.mp3`, Buffer.from('audio'));
    await storage.putObject(`${prefix}/tts_playback_segments_v1/users/${userHash}/docs/${documentId}/3/settings/segments/0.json`, Buffer.from('{}'));
    await storage.putObject(`${prefix}/tts_playback_plan_v1/${documentId}/3/pdf/plan.json`, Buffer.from('{}'));
    const exportScope = `${prefix}/tts_playback_exports_v1/users/user-1/docs/${documentId}`;
    await storage.putObject(`${exportScope}/export-a/metadata.json`, Buffer.from(JSON.stringify({
      storageUserId: 'user-1', documentId, documentVersion: 3,
    })));
    await storage.putObject(`${exportScope}/export-a/artifact.mp3`, Buffer.from('export'));
    await storage.putObject(`${exportScope}/export-old/metadata.json`, Buffer.from(JSON.stringify({
      storageUserId: 'user-1', documentId, documentVersion: 2,
    })));
    await storage.putObject(`${prefix}/tts_playback_exports_v1/users/user-1/docs/${foreignDocumentId}/export-b/metadata.json`, Buffer.from(JSON.stringify({
      storageUserId: 'user-1', documentId: foreignDocumentId, documentVersion: 3,
    })));

    const result = await clearTtsPlaybackArtifacts({
      storage,
      s3Prefix: prefix,
      scope: { storageUserId: 'user-1', documentId, documentVersion: 3, readerType: 'pdf', namespace: null },
    });

    expect(result).toEqual({
      deletedAudioObjects: 1,
      deletedSidecarObjects: 1,
      deletedPlanObjects: 1,
      deletedExportObjects: 2,
    });
    expect(storage.objects.has(`${exportScope}/export-a/artifact.mp3`)).toBe(false);
    expect(storage.objects.has(`${exportScope}/export-old/metadata.json`)).toBe(true);
    expect(storage.objects.has(`${prefix}/tts_playback_exports_v1/users/user-1/docs/${foreignDocumentId}/export-b/metadata.json`)).toBe(true);
  });

  test('clearing one owner keeps another owner\'s plan for the same content', async () => {
    const storage = new MemoryStorage();
    const prefix = 'openreader-test';
    const documentId = 'a'.repeat(64);
    const planRoot = `${prefix}/tts_playback_plan_v1/${documentId}/3/pdf`;
    await storage.putObject(`${planRoot}/mine.json`, Buffer.from(JSON.stringify({ storageUserId: 'user-1' })));
    await storage.putObject(`${planRoot}/theirs.json`, Buffer.from(JSON.stringify({ storageUserId: 'user-2' })));
    await storage.putObject(`${planRoot}/mine.json.outline.json`, Buffer.from(JSON.stringify({ storageUserId: 'user-1', schemaVersion: 1, outline: [] })));
    await storage.putObject(`${planRoot}/theirs.json.outline.json`, Buffer.from(JSON.stringify({ storageUserId: 'user-2', schemaVersion: 1, outline: [] })));
    await storage.putObject(`${planRoot}/ownerless.json`, Buffer.from('{}'));

    const result = await clearTtsPlaybackArtifacts({
      storage,
      s3Prefix: prefix,
      scope: { storageUserId: 'user-1', documentId, documentVersion: 3, readerType: 'pdf', namespace: null },
    });

    expect(result.deletedPlanObjects).toBe(3);
    expect([...storage.objects.keys()]).toEqual([`${planRoot}/theirs.json`, `${planRoot}/theirs.json.outline.json`]);
  });

  test('a plan that cannot be read fails the clear and is kept', async () => {
    const storage = new MemoryStorage();
    const prefix = 'openreader-test';
    const documentId = 'a'.repeat(64);
    const planKey = `${prefix}/tts_playback_plan_v1/${documentId}/3/pdf/theirs.json`;
    await storage.putObject(planKey, Buffer.from(JSON.stringify({ storageUserId: 'user-2' })));
    storage.readObject = async () => { throw new Error('storage unavailable'); };

    await expect(clearTtsPlaybackArtifacts({
      storage,
      s3Prefix: prefix,
      scope: { storageUserId: 'user-1', documentId, documentVersion: 3, readerType: 'pdf', namespace: null },
    })).rejects.toThrow('storage unavailable');
    expect(storage.objects.has(planKey)).toBe(true);
  });

  test('a settings-scoped clear deletes only that variant and keeps the shared plan', async () => {
    const storage = new MemoryStorage();
    const prefix = 'openreader-test';
    const documentId = 'a'.repeat(64);
    const userHash = createHash('sha256').update('user-1').digest('hex');
    const audioRoot = `${prefix}/tts_playback_segments_audio_v1/users/user-1/docs/${documentId}/3`;
    const sidecarRoot = `${prefix}/tts_playback_segments_v1/users/${userHash}/docs/${documentId}/3`;
    await storage.putObject(`${audioRoot}/unused/audio.mp3`, Buffer.from('a'));
    await storage.putObject(`${audioRoot}/current/audio.mp3`, Buffer.from('a'));
    await storage.putObject(`${sidecarRoot}/unused/segments/0.json`, Buffer.from('{}'));
    await storage.putObject(`${sidecarRoot}/current/segments/0.json`, Buffer.from('{}'));
    await storage.putObject(`${prefix}/tts_playback_plan_v1/${documentId}/3/pdf/plan.json`, Buffer.from('{}'));
    const exportScope = `${prefix}/tts_playback_exports_v1/users/user-1/docs/${documentId}`;
    await storage.putObject(`${exportScope}/unused-export/metadata.json`, Buffer.from(JSON.stringify({
      documentVersion: 3, settingsHash: 'unused',
    })));
    await storage.putObject(`${exportScope}/current-export/metadata.json`, Buffer.from(JSON.stringify({
      documentVersion: 3, settingsHash: 'current',
    })));

    const result = await clearTtsPlaybackArtifacts({
      storage,
      s3Prefix: prefix,
      scope: { storageUserId: 'user-1', documentId, documentVersion: 3, settingsHash: 'unused', namespace: null },
    });

    expect(result).toEqual({
      deletedAudioObjects: 1,
      deletedSidecarObjects: 1,
      deletedPlanObjects: 0,
      deletedExportObjects: 1,
    });
    expect([...storage.objects.keys()].sort()).toEqual([
      `${audioRoot}/current/audio.mp3`,
      `${exportScope}/current-export/metadata.json`,
      `${prefix}/tts_playback_plan_v1/${documentId}/3/pdf/plan.json`,
      `${sidecarRoot}/current/segments/0.json`,
    ].sort());
  });

  test('rejects a settings-scoped clear without a document version', async () => {
    await expect(clearTtsPlaybackArtifacts({
      storage: new MemoryStorage(),
      s3Prefix: 'openreader-test',
      scope: { storageUserId: 'user-1', documentId: 'a'.repeat(64), settingsHash: 'unused', namespace: null },
    })).rejects.toThrow('requires a document version');
  });
});
