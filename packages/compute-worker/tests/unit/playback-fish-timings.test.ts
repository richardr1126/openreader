import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { TtsPlaybackSegmentMetadata, TtsPlaybackStorage } from '../../src/playback/storage';

const mocks = vi.hoisted(() => ({
  provider: 'fish-audio' as 'fish-audio' | 'openrouter',
  generateTimedTTS: vi.fn(),
  runAlignment: vi.fn(async () => ({ alignments: [] })),
}));

vi.mock('@openreader/tts/generate', () => ({ generateTimedTTS: mocks.generateTimedTTS }));
vi.mock('@openreader/tts/segments', async (importOriginal) => ({
  ...await importOriginal<typeof import('@openreader/tts/segments')>(),
  probeAudioDurationMsFromBuffer: vi.fn(async () => 1_000),
}));
vi.mock('../../src/inference/runtime', () => ({ runWhisperAlignmentFromAudioBuffer: mocks.runAlignment }));
vi.mock('../../src/jobs/tts-credential-broker', () => ({
  resolveTtsCredentialsFromBroker: vi.fn(async () => ({
    providerRef: 'fish-audio', providerType: mocks.provider, apiKey: 'test-key', baseUrl: null,
    defaultModel: mocks.provider === 'fish-audio' ? 's3-pro-free' : 'fish-audio/s3-pro:free', defaultInstructions: null,
  })),
}));

async function generate() {
  const writes: TtsPlaybackSegmentMetadata[] = [];
  let sidecar: TtsPlaybackSegmentMetadata | null = null;
  const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
  await generateExplicitTtsPlaybackSegments({
    request: {
      sessionId: 'session-1', userId: 'user-1', storageUserId: 'user-1', documentId: 'document-1',
      documentVersion: 1, readerType: 'html', settingsHash: 'settings-1', planObjectKey: 'plan-key',
      generationExtent: 'window', planning: {},
      settingsJson: { providerRef: 'fish-audio', providerType: mocks.provider,
        ttsModel: mocks.provider === 'fish-audio' ? 's3-pro-free' : 'fish-audio/s3-pro:free',
        voice: 'default', nativeSpeed: 1, ttsInstructions: '', language: 'en' },
    },
    sessionInstanceId: 'instance-1', s3Prefix: 'openreader',
    segments: [{ ordinal: 2, text: "It's 8:26 now.", locator: { readerType: 'html', location: '1' } }],
    putAudioObject: vi.fn(async () => undefined), audioObjectExists: vi.fn(async () => false),
    playbackStorage: { artifacts: {
      readSegmentMetadata: async () => sidecar,
      putSegmentMetadata: async (metadata: TtsPlaybackSegmentMetadata) => {
        sidecar = metadata;
        writes.push(metadata);
        return 'sidecar';
      },
      getScopeEpoch: async () => 0,
    } } as unknown as TtsPlaybackStorage,
    synthesisTimeoutMs: 30_000,
  });
  return writes.filter((write) => write.status === 'completed');
}

describe.each(['fish-audio', 'openrouter'] as const)('Fish segment timing via %s', (provider) => {
  beforeAll(async () => {
    await import('../../src/jobs/playback/segment-generation');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.provider = provider;
  });

  test('stores Fish\'s word timings with the audio and never runs Whisper', async () => {
    // Fish drops the apostrophe and splits the time; the words still map onto the text.
    mocks.generateTimedTTS.mockResolvedValueOnce({ audio: Buffer.from('fish-mp3'), words: [
      { word: 'Its', start: 0.1, end: 0.3 },
      { word: '8', start: 0.3, end: 0.6 },
      { word: '26', start: 0.6, end: 1 },
      { word: 'now', start: 1, end: 1.2 },
    ] });
    const [completed, ...rest] = await generate();
    expect(rest).toEqual([]);
    expect(mocks.generateTimedTTS).toHaveBeenCalledWith(expect.objectContaining({ provider, text: "It's 8:26 now." }),
      expect.any(AbortSignal), expect.anything());
    expect(mocks.runAlignment).not.toHaveBeenCalled();
    expect(completed?.alignment).toMatchObject({ sentenceIndex: 2, words: [
      { charStart: 0, charEnd: 4, startSec: 0.1, endSec: 0.3 },
      { charStart: 5, charEnd: 9, startSec: 0.3, endSec: 0.6 },
      { charStart: 5, charEnd: 9, startSec: 0.6, endSec: 1 },
      { charStart: 10, charEnd: 13, startSec: 1, endSec: 1.2 },
    ] });
  });

  test('falls back to Whisper when Fish returns no timings', async () => {
    mocks.generateTimedTTS.mockResolvedValueOnce({ audio: Buffer.from('fish-mp3') });
    const [completed] = await generate();
    expect(completed?.alignment).toBeNull();
    expect(mocks.runAlignment).toHaveBeenCalledOnce();
  });
});
