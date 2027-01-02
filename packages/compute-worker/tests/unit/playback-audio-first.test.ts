import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { TtsPlaybackSegmentMetadata, TtsPlaybackStorage } from '../../src/playback/storage';

const mocks = vi.hoisted(() => ({
  generateTTSBuffer: vi.fn<(
    request?: unknown,
    signal?: AbortSignal,
  ) => Promise<Buffer>>(async () => Buffer.from('test-mp3')),
  runAlignment: vi.fn(),
  retired: false,
}));

vi.mock('@openreader/tts/generate', () => ({
  generateTimedTTS: async (...args: Parameters<typeof mocks.generateTTSBuffer>) => ({ audio: await mocks.generateTTSBuffer(...args) }),
}));

vi.mock('@openreader/tts/segments', async (importOriginal) => ({
  ...await importOriginal<typeof import('@openreader/tts/segments')>(),
  probeAudioDurationMsFromBuffer: vi.fn(async () => 12_000),
}));

vi.mock('../../src/inference/runtime', () => ({
  runWhisperAlignmentFromAudioBuffer: mocks.runAlignment,
}));

vi.mock('../../src/jobs/tts-credential-broker', () => ({
  resolveTtsCredentialsFromBroker: vi.fn(async () => ({
    providerRef: 'local-kokoro',
    providerType: mocks.retired ? 'openai' : 'custom-openai',
    apiKey: 'not-required',
    baseUrl: mocks.retired ? 'https://api.openai.com/v1' : 'http://127.0.0.1:8880/v1',
    defaultModel: 'kokoro',
    defaultInstructions: null,
  })),
}));

describe('playback audio-first segment generation', () => {
  // Load the generation module (and its mocked dependency graph) once, outside
  // any single test's timeout; a cold import under full-suite load can exceed it.
  beforeAll(async () => {
    await import('../../src/jobs/playback/segment-generation');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.retired = false;
  });

  test.each([false, true])('settles audiobook audio without invoking alignment (upload collision: %s)', async (collision) => {
    mocks.runAlignment.mockImplementation(() => new Promise(() => undefined));
    let sidecar: TtsPlaybackSegmentMetadata | null = null;
    const readAudioObject = vi.fn(async () => Buffer.from('winning audio'));
    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    await generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-1', userId: 'user-1', storageUserId: 'user-1', documentId: 'document-1',
        documentVersion: 1, readerType: 'html', settingsHash: 'settings-1', planObjectKey: 'plan-key',
        generationExtent: 'document', planning: {},
        settingsJson: { providerRef: 'local-kokoro', providerType: 'custom-openai', ttsModel: 'kokoro',
          voice: 'af_heart', nativeSpeed: 1, ttsInstructions: '', language: 'en' },
      },
      sessionInstanceId: 'instance-1', s3Prefix: 'openreader',
      segments: [{ ordinal: 0, text: 'An audiobook does not need word timing.', locator: { readerType: 'html', location: '1' } }],
      putAudioObject: vi.fn(async () => {
        if (collision) throw Object.assign(new Error('already published'), { name: 'PreconditionFailed' });
      }),
      audioObjectExists: vi.fn(async () => false),
      readAudioObject,
      attempt: {
        opId: 'op', operationKey: 'key', attempt: 3,
        signal: new AbortController().signal, assertActive: async () => undefined,
      },
      playbackStorage: { artifacts: {
        readSegmentMetadata: async () => sidecar,
        putSegmentMetadata: async (metadata: TtsPlaybackSegmentMetadata) => { sidecar = metadata; return 'sidecar'; },
        getScopeEpoch: async () => 0,
      } } as unknown as TtsPlaybackStorage,
      synthesisTimeoutMs: 30_000,
    });
    expect(sidecar).toMatchObject({ status: 'completed', durationMs: 12000, alignment: null });
    expect(readAudioObject).toHaveBeenCalledTimes(collision ? 1 : 0);
    expect(mocks.runAlignment).not.toHaveBeenCalled();
    mocks.runAlignment.mockReset();
  });

  test('reclaims leases from its own incarnation or a superseded run of the session', async () => {
    const { leaseReclaimableByRun } = await import('../../src/jobs/playback/segment-generation');
    const owner = JSON.stringify({
      sessionId: 'session-1',
      sessionInstanceId: 'instance-1',
      generationRunId: 'run-1',
    });
    const run = { sessionId: 'session-1', sessionInstanceId: 'instance-1', generationRunId: 'run-2' };

    expect(leaseReclaimableByRun(owner, run)).toBe(true);
    // A resume after a worker restart is a new incarnation with a new run id:
    // the dead worker's run was superseded, so its leases are not waited out.
    expect(leaseReclaimableByRun(owner, { ...run, sessionInstanceId: 'instance-2' })).toBe(true);
    // A replacement incarnation sharing the run id cannot prove supersession.
    expect(leaseReclaimableByRun(owner, { ...run, sessionInstanceId: 'instance-2', generationRunId: 'run-1' })).toBe(false);
    expect(leaseReclaimableByRun(owner, { ...run, sessionId: 'session-2' })).toBe(false);
    expect(leaseReclaimableByRun('session-1:window:run-1', run)).toBe(false);
  });

  test('publishes playable audio before alignment and backfills word timing afterward', async () => {
    let resolveAlignment!: (value: {
      alignments: Array<{
        sentence: string;
        sentenceIndex: number;
        words: Array<{
          text: string;
          startSec: number;
          endSec: number;
          charStart: number;
          charEnd: number;
        }>;
      }>;
    }) => void;
    const alignmentPromise = new Promise<Parameters<typeof resolveAlignment>[0]>((resolve) => {
      resolveAlignment = resolve;
    });
    mocks.runAlignment.mockImplementationOnce(() => alignmentPromise);

    let sidecar: TtsPlaybackSegmentMetadata | null = null;
    const writes: TtsPlaybackSegmentMetadata[] = [];
    const onSegmentCompleted = vi.fn(async () => undefined);
    const onSegmentAligned = vi.fn(async () => undefined);
    const onSynthesisSettled = vi.fn(async () => undefined);
    const playbackStorage = {
      artifacts: {
        readSegmentMetadata: vi.fn(async () => sidecar),
        putSegmentMetadata: vi.fn(async (metadata: TtsPlaybackSegmentMetadata) => {
          sidecar = metadata;
          writes.push(metadata);
          return 'sidecar-key';
        }),
        getScopeEpoch: vi.fn(async () => 0),
      },
    } as unknown as TtsPlaybackStorage;

    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    let finished = false;
    const run = generateExplicitTtsPlaybackSegments({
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
        },
        planning: {},
        planObjectKey: 'plan-key',
      },
      sessionInstanceId: 'instance-1',
      s3Prefix: 'openreader',
      segments: [{
        ordinal: 0,
        segmentKey: 'segment-0',
        text: 'Audio must be ready first.',
        locator: { readerType: 'html', location: '1' },
      }],
      putAudioObject: vi.fn(async () => undefined),
      audioObjectExists: vi.fn(async () => false),
      playbackStorage,
      synthesisTimeoutMs: 30_000,
      onSynthesisSettled,
      onSegmentCompleted,
      onSegmentAligned,
    }).finally(() => {
      finished = true;
    });

    await vi.waitFor(() => {
      expect(onSegmentCompleted).toHaveBeenCalledTimes(1);
      expect(sidecar?.status).toBe('completed');
      expect(sidecar?.alignment).toBeNull();
    });
    expect(finished).toBe(false);
    expect(onSynthesisSettled).toHaveBeenCalledTimes(1);

    resolveAlignment({
      alignments: [{
        sentence: 'Audio must be ready first.',
        sentenceIndex: 0,
        words: [{
          text: 'Audio',
          startSec: 0,
          endSec: 0.5,
          charStart: 0,
          charEnd: 5,
        }],
      }],
    });
    await run;

    expect(onSegmentCompleted).toHaveBeenCalledTimes(1);
    expect(onSegmentAligned).toHaveBeenCalledTimes(1);
    expect(writes.at(-1)?.alignment?.words[0]?.text).toBe('Audio');
    expect(writes.at(-1)?.durationMs).toBe(12_000);
  });

  test('starts exact timing while the remaining audio buffer is still synthesizing', async () => {
    type GeneratedAudio = Awaited<ReturnType<typeof mocks.generateTTSBuffer>>;
    let resolveSecondAudio!: (value: GeneratedAudio) => void;
    const secondAudio = new Promise<GeneratedAudio>((resolve) => {
      resolveSecondAudio = resolve;
    });
    mocks.generateTTSBuffer
      .mockResolvedValueOnce(Buffer.from('first-mp3'))
      .mockImplementationOnce(() => secondAudio);
    mocks.runAlignment.mockResolvedValue({
      alignments: [{
        sentence: 'First segment.',
        sentenceIndex: 0,
        words: [{
          text: 'First',
          startSec: 0,
          endSec: 0.5,
          charStart: 0,
          charEnd: 5,
        }],
      }],
    });

    const sidecars = new Map<number, TtsPlaybackSegmentMetadata>();
    const onSegmentCompleted = vi.fn(async () => undefined);
    const onSegmentAligned = vi.fn(async () => undefined);
    const playbackStorage = {
      artifacts: {
        readSegmentMetadata: vi.fn(async ({ ordinal }: { ordinal: number }) => sidecars.get(ordinal) ?? null),
        putSegmentMetadata: vi.fn(async (metadata: TtsPlaybackSegmentMetadata) => {
          sidecars.set(metadata.ordinal, metadata);
          return `sidecar-${metadata.ordinal}`;
        }),
        getScopeEpoch: vi.fn(async () => 0),
      },
    } as unknown as TtsPlaybackStorage;

    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    const run = generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-2',
        userId: 'user-1',
        storageUserId: 'user-1',
        documentId: 'document-1',
        documentVersion: 1,
        readerType: 'epub',
        settingsHash: 'settings-1',
        settingsJson: {
          providerRef: 'local-kokoro',
          providerType: 'custom-openai',
          ttsModel: 'kokoro',
          voice: 'af_heart',
          nativeSpeed: 1,
          ttsInstructions: '',
          language: 'en',
        },
        planning: {},
        planObjectKey: 'plan-key',
      },
      sessionInstanceId: 'instance-2',
      s3Prefix: 'openreader',
      segments: [
        {
          ordinal: 0,
          segmentKey: 'segment-0',
          text: 'First segment.',
          locator: { readerType: 'epub', spineHref: 'chapter.xhtml', spineIndex: 0, charOffset: 0 },
        },
        {
          ordinal: 1,
          segmentKey: 'segment-1',
          text: 'Second segment.',
          locator: { readerType: 'epub', spineHref: 'chapter.xhtml', spineIndex: 0, charOffset: 14 },
        },
      ],
      putAudioObject: vi.fn(async () => undefined),
      audioObjectExists: vi.fn(async () => false),
      playbackStorage,
      synthesisTimeoutMs: 30_000,
      onSegmentCompleted,
      onSegmentAligned,
    });

    await vi.waitFor(() => {
      expect(mocks.generateTTSBuffer).toHaveBeenCalledTimes(2);
      expect(mocks.runAlignment).toHaveBeenCalledTimes(1);
      expect(sidecars.get(0)?.alignment?.words[0]?.text).toBe('First');
    });
    expect(sidecars.get(1)?.status).toBe('generating');
    expect(sidecars.get(1)?.durationMs).toBeNull();
    expect(sidecars.get(1)?.alignment).toBeNull();

    resolveSecondAudio(Buffer.from('second-mp3'));
    await run;

    expect(sidecars.get(1)?.status).toBe('completed');
    expect(onSegmentCompleted).toHaveBeenCalledTimes(2);
    expect(onSegmentAligned).toHaveBeenCalledTimes(2);
  });

  test('keeps exact timing that finishes after playback pauses, and starts no more', async () => {
    let paused = false;
    let finishAlignment!: () => void;
    const alignmentGate = new Promise<void>((resolve) => { finishAlignment = resolve; });
    mocks.runAlignment.mockImplementation(async ({ text }: { text: string }) => {
      await alignmentGate;
      return { alignments: [{ sentence: text, sentenceIndex: 0, words: [{
        text: text.split(' ')[0], startSec: 0, endSec: 0.5, charStart: 0, charEnd: 5,
      }] }] };
    });
    const sidecars = new Map<number, TtsPlaybackSegmentMetadata>();
    const onSegmentAligned = vi.fn(async () => undefined);
    const playbackStorage = {
      artifacts: {
        readSegmentMetadata: vi.fn(async ({ ordinal }: { ordinal: number }) => sidecars.get(ordinal) ?? null),
        putSegmentMetadata: vi.fn(async (metadata: TtsPlaybackSegmentMetadata) => {
          sidecars.set(metadata.ordinal, metadata);
          return `sidecar-${metadata.ordinal}`;
        }),
        getScopeEpoch: vi.fn(async () => 0),
      },
    } as unknown as TtsPlaybackStorage;

    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    const run = generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-paused', userId: 'user-1', storageUserId: 'user-1', documentId: 'document-1',
        documentVersion: 1, readerType: 'epub', settingsHash: 'settings-1',
        settingsJson: {
          providerRef: 'local-kokoro', providerType: 'custom-openai', ttsModel: 'kokoro', voice: 'af_heart',
          nativeSpeed: 1, ttsInstructions: '', language: 'en',
        },
        planning: {}, planObjectKey: 'plan-key',
      },
      sessionInstanceId: 'instance-paused',
      s3Prefix: 'openreader',
      segments: [
        { ordinal: 0, segmentKey: 'segment-0', text: 'First segment.',
          locator: { readerType: 'epub', spineHref: 'chapter.xhtml', spineIndex: 0, charOffset: 0 } },
        { ordinal: 1, segmentKey: 'segment-1', text: 'Second segment.',
          locator: { readerType: 'epub', spineHref: 'chapter.xhtml', spineIndex: 0, charOffset: 14 } },
      ],
      putAudioObject: vi.fn(async () => undefined),
      audioObjectExists: vi.fn(async () => false),
      playbackStorage,
      synthesisTimeoutMs: 30_000,
      onBeforeSegment: async () => (paused ? 'stop' : 'continue'),
      onSegmentAligned,
    });

    await vi.waitFor(() => {
      expect(sidecars.get(1)?.status).toBe('completed');
      expect(mocks.runAlignment).toHaveBeenCalledTimes(1);
    });
    paused = true;
    finishAlignment();
    await run;

    expect(sidecars.get(0)?.alignment?.words[0]?.text).toBe('First');
    expect(onSegmentAligned).toHaveBeenCalledWith(0);
    expect(mocks.runAlignment).toHaveBeenCalledTimes(1);
    expect(sidecars.get(1)?.alignment).toBeNull();
  });

  test('pipelines three ordered provider requests and starts the next as capacity frees', async () => {
    const releases: Array<(audio: Buffer) => void> = [];
    mocks.generateTTSBuffer.mockImplementation(() => new Promise<Buffer>((resolve) => releases.push(resolve)));
    mocks.runAlignment.mockResolvedValue({ alignments: [] });
    const sidecars = new Map<number, TtsPlaybackSegmentMetadata>();
    const playbackStorage = {
      artifacts: {
        readSegmentMetadata: vi.fn(async ({ ordinal }: { ordinal: number }) => sidecars.get(ordinal) ?? null),
        putSegmentMetadata: vi.fn(async (metadata: TtsPlaybackSegmentMetadata) => {
          sidecars.set(metadata.ordinal, metadata);
          return `sidecar-${metadata.ordinal}`;
        }),
        getScopeEpoch: vi.fn(async () => 0),
      },
    } as unknown as TtsPlaybackStorage;

    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    const run = generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-pipeline', userId: 'user-1', storageUserId: 'user-1',
        documentId: 'document-1', documentVersion: 1, readerType: 'html',
        settingsHash: 'settings-1',
        settingsJson: {
          providerRef: 'local-kokoro', providerType: 'custom-openai', ttsModel: 'kokoro',
          voice: 'af_heart', nativeSpeed: 1, ttsInstructions: '', language: 'en',
        },
        planning: {}, planObjectKey: 'plan-key',
      },
      sessionInstanceId: 'instance-pipeline',
      s3Prefix: 'openreader',
      segments: Array.from({ length: 4 }, (_, ordinal) => ({
        ordinal,
        segmentKey: `segment-${ordinal}`,
        text: `Segment ${ordinal}.`,
        locator: { readerType: 'html' as const, location: String(ordinal) },
      })),
      putAudioObject: vi.fn(async () => undefined),
      audioObjectExists: vi.fn(async () => false),
      playbackStorage,
      synthesisTimeoutMs: 30_000,
      getProviderMaxConcurrent: () => 3,
    });

    await vi.waitFor(() => expect(mocks.generateTTSBuffer).toHaveBeenCalledTimes(3));
    expect(releases).toHaveLength(3);
    releases[0](Buffer.from('segment-0'));
    await vi.waitFor(() => expect(mocks.generateTTSBuffer).toHaveBeenCalledTimes(4));
    for (const release of releases.slice(1)) release(Buffer.from('segment'));
    await run;

    expect([...sidecars.values()].filter((sidecar) => sidecar.status === 'completed')).toHaveLength(4);
  });

  test('finishes its provider requests before yielding its slot, and starts none while yielded', async () => {
    const releases: Array<(audio: Buffer) => void> = [];
    mocks.generateTTSBuffer.mockImplementation(() => new Promise<Buffer>((resolve) => releases.push(resolve)));
    mocks.runAlignment.mockResolvedValue({ alignments: [] });
    const sidecars = new Map<number, TtsPlaybackSegmentMetadata>();
    const playbackStorage = {
      artifacts: {
        readSegmentMetadata: vi.fn(async ({ ordinal }: { ordinal: number }) => sidecars.get(ordinal) ?? null),
        putSegmentMetadata: vi.fn(async (metadata: TtsPlaybackSegmentMetadata) => {
          sidecars.set(metadata.ordinal, metadata);
          return `sidecar-${metadata.ordinal}`;
        }),
        getScopeEpoch: vi.fn(async () => 0),
      },
    } as unknown as TtsPlaybackStorage;

    let resume!: () => void;
    const yieldSlot = vi.fn(() => new Promise<void>((resolve) => { resume = resolve; }));
    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    const run = generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-yield', userId: 'user-1', storageUserId: 'user-1',
        documentId: 'document-1', documentVersion: 1, readerType: 'html',
        settingsHash: 'settings-1',
        settingsJson: {
          providerRef: 'local-kokoro', providerType: 'custom-openai', ttsModel: 'kokoro',
          voice: 'af_heart', nativeSpeed: 1, ttsInstructions: '', language: 'en',
        },
        planning: {}, planObjectKey: 'plan-key',
      },
      sessionInstanceId: 'instance-yield',
      s3Prefix: 'openreader',
      segments: Array.from({ length: 4 }, (_, ordinal) => ({
        ordinal,
        segmentKey: `segment-${ordinal}`,
        text: `Segment ${ordinal}.`,
        locator: { readerType: 'html' as const, location: String(ordinal) },
      })),
      putAudioObject: vi.fn(async () => undefined),
      audioObjectExists: vi.fn(async () => false),
      playbackStorage,
      synthesisTimeoutMs: 30_000,
      getProviderMaxConcurrent: () => 3,
      shouldYieldSlot: async (ordinal) => ordinal === 2,
      yieldSlot,
    });

    await vi.waitFor(() => expect(mocks.generateTTSBuffer).toHaveBeenCalledTimes(2));
    releases[0](Buffer.from('segment-0'));
    await vi.waitFor(() => expect(sidecars.get(0)?.status).toBe('completed'));
    expect(yieldSlot).not.toHaveBeenCalled();
    releases[1](Buffer.from('segment-1'));
    await vi.waitFor(() => expect(yieldSlot).toHaveBeenCalledOnce());
    expect(sidecars.get(1)?.status).toBe('completed');
    expect(mocks.generateTTSBuffer).toHaveBeenCalledTimes(2);
    resume();
    await vi.waitFor(() => expect(mocks.generateTTSBuffer).toHaveBeenCalledTimes(4));
    for (const release of releases.slice(2)) release(Buffer.from('segment'));
    await run;

    expect([...sidecars.values()].filter((sidecar) => sidecar.status === 'completed')).toHaveLength(4);
  });

  test('keeps its slot when the listener catches up while its provider requests finish', async () => {
    const releases: Array<(audio: Buffer) => void> = [];
    mocks.generateTTSBuffer.mockImplementation(() => new Promise<Buffer>((resolve) => releases.push(resolve)));
    mocks.runAlignment.mockResolvedValue({ alignments: [] });
    const sidecars = new Map<number, TtsPlaybackSegmentMetadata>();
    const playbackStorage = {
      artifacts: {
        readSegmentMetadata: vi.fn(async ({ ordinal }: { ordinal: number }) => sidecars.get(ordinal) ?? null),
        putSegmentMetadata: vi.fn(async (metadata: TtsPlaybackSegmentMetadata) => {
          sidecars.set(metadata.ordinal, metadata);
          return `sidecar-${metadata.ordinal}`;
        }),
        getScopeEpoch: vi.fn(async () => 0),
      },
    } as unknown as TtsPlaybackStorage;

    let caughtUp = false;
    const yieldSlot = vi.fn(async () => undefined);
    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    const run = generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-keep', userId: 'user-1', storageUserId: 'user-1',
        documentId: 'document-1', documentVersion: 1, readerType: 'html',
        settingsHash: 'settings-1',
        settingsJson: {
          providerRef: 'local-kokoro', providerType: 'custom-openai', ttsModel: 'kokoro',
          voice: 'af_heart', nativeSpeed: 1, ttsInstructions: '', language: 'en',
        },
        planning: {}, planObjectKey: 'plan-key',
      },
      sessionInstanceId: 'instance-keep',
      s3Prefix: 'openreader',
      segments: Array.from({ length: 4 }, (_, ordinal) => ({
        ordinal,
        segmentKey: `segment-${ordinal}`,
        text: `Segment ${ordinal}.`,
        locator: { readerType: 'html' as const, location: String(ordinal) },
      })),
      putAudioObject: vi.fn(async () => undefined),
      audioObjectExists: vi.fn(async () => false),
      playbackStorage,
      synthesisTimeoutMs: 30_000,
      getProviderMaxConcurrent: () => 3,
      shouldYieldSlot: async (ordinal) => ordinal === 2 && !caughtUp,
      yieldSlot,
    });

    await vi.waitFor(() => expect(mocks.generateTTSBuffer).toHaveBeenCalledTimes(2));
    // The third request is held while the first two drain.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.generateTTSBuffer).toHaveBeenCalledTimes(2);
    caughtUp = true;
    releases[0](Buffer.from('segment-0'));
    releases[1](Buffer.from('segment-1'));
    await vi.waitFor(() => expect(mocks.generateTTSBuffer).toHaveBeenCalledTimes(4));
    expect(yieldSlot).not.toHaveBeenCalled();
    for (const release of releases.slice(2)) release(Buffer.from('segment'));
    await run;

    expect([...sidecars.values()].filter((sidecar) => sidecar.status === 'completed')).toHaveLength(4);
  });

  test('aborts an in-flight provider request without persisting an error segment', async () => {
    type GeneratedAudio = Awaited<ReturnType<typeof mocks.generateTTSBuffer>>;
    mocks.generateTTSBuffer.mockImplementationOnce((_request: unknown, signal?: AbortSignal) => (
      new Promise<GeneratedAudio>((_resolve, reject) => {
        void _request;
        const abort = () => reject(new DOMException('Aborted', 'AbortError'));
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      })
    ));
    const sidecars: TtsPlaybackSegmentMetadata[] = [];
    const playbackStorage = {
      artifacts: {
        readSegmentMetadata: vi.fn(async () => sidecars.at(-1) ?? null),
        putSegmentMetadata: vi.fn(async (metadata: TtsPlaybackSegmentMetadata) => {
          sidecars.push(metadata);
          return 'sidecar-0';
        }),
        getScopeEpoch: vi.fn(async () => 0),
      },
    } as unknown as TtsPlaybackStorage;
    const controller = new AbortController();
    const putAudioObject = vi.fn(async () => undefined);

    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    const run = generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-cancel',
        userId: 'user-1',
        storageUserId: 'user-1',
        documentId: 'document-1',
        documentVersion: 1,
        readerType: 'epub',
        settingsHash: 'settings-1',
        settingsJson: {
          providerRef: 'local-kokoro',
          providerType: 'custom-openai',
          ttsModel: 'kokoro',
          voice: 'af_heart',
          nativeSpeed: 1,
          ttsInstructions: '',
          language: 'en',
        },
        planning: {},
        planObjectKey: 'plan-key',
      },
      sessionInstanceId: 'instance-cancel',
      s3Prefix: 'openreader',
      segments: [{
        ordinal: 0,
        segmentKey: 'segment-0',
        text: 'This request should be aborted.',
        locator: { readerType: 'epub', spineHref: 'chapter.xhtml', spineIndex: 0, charOffset: 0 },
      }],
      putAudioObject,
      audioObjectExists: vi.fn(async () => false),
      playbackStorage,
      synthesisTimeoutMs: 30_000,
      signal: controller.signal,
    });

    await vi.waitFor(() => expect(mocks.generateTTSBuffer).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(run).resolves.toBeUndefined();

    expect(putAudioObject).not.toHaveBeenCalled();
    // The abandoned lease is released (not failed) so a resumed run can claim it.
    expect(sidecars).toHaveLength(2);
    expect(sidecars[0]).toMatchObject({ status: 'generating', error: null });
    expect(sidecars[1]).toMatchObject({ status: 'generating', error: null, leaseOwnerId: null, leaseUpdatedAt: 0 });
  });

  test.each([false, true])('waits for another session’s live segment lease (audio already uploaded: %s)', async (audioExists) => {
    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    const now = Date.now();
    const foreign = {
      status: 'generating',
      ordinal: 0,
      audioKey: '',
      leaseOwnerId: JSON.stringify({ sessionId: 'session-live', generationRunId: 'active-live-run' }),
      leaseUpdatedAt: now - 70_000,
      leaseExpiresAt: now + 80_000,
      updatedAt: now - 70_000,
    } as TtsPlaybackSegmentMetadata;
    let current = foreign;
    const write = vi.fn(async () => 'sidecar-0');
    const onCompleted = vi.fn(async () => undefined);
    vi.useFakeTimers();
    try {
      const generation = generateExplicitTtsPlaybackSegments({
        request: {
          sessionId: 'session-export', userId: 'user-1', storageUserId: 'user-1',
          documentId: 'document-1', documentVersion: 1, readerType: 'epub', settingsHash: 'settings-1',
          settingsJson: {
            providerRef: 'local-kokoro', providerType: 'custom-openai', ttsModel: 'kokoro',
            voice: 'af_heart', nativeSpeed: 1, ttsInstructions: '', language: 'en',
          },
          planning: {}, planObjectKey: 'plan-key', generationExtent: 'document',
        },
        sessionInstanceId: 'export-instance',
        s3Prefix: 'openreader',
        segments: [{
          ordinal: 0, segmentKey: 'segment-0', text: 'The live session is already narrating this.',
          locator: { readerType: 'epub', spineHref: 'chapter.xhtml', spineIndex: 0, charOffset: 0 },
        }],
        putAudioObject: vi.fn(async () => undefined),
        audioObjectExists: vi.fn(async (key: string) => {
          foreign.audioKey = key;
          return audioExists;
        }),
        playbackStorage: { artifacts: {
          readSegmentMetadata: vi.fn(async () => current),
          putSegmentMetadata: write,
          getScopeEpoch: vi.fn(async () => 0),
        } } as unknown as TtsPlaybackStorage,
        synthesisTimeoutMs: 1_000,
        onSegmentCompleted: onCompleted,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(write).not.toHaveBeenCalled();
      expect(mocks.generateTTSBuffer).not.toHaveBeenCalled();
      expect(onCompleted).not.toHaveBeenCalled();
      current = { ...foreign, status: 'completed', durationMs: 1250 };
      await vi.advanceTimersByTimeAsync(1_000);
      await generation;
      expect(onCompleted).toHaveBeenCalledWith(0);
      expect(write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('a resumed run takes over a fresh lease left by a worker that died mid-segment', async () => {
    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    const settingsJson = {
      providerRef: 'local-kokoro',
      providerType: 'custom-openai',
      ttsModel: 'kokoro',
      voice: 'af_heart',
      nativeSpeed: 1,
      ttsInstructions: '',
      language: 'en',
    };
    const sidecars: TtsPlaybackSegmentMetadata[] = [{
      status: 'generating',
      ordinal: 0,
      audioKey: '',
      leaseOwnerId: JSON.stringify({
        sessionId: 'session-export',
        sessionInstanceId: 'instance-before-restart',
        generationExtent: 'document',
        generationRunId: 'run-before-restart',
      }),
      leaseUpdatedAt: Date.now(),
      updatedAt: Date.now(),
    } as TtsPlaybackSegmentMetadata];
    const playbackStorage = {
      artifacts: {
        readSegmentMetadata: vi.fn(async () => sidecars.at(-1) ?? null),
        putSegmentMetadata: vi.fn(async (metadata: TtsPlaybackSegmentMetadata) => {
          sidecars.push(metadata);
          return 'sidecar-0';
        }),
        getScopeEpoch: vi.fn(async () => 0),
      },
    } as unknown as TtsPlaybackStorage;
    // The stale lease must match this segment's audio key to count as held.
    const audioObjectExists = vi.fn(async (key: string) => {
      sidecars[0]!.audioKey = key;
      return false;
    });
    const putAudioObject = vi.fn(async () => undefined);
    mocks.generateTTSBuffer.mockResolvedValueOnce(Buffer.from('resumed-mp3'));

    await generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-export',
        userId: 'user-1',
        storageUserId: 'user-1',
        documentId: 'document-1',
        documentVersion: 1,
        readerType: 'epub',
        settingsHash: 'settings-1',
        settingsJson,
        planning: {},
        planObjectKey: 'plan-key',
        generationExtent: 'document',
        generationRunId: 'run-after-restart',
      },
      sessionInstanceId: 'instance-after-restart',
      s3Prefix: 'openreader',
      segments: [{
        ordinal: 0,
        segmentKey: 'segment-0',
        text: 'The resumed run narrates this right away.',
        locator: { readerType: 'epub', spineHref: 'chapter.xhtml', spineIndex: 0, charOffset: 0 },
      }],
      putAudioObject,
      audioObjectExists,
      playbackStorage,
      // Waiting out this lease would exceed the test timeout.
      synthesisTimeoutMs: 120_000,
    });

    expect(putAudioObject).toHaveBeenCalledTimes(1);
    expect(sidecars[1]?.leaseExpiresAt).toBe(sidecars[1]!.updatedAt + 150_000);
    expect(sidecars.at(-1)).toMatchObject({ status: 'completed' });
  });

  test('stops a request whose provider slot was lost and retries it with a new slot', async () => {
    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    mocks.generateTTSBuffer
      .mockImplementationOnce((_request: unknown, signal?: AbortSignal) => new Promise<Buffer>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }))
      .mockResolvedValueOnce(Buffer.from('retried-mp3'));
    const acquireProviderCapacity = vi.fn(async (request: { onLost?: () => void }) => {
      // The first slot's lease lapses mid-request.
      if (acquireProviderCapacity.mock.calls.length === 1) setTimeout(() => request.onLost?.(), 10);
      return async () => undefined;
    });
    const sidecars: TtsPlaybackSegmentMetadata[] = [];
    const putAudioObject = vi.fn(async () => undefined);

    await generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-slot', userId: 'user-1', storageUserId: 'user-1', documentId: 'document-1',
        documentVersion: 1, readerType: 'epub', settingsHash: 'settings-1',
        settingsJson: {
          providerRef: 'local-kokoro', providerType: 'custom-openai', ttsModel: 'kokoro',
          voice: 'af_heart', nativeSpeed: 1, ttsInstructions: '', language: 'en',
        },
        planning: {}, planObjectKey: 'plan-key',
      },
      sessionInstanceId: 'instance-slot',
      s3Prefix: 'openreader',
      segments: [{
        ordinal: 0, segmentKey: 'segment-0', text: 'Needs a provider slot.',
        locator: { readerType: 'epub', spineHref: 'chapter.xhtml', spineIndex: 0, charOffset: 0 },
      }],
      putAudioObject,
      audioObjectExists: vi.fn(async () => false),
      playbackStorage: {
        artifacts: {
          readSegmentMetadata: vi.fn(async () => sidecars.at(-1) ?? null),
          putSegmentMetadata: vi.fn(async (metadata: TtsPlaybackSegmentMetadata) => {
            sidecars.push(metadata);
            return 'sidecar-0';
          }),
          getScopeEpoch: vi.fn(async () => 0),
        },
      } as unknown as TtsPlaybackStorage,
      synthesisTimeoutMs: 30_000,
      acquireProviderCapacity,
    });

    expect(acquireProviderCapacity).toHaveBeenCalledTimes(2);
    expect(putAudioObject).toHaveBeenCalledTimes(1);
    expect(sidecars.at(-1)).toMatchObject({ status: 'completed', error: null });
  });

  test('a superseded run leaves its content-addressed audio for the successor', async () => {
    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    mocks.generateTTSBuffer.mockResolvedValueOnce(Buffer.from('superseded-mp3'));
    let superseded = false;
    let sidecar: TtsPlaybackSegmentMetadata | null = null;
    const putAudioObject = vi.fn(async () => {
      superseded = true;
    });
    const deleteAudioObject = vi.fn(async () => undefined);

    await generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-superseded', userId: 'user-1', storageUserId: 'user-1', documentId: 'document-1',
        documentVersion: 1, readerType: 'epub', settingsHash: 'settings-1',
        settingsJson: {
          providerRef: 'local-kokoro', providerType: 'custom-openai', ttsModel: 'kokoro',
          voice: 'af_heart', nativeSpeed: 1, ttsInstructions: '', language: 'en',
        },
        planning: {}, planObjectKey: 'plan-key', generationRunId: 'run-1',
      },
      sessionInstanceId: 'instance-superseded',
      s3Prefix: 'openreader',
      segments: [{
        ordinal: 0, segmentKey: 'segment-0', text: 'Written just as a resume began.',
        locator: { readerType: 'epub', spineHref: 'chapter.xhtml', spineIndex: 0, charOffset: 0 },
      }],
      putAudioObject,
      deleteAudioObject,
      audioObjectExists: vi.fn(async () => false),
      playbackStorage: {
        artifacts: {
          readSegmentMetadata: vi.fn(async () => sidecar),
          putSegmentMetadata: vi.fn(async (metadata: TtsPlaybackSegmentMetadata) => {
            sidecar = metadata;
            return 'sidecar-0';
          }),
          getScopeEpoch: vi.fn(async () => 0),
        },
      } as unknown as TtsPlaybackStorage,
      cacheEpoch: 0,
      getCurrentCacheEpoch: async () => 0,
      synthesisTimeoutMs: 30_000,
      onBeforeSegment: async () => (superseded ? 'stop' : 'continue'),
    });

    expect(putAudioObject).toHaveBeenCalledTimes(1);
    // The successor may already have published this same key.
    expect(deleteAudioObject).not.toHaveBeenCalled();
  });

  test('stops cleanly before provider work when the next uncached segment is denied', async () => {
    const putSegmentMetadata = vi.fn(async () => 'sidecar-0');
    const consumeUsage = vi.fn(async () => ({ allowed: false }));
    const onUsageDenied = vi.fn(async () => undefined);
    const onSynthesisSettled = vi.fn(async () => undefined);
    const playbackStorage = {
      artifacts: {
        readSegmentMetadata: vi.fn(async () => null),
        putSegmentMetadata,
        getScopeEpoch: vi.fn(async () => 0),
      },
    } as unknown as TtsPlaybackStorage;

    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    await generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-limited',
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
        },
        planning: {},
        planObjectKey: 'plan-key',
      },
      sessionInstanceId: 'instance-limited',
      s3Prefix: 'openreader',
      segments: [{
        ordinal: 0,
        segmentKey: 'segment-0',
        text: 'This segment starts after the threshold.',
        locator: { readerType: 'html', location: '1' },
      }],
      putAudioObject: vi.fn(async () => undefined),
      audioObjectExists: vi.fn(async () => false),
      playbackStorage,
      synthesisTimeoutMs: 30_000,
      consumeUsage,
      onUsageDenied,
      onSynthesisSettled,
    });

    expect(consumeUsage).toHaveBeenCalledTimes(1);
    expect(onUsageDenied).toHaveBeenCalledTimes(1);
    expect(onSynthesisSettled).toHaveBeenCalledTimes(1);
    expect(putSegmentMetadata).not.toHaveBeenCalled();
    expect(mocks.generateTTSBuffer).not.toHaveBeenCalled();
  });

  test.each(['window', 'document'] as const)('retired direct provider retains cached narration (%s)', async (generationExtent) => {
    mocks.retired = true;
    const consumeUsage = vi.fn(async () => ({ allowed: true }));
    const onRetiredProviderGap = vi.fn();
    const onSegmentCompleted = vi.fn(async () => undefined);
    const putAudioObject = vi.fn(async () => undefined);
    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    const input: Parameters<typeof generateExplicitTtsPlaybackSegments>[0] = {
      request: {
        sessionId: 'retired-session', userId: 'user-1', storageUserId: 'user-1', documentId: 'document-1',
        documentVersion: 1, readerType: 'html', settingsHash: 'settings-1', planObjectKey: 'plan-key',
        generationExtent, planning: {},
        settingsJson: { providerRef: 'local-kokoro', providerType: 'openai', ttsModel: 'tts-1',
          voice: 'alloy', nativeSpeed: 1, ttsInstructions: '', language: 'en' },
      },
      sessionInstanceId: 'instance-1', s3Prefix: 'openreader',
      segments: [{ ordinal: 0, text: 'Cached speech.', locator: { readerType: 'html', location: '1' } }],
      putAudioObject, audioObjectExists: vi.fn(async () => true),
      playbackStorage: { artifacts: {
        readSegmentMetadata: vi.fn(async () => null),
        putSegmentMetadata: vi.fn(async () => 'sidecar'),
        getScopeEpoch: vi.fn(async () => 0),
      } } as unknown as TtsPlaybackStorage,
      synthesisTimeoutMs: 30_000, consumeUsage, onRetiredProviderGap, onSegmentCompleted,
    };
    await generateExplicitTtsPlaybackSegments(input);
    expect(onSegmentCompleted).toHaveBeenCalledWith(0);
    expect(onRetiredProviderGap).not.toHaveBeenCalled();
    const oldError = { status: 'error', cacheEpoch: 0 };
    const putSegmentMetadata = vi.fn(async () => 'sidecar');
    const missing = {
      ...input, audioObjectExists: vi.fn(async () => false),
      playbackStorage: { artifacts: {
        readSegmentMetadata: vi.fn(async () => oldError), putSegmentMetadata,
        getScopeEpoch: vi.fn(async () => 0),
      } } as unknown as TtsPlaybackStorage,
    };
    if (generationExtent === 'document') {
      await expect(generateExplicitTtsPlaybackSegments(missing)).rejects.toMatchObject({ code: 'OPENAI_SPEECH_RETIRED' });
    } else {
      await generateExplicitTtsPlaybackSegments(missing);
      expect(onRetiredProviderGap).toHaveBeenCalledTimes(1);
    }
    expect(putSegmentMetadata).not.toHaveBeenCalled();
    // A bracket-filtered source segment has no speech to synthesize; its
    // historical silence error should settle normally, not wait on a lease.
    onRetiredProviderGap.mockClear();
    const onSegmentErrored = vi.fn(async () => undefined);
    await generateExplicitTtsPlaybackSegments({
      ...missing,
      request: { ...missing.request, settingsJson: { ...(missing.request.settingsJson as object),
        speechText: { citations: true, brackets: 'off' } } },
      segments: [{ ordinal: 0, text: '[12]', locator: { readerType: 'html', location: '1' } }],
      onSegmentErrored,
    });
    expect(onSegmentErrored).toHaveBeenCalledExactlyOnceWith(0);
    expect(onRetiredProviderGap).not.toHaveBeenCalled();
    expect(putSegmentMetadata).not.toHaveBeenCalled();
    expect(mocks.generateTTSBuffer).not.toHaveBeenCalled();
    expect(consumeUsage).not.toHaveBeenCalled();
    expect(putAudioObject).not.toHaveBeenCalled();
  });

  test.each(['af_heart', 'clone:7e94cb5c-1032-44b8-84ee-8a7a6f99d629'])('does not charge or require a voice reference for cached audio (%s)', async (voice) => {
    const consumeUsage = vi.fn(async () => ({ allowed: true }));
    const onSegmentCompleted = vi.fn(async () => undefined);
    const playbackStorage = {
      artifacts: {
        readSegmentMetadata: vi.fn(async () => null),
        putSegmentMetadata: vi.fn(async () => 'sidecar-0'),
        getScopeEpoch: vi.fn(async () => 0),
      },
    } as unknown as TtsPlaybackStorage;

    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    await generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-cached',
        userId: 'user-1',
        storageUserId: 'user-1',
        documentId: 'document-1',
        documentVersion: 1,
        readerType: 'html',
        settingsHash: 'settings-1',
        settingsJson: {
          providerRef: 'local-kokoro', providerType: 'custom-openai', ttsModel: 'kokoro',
          voice, nativeSpeed: 1, ttsInstructions: '', language: 'en',
        },
        planning: {},
        planObjectKey: 'plan-key',
      },
      sessionInstanceId: 'instance-cached',
      s3Prefix: 'openreader',
      segments: [{
        ordinal: 0,
        segmentKey: 'segment-0',
        text: 'Already generated.',
        locator: { readerType: 'html', location: '1' },
      }],
      putAudioObject: vi.fn(async () => undefined),
      audioObjectExists: vi.fn(async () => true),
      playbackStorage,
      synthesisTimeoutMs: 30_000,
      consumeUsage,
      onSegmentCompleted,
    });

    expect(consumeUsage).not.toHaveBeenCalled();
    expect(mocks.generateTTSBuffer).not.toHaveBeenCalled();
    expect(onSegmentCompleted).toHaveBeenCalledTimes(1);
  });
});
