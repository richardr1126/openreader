import { beforeEach, describe, expect, test, vi } from 'vitest';
import { cloneComputeLimitPolicyDocument } from '@openreader/runtime-config/compute-limits';
import type { WorkerGenerationSettings } from '@openreader/runtime-config/compute-limit-broker';
import { fetchComputeLimitPolicy } from '../../src/jobs/compute-limit-policy-broker';
import type { TtsPlaybackSegmentMetadata, TtsPlaybackStorage } from '../../src/playback/storage';
import { ProviderCapacityWaitTimeoutError } from '../../src/jobs/provider-capacity';

const mocks = vi.hoisted(() => ({
  generateTTSBuffer: vi.fn<(request?: unknown, signal?: AbortSignal, generation?: WorkerGenerationSettings) => Promise<Buffer>>(),
}));

vi.mock('@openreader/tts/generate', () => ({
  generateTimedTTS: async (...args: Parameters<typeof mocks.generateTTSBuffer>) => ({ audio: await mocks.generateTTSBuffer(...args) }),
}));

vi.mock('@openreader/tts/segments', async (importOriginal) => ({
  ...await importOriginal<typeof import('@openreader/tts/segments')>(),
  probeAudioDurationMsFromBuffer: vi.fn(async () => 1_000),
}));

vi.mock('../../src/inference/runtime', () => ({
  runWhisperAlignmentFromAudioBuffer: vi.fn(async () => ({ alignments: [] })),
}));

vi.mock('../../src/jobs/tts-credential-broker', () => ({
  resolveTtsCredentialsFromBroker: vi.fn(async () => ({
    providerRef: 'local-kokoro',
    providerType: 'custom-openai',
    apiKey: 'not-required',
    baseUrl: 'http://127.0.0.1:8880/v1',
    defaultModel: 'kokoro',
    defaultInstructions: null,
  })),
}));

function errorSidecar(): TtsPlaybackSegmentMetadata {
  return {
    schemaVersion: 1,
    status: 'error',
    storageUserId: 'user-1',
    documentId: 'document-1',
    documentVersion: 1,
    readerType: 'html',
    settingsHash: 'settings-1',
    ordinal: 0,
    segmentKey: 'segment-0',
    textLength: 10,
    audioKey: 'audio-key',
    audioFormat: 'mp3',
    durationMs: null,
    alignment: null,
    error: { message: 'fetch failed' },
    updatedAt: 1,
  };
}

async function generate(input: {
  sidecar: TtsPlaybackSegmentMetadata | null;
  retryErroredSegments?: boolean;
  generation?: WorkerGenerationSettings;
  acquireProviderCapacity?: () => Promise<() => Promise<void>>;
  text?: string;
  sourceTexts?: string[];
  ordinal?: number;
  speechText?: { citations: boolean; brackets: 'off' | 'both' };
  count?: number;
  texts?: string[];
  onSidecar?: (metadata: TtsPlaybackSegmentMetadata) => void;
  onOwnershipRead?: (metadata: TtsPlaybackSegmentMetadata | null) => TtsPlaybackSegmentMetadata | null;
}) {
  let sidecar = input.sidecar;
  // Later segments of a multi-segment run keep their own records.
  const others = new Map<number, TtsPlaybackSegmentMetadata>();
  const first = input.ordinal ?? 0;
  const playbackStorage = {
    artifacts: {
      readSegmentMetadata: vi.fn(async ({ ordinal }: { ordinal: number }, options?: { strict?: boolean }) => {
        const current = ordinal === first ? sidecar : others.get(ordinal) ?? null;
        return options?.strict && input.onOwnershipRead ? input.onOwnershipRead(current) : current;
      }),
      putSegmentMetadata: vi.fn(async (metadata: TtsPlaybackSegmentMetadata) => {
        input.onSidecar?.(metadata);
        if (metadata.ordinal === first) sidecar = metadata;
        else others.set(metadata.ordinal, metadata);
        return 'sidecar-key';
      }),
      getScopeEpoch: vi.fn(async () => 0),
    },
  } as unknown as TtsPlaybackStorage;
  const onSegmentCompleted = vi.fn(async () => undefined);
  const onSegmentErrored = vi.fn(async () => undefined);
  const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
  await generateExplicitTtsPlaybackSegments({
    request: {
      sessionId: 'session-1',
      userId: 'user-1',
      storageUserId: 'user-1',
      documentId: 'document-1',
      documentVersion: 1,
      readerType: 'html',
      settingsHash: 'settings-1',
      settingsJson: {
        providerRef: 'local-kokoro',
        providerType: 'custom-openai',
        ttsModel: 'kokoro',
        voice: 'af_heart',
        nativeSpeed: 1,
        ttsInstructions: '',
        language: 'en',
        speechText: input.speechText,
      },
      planning: {},
      planObjectKey: 'plan-key',
      generationExtent: 'document',
    },
    sessionInstanceId: 'instance-1',
    s3Prefix: 'openreader',
    segments: Array.from({ length: input.count ?? 1 }, (_, index) => ({
      ordinal: (input.ordinal ?? 0) + index,
      segmentKey: `segment-${index}`,
      text: input.texts?.[index] ?? input.text ?? 'Retry this.',
      locator: { readerType: 'html', location: '1' },
    })),
    sourceSegments: input.sourceTexts?.map((text, ordinal) => ({ ordinal, segmentKey: `source-${ordinal}`, text,
      locator: { readerType: 'html', location: '1' } })),
    putAudioObject: vi.fn(async () => undefined),
    audioObjectExists: vi.fn(async () => false),
    playbackStorage,
    synthesisTimeoutMs: input.generation?.ttsUpstreamTimeoutMs ?? 30_000,
    generationSettings: input.generation,
    retryErroredSegments: input.retryErroredSegments,
    ...(input.acquireProviderCapacity ? { acquireProviderCapacity: input.acquireProviderCapacity } : {}),
    onSegmentCompleted,
    onSegmentErrored,
  });
  return { sidecar: () => sidecar, onSegmentCompleted, onSegmentErrored };
}

describe('playback segment retries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.generateTTSBuffer.mockResolvedValue(Buffer.from('mp3'));
  });

  test('renews ownership while waiting for capacity beyond the original lease', async () => {
    const writes: TtsPlaybackSegmentMetadata[] = [];
    let giveCapacity!: (release: () => Promise<void>) => void;
    const capacity = new Promise<() => Promise<void>>((resolve) => { giveCapacity = resolve; });
    await import('../../src/jobs/playback/segment-generation');
    vi.useFakeTimers();
    try {
      const run = generate({
        sidecar: null, acquireProviderCapacity: () => capacity,
        onSidecar: (metadata) => writes.push(metadata),
      });
      await vi.advanceTimersByTimeAsync(0);
      const original = writes[0]!;
      expect(original.status).toBe('generating');
      await vi.advanceTimersByTimeAsync(65_000);
      const current = writes.at(-1)!;
      expect(current.leaseOwnerId).toBe(original.leaseOwnerId);
      expect(current.leaseExpiresAt).toBeGreaterThan(Date.now());
      expect(Date.now()).toBeGreaterThan(original.leaseExpiresAt!);
      giveCapacity(async () => undefined);
      await expect(run.then((result) => result.sidecar())).resolves.toMatchObject({ status: 'completed' });
      const writeCount = writes.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(writes).toHaveLength(writeCount);
    } finally {
      vi.useRealTimers();
    }
  });

  test('retries publication when ownership could not be read after synthesis', async () => {
    const writes: TtsPlaybackSegmentMetadata[] = [];
    const failure = new Error('storage unavailable');
    await expect(generate({
      sidecar: null, onSidecar: (metadata) => writes.push(metadata),
      onOwnershipRead: () => { throw failure; },
    })).rejects.toMatchObject({ cause: failure });
    expect(writes.map((metadata) => metadata.status)).toEqual(['generating', 'generating']);
  });

  test('does not report success if the replacing lease expires without an outcome', async () => {
    await expect(generate({
      sidecar: null,
      onOwnershipRead: (current) => current && { ...current, leaseOwnerId: 'successor', leaseExpiresAt: 1 },
    })).rejects.toThrow('Unable to publish playback segment metadata');
  });

  test('adopts the replacement owner’s completed audio instead of overwriting it', async () => {
    const result = await generate({
      sidecar: null,
      onOwnershipRead: (current) => current && { ...current, status: 'completed', leaseOwnerId: null },
    });
    expect(result.onSegmentCompleted).toHaveBeenCalledOnce();
    expect(result.onSegmentErrored).not.toHaveBeenCalled();
  });

  test('applies the broker generation settings when synthesizing a segment', async () => {
    const generation = {
      ttsUpstreamTimeoutMs: 19_000,
      ttsUpstreamMaxRetries: 4,
      ttsCacheMaxSizeBytes: 128 * 1024,
      ttsCacheTtlMs: 6000,
    };
    vi.stubEnv('COMPUTE_CREDENTIAL_BROKER_URL', 'https://openreader.example/api/internal/compute/tts-credentials');
    vi.stubEnv('COMPUTE_CREDENTIAL_BROKER_TOKEN', 'worker-broker-token');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      policy: cloneComputeLimitPolicyDocument(),
      generation,
    })));
    try {
      const current = await fetchComputeLimitPolicy();
      await generate({ sidecar: null, generation: current.generation });
      expect(mocks.generateTTSBuffer).toHaveBeenCalledWith(expect.anything(), expect.any(AbortSignal), generation);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  test('keeps an error sidecar as skipped silence unless a retry is requested', async () => {
    const kept = await generate({ sidecar: errorSidecar() });
    expect(mocks.generateTTSBuffer).not.toHaveBeenCalled();
    expect(kept.onSegmentErrored).toHaveBeenCalledOnce();

    const retried = await generate({ sidecar: errorSidecar(), retryErroredSegments: true });
    expect(mocks.generateTTSBuffer).toHaveBeenCalledOnce();
    expect(retried.onSegmentCompleted).toHaveBeenCalledOnce();
    expect(retried.sidecar()?.status).toBe('completed');
  });

  test('waits out saturated provider capacity instead of skipping the segment', async () => {
    const release = vi.fn(async () => undefined);
    const acquire = vi.fn()
      .mockRejectedValueOnce(new ProviderCapacityWaitTimeoutError())
      .mockRejectedValueOnce(new ProviderCapacityWaitTimeoutError())
      .mockRejectedValueOnce(new ProviderCapacityWaitTimeoutError())
      .mockResolvedValue(release);

    const result = await generate({ sidecar: null, acquireProviderCapacity: acquire });

    expect(acquire).toHaveBeenCalledTimes(4);
    expect(mocks.generateTTSBuffer).toHaveBeenCalledOnce();
    expect(result.onSegmentErrored).not.toHaveBeenCalled();
    expect(result.sidecar()?.status).toBe('completed');
  });

  test('retries a transient provider failure after a short backoff', async () => {
    mocks.generateTTSBuffer.mockReset();
    mocks.generateTTSBuffer
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:8880'))
      .mockResolvedValue(Buffer.from('mp3'));

    const result = await generate({ sidecar: null });

    expect(mocks.generateTTSBuffer).toHaveBeenCalledTimes(2);
    expect(result.sidecar()?.status).toBe('completed');
  });

  test('sends only spoken text to synthesis while keeping source metadata', async () => {
    const result = await generate({ sidecar: null, text: 'A [1] result (Smith, 2024).', speechText: { citations: true, brackets: 'off' } });
    expect(mocks.generateTTSBuffer.mock.calls[0][0]).toMatchObject({ text: 'A result.' });
    expect(result.sidecar()?.status).toBe('completed');
  });

  test('a fully omitted segment retains its ordinal without provider capacity', async () => {
    const acquire = vi.fn(async () => async () => undefined);
    const result = await generate({ sidecar: null, text: '[Only a note.]', speechText: { citations: false, brackets: 'both' }, acquireProviderCapacity: acquire });
    expect(acquire).not.toHaveBeenCalled();
    expect(mocks.generateTTSBuffer).not.toHaveBeenCalled();
    expect(result.sidecar()).toMatchObject({ ordinal: 0, status: 'completed', alignment: { words: [] } });
  });

  test('deep-start windows use bracket context from the full source plan', async () => {
    const result = await generate({ sidecar: null, text: 'More note.', ordinal: 1,
      sourceTexts: ['A [note.', 'More note.', 'End] B.'], speechText: { citations: false, brackets: 'both' } });
    expect(mocks.generateTTSBuffer).not.toHaveBeenCalled();
    expect(result.sidecar()).toMatchObject({ ordinal: 1, status: 'completed', alignment: { words: [] } });
  });

  test('a provider that rejects several segments in a row ends the run instead of skipping the book', async () => {
    const { TtsProviderFailedError } = await import('../../src/jobs/playback/provider-failure');
    mocks.generateTTSBuffer.mockReset().mockRejectedValue(Object.assign(new Error('voice not found'), { status: 400 }));
    const run = generate({ sidecar: null, count: 6 });
    await expect(run).rejects.toBeInstanceOf(TtsProviderFailedError);
    await expect(run).rejects.toMatchObject({ code: 'PROVIDER_REJECTED', retryable: false });
    expect(mocks.generateTTSBuffer.mock.calls.length).toBeLessThan(6);
  });

  test('failures separated by spoken segments are not a failing provider', async () => {
    mocks.generateTTSBuffer.mockReset().mockImplementation(async (request?: unknown) => {
      const { text } = request as { text: string };
      if (text.startsWith('Bad')) throw Object.assign(new Error('bad text'), { status: 400 });
      return Buffer.from('mp3');
    });
    const texts = ['Bad one.', 'Good one.', 'Bad two.', 'Good two.', 'Bad three.', 'Good three.'];
    const result = await generate({ sidecar: null, count: texts.length, texts });
    expect(result.onSegmentErrored).toHaveBeenCalledTimes(3);
    expect(result.onSegmentCompleted).toHaveBeenCalledTimes(3);
  });

  test('a single failed segment is skipped and the run goes on', async () => {
    mocks.generateTTSBuffer.mockReset()
      .mockRejectedValueOnce(Object.assign(new Error('bad text'), { status: 400 }))
      .mockResolvedValue(Buffer.from('mp3'));
    const result = await generate({ sidecar: null, count: 4 });
    expect(result.onSegmentErrored).toHaveBeenCalledOnce();
    expect(result.onSegmentCompleted).toHaveBeenCalledTimes(3);
  });
});
