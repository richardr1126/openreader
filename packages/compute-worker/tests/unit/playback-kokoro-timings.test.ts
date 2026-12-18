import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { MP3_ENCODER_DELAY_SEC } from '@openreader/tts/audio-format';
import type { TtsPlaybackSegmentMetadata, TtsPlaybackStorage } from '../../src/playback/storage';

const mocks = vi.hoisted(() => ({
  prepareKokoro: vi.fn(async () => undefined),
  generateTimedTTS: vi.fn(async () => ({ audio: Buffer.from('provider-mp3') })),
  synthesizeKokoro: vi.fn(async () => ({
    wav: Buffer.from('kokoro-wav'),
    words: [
      { word: 'Hello,', start: 0.05, end: 0.4 },
      { word: 'world.', start: 0.45, end: 0.9 },
    ],
  })),
  normalizeToMp3: vi.fn(async () => Buffer.from('kokoro-mp3')),
  assembleStandalonePlaybackAudio: vi.fn(async (_input: Buffer[], _pause: number, format: string) => Buffer.from(`kokoro-${format}`)),
  runAlignment: vi.fn(),
}));

vi.mock('@openreader/tts/generate', () => ({ generateTimedTTS: mocks.generateTimedTTS }));
vi.mock('@openreader/tts/audio-format', async (importOriginal) => ({
  ...await importOriginal<typeof import('@openreader/tts/audio-format')>(),
  normalizeToMp3: mocks.normalizeToMp3,
  assembleStandalonePlaybackAudio: mocks.assembleStandalonePlaybackAudio,
  readFlacDurationMs: vi.fn(() => 1_000),
  readWaveSpeechAudio: vi.fn(() => ({ samples: 24000, sampleRateHz: 24000 })),
  readOggOpusSpeechAudio: vi.fn(() => ({ samples: 48000, sampleRateHz: 48000 })),
}));
vi.mock('@openreader/tts/segments', async (importOriginal) => ({
  ...await importOriginal<typeof import('@openreader/tts/segments')>(),
  probeAudioDurationMsFromBuffer: vi.fn(async () => 1_000),
}));
vi.mock('../../src/inference/kokoro/engine', () => ({
  prepareKokoro: mocks.prepareKokoro,
  synthesizeKokoro: mocks.synthesizeKokoro,
}));
vi.mock('../../src/inference/runtime', () => ({ runWhisperAlignmentFromAudioBuffer: mocks.runAlignment }));
vi.mock('../../src/jobs/tts-credential-broker', () => ({
  resolveTtsCredentialsFromBroker: vi.fn(async () => ({
    providerRef: 'kokoro-local',
    providerType: 'kokoro-local',
    apiKey: '',
    baseUrl: null,
    defaultModel: 'kokoro',
    defaultInstructions: null,
  })),
}));

describe('local Kokoro segment timing', () => {
  beforeAll(async () => {
    await import('../../src/jobs/playback/segment-generation');
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test.each([
    { format: 'mp3', text: 'Hello, world.', omitted: false },
    { format: 'flac', text: 'Hello, world.', omitted: false },
    { format: 'flac', text: '[12]', omitted: true },
    { format: 'wav', text: 'Hello, world.', omitted: false },
    { format: 'opus', text: 'Hello, world.', omitted: false },
    { format: 'wav', text: '[12]', omitted: true },
    { format: 'opus', text: '[12]', omitted: true },
  ] as const)('stores Kokoro $format without Whisper ($text)', async ({ format, text, omitted }) => {
    let sidecar: TtsPlaybackSegmentMetadata | null = null;
    const writes: TtsPlaybackSegmentMetadata[] = [];
    const putAudioObject = vi.fn(async () => undefined);
    const onModelDownloadProgress = vi.fn();
    const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
    await generateExplicitTtsPlaybackSegments({
      request: {
        sessionId: 'session-1', userId: 'user-1', storageUserId: 'user-1', documentId: 'document-1',
        documentVersion: 1, readerType: 'html', settingsHash: 'settings-1', planObjectKey: 'plan-key',
        generationExtent: 'window', planning: {},
        settingsJson: { providerRef: 'kokoro-local', providerType: 'kokoro-local', ttsModel: 'kokoro',
          voice: 'af_heart', nativeSpeed: 1.2, ttsInstructions: '', language: 'en',
          ...(omitted ? { speechText: { citations: true, brackets: 'off' } } : {}),
          ...(format !== 'mp3' ? { audioStorageFormat: format } : {}) },
      },
      sessionInstanceId: 'instance-1', s3Prefix: 'openreader',
      segments: [{ ordinal: 3, text, locator: { readerType: 'html', location: '1' } }],
      putAudioObject, audioObjectExists: vi.fn(async () => false),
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
      onModelDownloadProgress,
    });

    if (omitted) {
      expect(mocks.prepareKokoro).not.toHaveBeenCalled();
      expect(mocks.synthesizeKokoro).not.toHaveBeenCalled();
      expect(mocks.runAlignment).not.toHaveBeenCalled();
      expect(mocks.assembleStandalonePlaybackAudio).toHaveBeenCalledOnce();
      expect(mocks.assembleStandalonePlaybackAudio.mock.calls[0]?.[0][0]?.subarray(0, 4).toString()).toBe('RIFF');
      expect(putAudioObject).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(new RegExp(`\\.${format}$`)),
        Buffer.from(`kokoro-${format}`), format);
      expect(writes.find(write => write.status === 'completed')).toMatchObject({
        audioFormat: format, alignment: { sentence: text, words: [] },
      });
      expect(writes.some(write => write.status === 'error')).toBe(false);
      return;
    }
    expect(mocks.synthesizeKokoro).toHaveBeenCalledWith(
      { text: 'Hello, world.', voice: 'af_heart', speed: 1.2 },
      expect.any(AbortSignal),
      onModelDownloadProgress,
    );
    expect(mocks.prepareKokoro).toHaveBeenCalledWith(onModelDownloadProgress, 'af_heart');
    expect(mocks.prepareKokoro.mock.invocationCallOrder[0]).toBeLessThan(mocks.synthesizeKokoro.mock.invocationCallOrder[0]!);
    expect(mocks.generateTimedTTS).not.toHaveBeenCalled();
    expect(putAudioObject).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(new RegExp(`\\.${format}$`)),
      Buffer.from(`kokoro-${format}`), format);
    expect(mocks.normalizeToMp3).toHaveBeenCalledTimes(format === 'mp3' ? 1 : 0);
    expect(mocks.assembleStandalonePlaybackAudio).toHaveBeenCalledTimes(format === 'mp3' ? 0 : 1);
    expect(mocks.runAlignment).not.toHaveBeenCalled();

    // Only the MP3 path has encoder delay.
    const completed = writes.find((write) => write.status === 'completed');
    expect(completed?.alignment).toMatchObject({
      sentence: 'Hello, world.',
      sentenceIndex: 3,
      words: [
        { text: 'Hello,', charStart: 0, charEnd: 6 },
        { text: 'world.', charStart: 7, charEnd: 13 },
      ],
    });
    const words = completed!.alignment!.words;
    const delay = format === 'mp3' ? MP3_ENCODER_DELAY_SEC : 0;
    expect(completed?.audioFormat).toBe(format);
    expect(words[0]!.startSec).toBeCloseTo(0.05 + delay);
    expect(words[1]!.endSec).toBeCloseTo(0.9 + delay);
  });
});
