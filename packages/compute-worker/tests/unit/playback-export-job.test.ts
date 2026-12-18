import { beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getFFmpegPath } from '@openreader/tts/ffmpeg-bin';
import { AUDIOBOOK_PCM, decodeAudiobookPcm, MP3_FRAME_DURATION_MS, parseMp3FrameLengths } from '@openreader/tts/audio-format';

import type { ArtifactStorage } from '../../src/infrastructure/storage';
import { listMemoryChildPrefixes } from '../fixtures/memory-storage';
import { createTtsPlaybackExportHandler, deleteSupersededExportOutputs } from '../../src/jobs/playback/export-job';

const { getCbrSilenceSecond, pause } = vi.hoisted(() => {
  const frame = Buffer.alloc(417);
  Buffer.from([0xff, 0xfb, 0x90, 0xc4]).copy(frame);
  const pause = Buffer.concat(Array.from({ length: 40 }, () => frame));
  return { getCbrSilenceSecond: vi.fn(async () => pause), pause };
});

vi.mock('../../src/storage/audio-usage', () => ({ createDocumentAudioReporter: () => ({ measure: async () => undefined }) }));

vi.mock('@openreader/tts/audio-format', async (importOriginal) => ({
  ...await importOriginal<typeof import('@openreader/tts/audio-format')>(),
  getCbrSilenceSecond,
}));

class MemoryStorage implements ArtifactStorage {
  async putFile(key: string, path: string): Promise<void> {
    this.objects.set(key, await readFile(path));
  }
  readonly objects = new Map<string, Buffer>();
  readonly modifiedAt = new Map<string, number>();

  async listChildPrefixes(prefix: string, options?: { startAfter?: string; limit?: number }) {
    return listMemoryChildPrefixes(this.objects.keys(), prefix, options);
  }

  async readObject(key: string): Promise<ArrayBuffer> {
    const value = this.objects.get(key);
    if (!value) throw Object.assign(new Error('not found'), { name: 'NoSuchKey' });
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

const request = {
  artifactId: 'abcdef1234567890',
  sessionId: 'session',
  userId: 'user',
  storageUserId: 'storage-user',
  documentId: 'd'.repeat(64),
  documentVersion: 1,
  readerType: 'epub' as const,
  settingsHash: 'settings',
  settingsJson: {},
  planObjectKey: 'test/plan.json',
  format: 'mp3' as const,
  speed: 1,
};

function sidecar(ordinal: number, status: 'completed' | 'error', audioKey: string, audioFormat: 'mp3' | 'flac' | 'wav' | 'opus' = 'mp3') {
  return {
    schemaVersion: 1 as const,
    status,
    storageUserId: request.storageUserId,
    documentId: request.documentId,
    documentVersion: request.documentVersion,
    readerType: request.readerType,
    settingsHash: request.settingsHash,
    ordinal,
    segmentKey: null,
    textLength: 4,
    audioKey,
    audioFormat,
    durationMs: status === 'completed' ? 500 : null,
    alignment: null,
    error: status === 'error' ? { message: 'unspeakable' } : null,
    updatedAt: 1,
  };
}

describe('TTS playback export job', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  test('assembles partial narration with a short pause for terminal segment errors', async () => {
    const storage = new MemoryStorage();
    storage.objects.set(request.planObjectKey, Buffer.from(JSON.stringify({
      schemaVersion: 1,
      segments: [
        { ordinal: 0, text: 'One.', locator: { readerType: 'epub', spineIndex: 0 } },
        { ordinal: 1, text: 'Bad.', locator: { readerType: 'epub', spineIndex: 0 } },
        { ordinal: 2, text: 'Two.', locator: { readerType: 'epub', spineIndex: 1 } },
      ],
    })));
    storage.objects.set('audio/0', Buffer.from('one'));
    storage.objects.set('audio/2', Buffer.from('two'));
    const sidecars = new Map([
      [0, sidecar(0, 'completed', 'audio/0')],
      [1, sidecar(1, 'error', 'audio/1')],
      [2, sidecar(2, 'completed', 'audio/2')],
    ]);
    const onProgress = vi.fn();
    const run = createTtsPlaybackExportHandler({
      storage,
      playbackStorage: {
        sessions: { getSession: async () => ({
          sessionId: request.sessionId,
          storageUserId: request.storageUserId,
          documentId: request.documentId,
          status: 'succeeded',
          planObjectKey: request.planObjectKey,
        }) },
        artifacts: { getScopeEpoch: async () => 0, readSegmentMetadata: async ({ ordinal }: { ordinal: number }) => sidecars.get(ordinal) ?? null },
      },
      s3Prefix: 'test',
    } as never);

    const result = await run(request, 0, {
      onProgress, opId: 'export', operationKey: 'export', attempt: 1,
      signal: new AbortController().signal, assertActive: async () => {},
    });

    expect(result.artifact).toMatchObject({
      status: 'ready', generatedSegments: 2, skippedSegments: 1, plannedSegments: 3,
    });
    expect(storage.objects.get(result.artifact.objectKey)).toEqual(Buffer.concat([
      Buffer.from('one'), pause, Buffer.from('two'),
    ]));
    expect(onProgress).toHaveBeenNthCalledWith(1, expect.objectContaining({
      phase: 'assembling', completedSegments: 0, plannedSegments: 3,
    }));
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({
      completedSegments: 3, plannedSegments: 3, skippedSegments: 1,
    }));
  });

  test('does not publish a misleading all-silence audiobook', async () => {
    const storage = new MemoryStorage();
    storage.objects.set(request.planObjectKey, Buffer.from(JSON.stringify({
      schemaVersion: 1,
      segments: [{ ordinal: 0, text: 'Bad.', locator: null }],
    })));
    const run = createTtsPlaybackExportHandler({
      storage,
      playbackStorage: {
        sessions: { getSession: async () => ({
          sessionId: request.sessionId,
          storageUserId: request.storageUserId,
          documentId: request.documentId,
          status: 'succeeded',
          planObjectKey: request.planObjectKey,
        }) },
        artifacts: { getScopeEpoch: async () => 0, readSegmentMetadata: async () => sidecar(0, 'error', 'audio/0') },
      },
      s3Prefix: 'test',
    } as never);

    await expect(run(request, 0)).rejects.toThrow('could not generate any narratable audio');
    expect(getCbrSilenceSecond).not.toHaveBeenCalled();
  });

  function pdfPlanStorage(): MemoryStorage {
    const storage = new MemoryStorage();
    storage.objects.set(request.planObjectKey, Buffer.from(JSON.stringify({
      schemaVersion: 1,
      documentId: request.documentId, documentVersion: request.documentVersion, readerType: request.readerType,
      segments: [
        { ordinal: 0, text: 'One.', locator: { readerType: 'pdf', page: 1 } },
        { ordinal: 1, text: 'Two.', locator: { readerType: 'pdf', page: 1 } },
        { ordinal: 2, text: 'Three.', locator: { readerType: 'pdf', page: 2 } },
      ],
    })));
    storage.objects.set('audio/0', Buffer.from('one'));
    storage.objects.set('audio/1', Buffer.from('two'));
    return storage;
  }

  function handler(storage: MemoryStorage, sidecars: Map<number, ReturnType<typeof sidecar>>, status: string | null = 'succeeded') {
    return createTtsPlaybackExportHandler({
      storage,
      playbackStorage: {
        sessions: { getSession: async () => status === null ? null : ({
          sessionId: request.sessionId,
          storageUserId: request.storageUserId,
          documentId: request.documentId,
          status,
          planObjectKey: request.planObjectKey,
        }) },
        artifacts: { getScopeEpoch: async () => 0, readSegmentMetadata: async ({ ordinal }: { ordinal: number }) => sidecars.get(ordinal) ?? null },
      },
      s3Prefix: 'test',
    } as never);
  }

  test.each([[1, 1], [1.005, 1], [1.5, 1.5]])('writes M4B chapter markers from assembled frame durations at %sx', async (speed, encodedSpeed) => {
    const original = await vi.importActual<typeof import('@openreader/tts/audio-format')>('@openreader/tts/audio-format');
    const audio = await original.getCbrSilenceSecond();
    getCbrSilenceSecond.mockResolvedValueOnce(Buffer.from(audio));
    const storage = pdfPlanStorage();
    storage.objects.set('audio/0', audio);
    storage.objects.set('audio/2', audio);
    const result = await handler(storage, new Map([
      [0, sidecar(0, 'completed', 'audio/0')],
      [1, sidecar(1, 'error', 'audio/1')],
      [2, sidecar(2, 'completed', 'audio/2')],
    ]))({ ...request, speed, format: 'm4b' }, 0);
    const dir = await mkdtemp(join(tmpdir(), 'openreader-chapter-time-'));
    try {
      const file = join(dir, 'test.m4b');
      await writeFile(file, storage.objects.get(result.artifact.objectKey)!);
      const resultMeta = spawnSync(getFFmpegPath(), [
        '-v', 'error', '-i', file, '-f', 'ffmetadata', 'pipe:1',
      ], { encoding: 'utf8' });
      expect(resultMeta.status, resultMeta.stderr).toBe(0);
      const starts = [...resultMeta.stdout.matchAll(/^START=(\d+)$/gm)].map((match) => Number(match[1]));
      const chapterTwo = Math.floor(2 * parseMp3FrameLengths(audio).length * MP3_FRAME_DURATION_MS / encodedSpeed);
      expect(starts).toEqual([0, chapterTwo]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test.each([
    ['flac', 'flac', 1], ['flac', 'flac', 1.5],
    ['wav', 'pcm_s24le', 1], ['wav', 'pcm_s24le', 1.5],
    ['opus', 'libopus', 1], ['opus', 'libopus', 1.5],
  ] as const)('exports mixed %s (%s) and MP3 with accurate chapter markers at %sx', async (format, encoder, speed) => {
    const original = await vi.importActual<typeof import('@openreader/tts/audio-format')>('@openreader/tts/audio-format');
    const dir = await mkdtemp(join(tmpdir(), 'openreader-mixed-export-'));
    try {
      const sourceKey = `audio/0.${format}`;
      const sourcePath = join(dir, `first.${format}`);
      const fixture = spawnSync(getFFmpegPath(), ['-v', 'error', '-f', 'lavfi', '-i',
        'sine=frequency=660:sample_rate=24000:duration=0.25', '-c:a', encoder, sourcePath]);
      expect(fixture.status, fixture.stderr.toString()).toBe(0);
      const audio = await readFile(sourcePath);
      const storage = pdfPlanStorage();
      storage.objects.set(sourceKey, audio);
      storage.objects.set('audio/2', await original.getCbrSilenceSecond());
      const result = await handler(storage, new Map([
        [0, sidecar(0, 'completed', sourceKey, format)],
        [1, sidecar(1, 'error', 'audio/1')],
        [2, sidecar(2, 'completed', 'audio/2')],
      ]))({ ...request, speed, format: 'm4b' }, 0);
      const path = join(dir, 'book.m4b');
      await writeFile(path, storage.objects.get(result.artifact.objectKey)!);
      const metadata = spawnSync(getFFmpegPath(), ['-v', 'error', '-i', path, '-f', 'ffmetadata', 'pipe:1'], { encoding: 'utf8' });
      expect(metadata.status, metadata.stderr).toBe(0);
      const starts = [...metadata.stdout.matchAll(/^START=(\d+)$/gm)].map((match) => Number(match[1]));
      const pcm = await decodeAudiobookPcm(audio);
      const firstMs = pcm.length * 1000 / (AUDIOBOOK_PCM.channels * AUDIOBOOK_PCM.bytesPerSample * AUDIOBOOK_PCM.sampleRate);
      expect(starts).toEqual([0, Math.floor((firstMs + 1000) / speed)]);
      expect(result.artifact).toMatchObject({ generatedSegments: 2, skippedSegments: 1 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('exports one settled chapter while later chapters are still generating', async () => {
    const storage = pdfPlanStorage();
    const run = handler(storage, new Map([
      [0, sidecar(0, 'completed', 'audio/0')],
      [1, sidecar(1, 'completed', 'audio/1')],
    ]), 'running');

    const result = await run({ ...request, chapterIndex: 0 }, 0);

    expect(result.artifact).toMatchObject({
      chapterIndex: 0,
      generatedSegments: 2,
      skippedSegments: 0,
      plannedSegments: 2,
      dispositionFilename: 'openreader-dddddddddddd-chapter-001.mp3',
    });
    expect(storage.objects.get(result.artifact.objectKey)?.toString()).toBe('onetwo');
    await expect(run(request, 0)).rejects.toThrow('session is not complete: running');
  });

  test('exports cached audio without a transient export session, preserving segment buffers', async () => {
    const storage = pdfPlanStorage();
    const sidecars = new Map([
      [0, sidecar(0, 'completed', 'audio/0')], [1, sidecar(1, 'completed', 'audio/1')],
    ]);
    const run = handler(storage, sidecars, null);
    await expect(run(request, 0)).rejects.toThrow('segment 2 is not durably settled');
    storage.objects.set('audio/2', Buffer.from('three-with-its-added-pause'));
    sidecars.set(2, sidecar(2, 'completed', 'audio/2'));
    const result = await run(request, 0);
    expect(result.artifact).toMatchObject({ status: 'ready', generatedSegments: 3, skippedSegments: 0 });
    expect(storage.objects.get(result.artifact.objectKey)?.toString()).toBe('onetwothree-with-its-added-pause');
  });

  test('validates immutable plan scope when no session can establish it', async () => {
    const storage = pdfPlanStorage();
    const run = handler(storage, new Map(), null);
    await expect(run({ ...request, documentId: 'e'.repeat(64) }, 0)).rejects.toThrow('plan scope mismatch');
    await expect(run({ ...request, documentVersion: 2 }, 0)).rejects.toThrow('plan scope mismatch');
    await expect(run({ ...request, readerType: 'html' }, 0)).rejects.toThrow('plan scope mismatch');
  });

  test('rebuilds a ready artifact once retried segments change the settled counts', async () => {
    const storage = pdfPlanStorage();
    const sidecars = new Map([
      [0, sidecar(0, 'completed', 'audio/0')],
      [1, sidecar(1, 'error', 'audio/1')],
    ]);
    const run = handler(storage, sidecars);
    const first = await run({ ...request, chapterIndex: 0 }, 0);
    expect(first.artifact.skippedSegments).toBe(1);

    const reused = await run({ ...request, chapterIndex: 0 }, 0);
    expect(reused.artifact.createdAt).toBe(first.artifact.createdAt);

    sidecars.set(1, sidecar(1, 'completed', 'audio/1'));
    const rebuilt = await run({ ...request, chapterIndex: 0 }, 0);
    expect(rebuilt.artifact).toMatchObject({ generatedSegments: 2, skippedSegments: 0 });
    expect(storage.objects.get(rebuilt.artifact.objectKey)?.toString()).toBe('onetwo');
  });

  test('rebuilds a missing final file from settled cached sources', async () => {
    const storage = pdfPlanStorage();
    const run = handler(storage, new Map([
      [0, sidecar(0, 'completed', 'audio/0')], [1, sidecar(1, 'completed', 'audio/1')],
    ]));
    const first = await run({ ...request, chapterIndex: 0 }, 0);
    storage.objects.delete(first.artifact.objectKey);
    const rebuilt = await run({ ...request, chapterIndex: 0 }, 0);
    expect(storage.objects.get(rebuilt.artifact.objectKey)?.toString()).toBe('onetwo');
    expect(rebuilt.artifact.objectKey).not.toBe(first.artifact.objectKey);
  });

  test('keeps source downloads bounded and output ordered when reads complete out of order', async () => {
    const storage = new MemoryStorage();
    const segments = Array.from({ length: 40 }, (_, ordinal) => ({ ordinal, text: 'Audio.', locator: { readerType: 'pdf', page: 1 } }));
    storage.objects.set(request.planObjectKey, Buffer.from(JSON.stringify({ schemaVersion: 1, segments })));
    const sidecars = new Map(segments.map(({ ordinal }) => [ordinal, sidecar(ordinal, 'completed', `audio/${ordinal}`)]));
    for (const { ordinal } of segments) storage.objects.set(`audio/${ordinal}`, Buffer.from(`${ordinal},`));
    const readObject = storage.readObject.bind(storage);
    let active = 0;
    let maximum = 0;
    storage.readObject = async (key) => {
      if (!key.startsWith('audio/')) return readObject(key);
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, Number(key.slice(6)) % 4 === 0 ? 5 : 0));
      try { return await readObject(key); } finally { active -= 1; }
    };
    const putFile = vi.spyOn(storage, 'putFile');
    const result = await handler(storage, sidecars)(request, 0);
    expect(maximum).toBeGreaterThan(1);
    expect(maximum).toBeLessThanOrEqual(4);
    expect(storage.objects.get(result.artifact.objectKey)?.toString()).toBe(segments.map(({ ordinal }) => `${ordinal},`).join(''));
    expect(putFile).toHaveBeenCalledOnce();
    const { stat } = await import('node:fs/promises');
    await expect(stat(putFile.mock.calls[0][1])).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('surfaces temporary artifact reads instead of treating them as missing', async () => {
    const storage = pdfPlanStorage();
    const readObject = storage.readObject.bind(storage);
    storage.readObject = async (key) => {
      if (key.endsWith('metadata.json')) throw new Error('object storage unavailable');
      return readObject(key);
    };
    const putFile = vi.spyOn(storage, 'putFile');
    const run = handler(storage, new Map([
      [0, sidecar(0, 'completed', 'audio/0')], [1, sidecar(1, 'completed', 'audio/1')],
    ]));
    await expect(run({ ...request, chapterIndex: 0 }, 0)).rejects.toThrow('object storage unavailable');
    expect(putFile).not.toHaveBeenCalled();
  });

  test('discards its own uploaded file when cleanup invalidates the source', async () => {
    const storage = pdfPlanStorage();
    let epoch = 0;
    let uploadedKey: string | null = null;
    const putFile = storage.putFile.bind(storage);
    storage.putFile = async (key, path) => {
      await putFile(key, path);
      uploadedKey = key;
      epoch += 1;
    };
    const run = createTtsPlaybackExportHandler({
      storage, s3Prefix: 'test', playbackStorage: {
        sessions: { getSession: async () => ({ ...request, status: 'succeeded' }) },
        artifacts: { getScopeEpoch: async () => epoch,
          readSegmentMetadata: async ({ ordinal }: { ordinal: number }) => sidecar(ordinal, 'completed', `audio/${ordinal}`) },
      },
    } as never);
    await expect(run({ ...request, chapterIndex: 0 }, 0)).rejects.toThrow('sources were cleared');
    expect(uploadedKey).not.toBeNull();
    expect(storage.objects.has(uploadedKey!)).toBe(false);
    expect([...storage.objects.keys()].some((key) => key.endsWith('metadata.json'))).toBe(false);
  });

  test.each([false, true])('rechecks the source after adopting its committed upload (cache cleared: %s)', async (cleared) => {
    const storage = pdfPlanStorage();
    let epoch = 0;
    let publishedObject: string | undefined;
    const putObject = storage.putObject.bind(storage);
    storage.putObject = async (key, body) => {
      await putObject(key, body);
      if (key.endsWith('metadata.json')) {
        publishedObject = JSON.parse(Buffer.from(body).toString()).objectKey;
        if (cleared) epoch += 1;
        throw Object.assign(new Error('write already committed'), { name: 'PreconditionFailed' });
      }
    };
    const run = createTtsPlaybackExportHandler({
      storage, s3Prefix: 'test', playbackStorage: {
        sessions: { getSession: async () => ({ ...request, status: 'succeeded' }) },
        artifacts: { getScopeEpoch: async () => epoch,
          readSegmentMetadata: async ({ ordinal }: { ordinal: number }) => sidecar(ordinal, 'completed', `audio/${ordinal}`) },
      },
    } as never);
    const result = run({ ...request, chapterIndex: 0 }, 0);
    if (cleared) await expect(result).rejects.toThrow('sources were cleared');
    else await expect(result).resolves.toMatchObject({ artifact: { status: 'ready' } });
    expect(publishedObject).toBeDefined();
    expect(storage.objects.has(publishedObject!)).toBe(!cleared);
  });

  test('refuses a whole-book export from a usage-limited run', async () => {
    const storage = pdfPlanStorage();
    const run = createTtsPlaybackExportHandler({
      storage,
      playbackStorage: {
        sessions: { getSession: async () => ({
          sessionId: request.sessionId,
          storageUserId: request.storageUserId,
          documentId: request.documentId,
          status: 'succeeded',
          stopReason: 'usage_limit',
          planObjectKey: request.planObjectKey,
        }) },
        artifacts: { readSegmentMetadata: async () => null },
      },
      s3Prefix: 'test',
    } as never);

    await expect(run(request, 0)).rejects.toThrow('session is not complete: usage_limit');
  });
});

describe('deleteSupersededExportOutputs', () => {
  test('removes the previous and crashed build outputs but keeps a concurrent build', async () => {
    const storage = new MemoryStorage();
    const dir = 'p/tts_playback_exports_v1/users/u/docs/d/abc/';
    const now = Date.now();
    for (const [name, modifiedAt] of [
      ['artifact-new.mp3', now],
      ['artifact-previous.mp3', now - 60_000],
      ['artifact-crashed.mp3', now - 60 * 60_000],
      ['artifact-concurrent.mp3', now - 60_000],
      ['metadata.json', now - 60 * 60_000],
    ] as const) {
      storage.objects.set(`${dir}${name}`, Buffer.from(name));
      storage.modifiedAt.set(`${dir}${name}`, modifiedAt);
    }

    const deleted = await deleteSupersededExportOutputs({
      storage,
      objectKey: `${dir}artifact-new.mp3`,
      previousObjectKey: `${dir}artifact-previous.mp3`,
      buildStartedAt: now,
    });

    expect(deleted).toBe(2);
    expect([...storage.objects.keys()].sort()).toEqual([
      `${dir}artifact-concurrent.mp3`,
      `${dir}artifact-new.mp3`,
      `${dir}metadata.json`,
    ]);
  });
});
