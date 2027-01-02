import { expect, test, vi } from 'vitest';
import { getCbrSilenceSecond, parseMp3FrameLengths } from '@openreader/tts/audio-format';
import { stripId3Tag } from '../../src/jobs/playback/ffmpeg-export';
import type { TtsPlaybackSegmentMetadata, TtsPlaybackStorage } from '../../src/playback/storage';
import type { TtsPlaybackSegmentInput } from '../../src/jobs/playback/plan';

const mocks = vi.hoisted(() => ({
  generateTimedTTS: vi.fn(),
}));
vi.mock('@openreader/tts/generate', () => ({ generateTimedTTS: mocks.generateTimedTTS }));
vi.mock('../../src/inference/runtime', () => ({ runWhisperAlignmentFromAudioBuffer: vi.fn(async () => ({ alignments: [] })) }));
vi.mock('../../src/jobs/tts-credential-broker', () => ({
  resolveTtsCredentialsFromBroker: vi.fn(async () => ({
    providerRef: 'speech', providerType: 'custom-openai', apiKey: 'test-key',
    baseUrl: null, defaultModel: 'test', defaultInstructions: null,
  })),
}));

async function generate(segments: TtsPlaybackSegmentInput[]) {
  const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
  const sidecars = new Map<number, TtsPlaybackSegmentMetadata>();
  const audio = new Map<string, Buffer>();
  const consumeUsage = vi.fn(async (_request: { characters: number }) => ({ allowed: true }));
  await generateExplicitTtsPlaybackSegments({
    request: {
      sessionId: 'ruby', userId: 'user', storageUserId: 'user', documentId: 'a'.repeat(64),
      documentVersion: 1, readerType: 'epub', settingsHash: 'settings', planObjectKey: 'plan',
      generationExtent: 'window', planning: {},
      settingsJson: { providerRef: 'speech', providerType: 'custom-openai', ttsModel: 'test',
        voice: 'default', nativeSpeed: 1, ttsInstructions: '', language: 'ja' },
    },
    sessionInstanceId: 'instance', s3Prefix: 'test', segments, consumeUsage,
    putAudioObject: async (key, body) => { audio.set(key, body); },
    audioObjectExists: async key => audio.has(key),
    playbackStorage: { artifacts: {
      readSegmentMetadata: async ({ ordinal }: { ordinal: number }) => sidecars.get(ordinal) ?? null,
      putSegmentMetadata: async (metadata: TtsPlaybackSegmentMetadata) => {
        sidecars.set(metadata.ordinal, metadata);
        return 'sidecar';
      },
      getScopeEpoch: async () => 0,
    } } as unknown as TtsPlaybackStorage,
    synthesisTimeoutMs: 30_000,
  });
  return { sidecars, audio, consumeUsage };
}

test('ruby plan speech reaches synthesis, aligns to the original source, and silent segments emit valid MP3 without using provider quota', async () => {
  const mp3 = stripId3Tag(await getCbrSilenceSecond());
  mocks.generateTimedTTS.mockImplementation(async ({ text }: { text: string }) => ({
    audio: mp3, words: [{ word: text, start: 0, end: 1 }],
  }));
  const ruby: TtsPlaybackSegmentInput = {
    ordinal: 0, segmentKey: 'same-source-key', text: '身体からだ',
    rubyOmittedRanges: [[0, 2]], locator: { readerType: 'epub', spineIndex: 0, spineHref: 'a.xhtml', charOffset: 0 },
  };
  const baseOnly: TtsPlaybackSegmentInput = {
    ordinal: 1, segmentKey: 'split-source-key', text: '漢字',
    rubyOmittedRanges: [[0, 2]], locator: { readerType: 'epub', spineIndex: 0, spineHref: 'a.xhtml', charOffset: 5 },
  };
  const result = await generate([ruby, baseOnly]);
  expect(mocks.generateTimedTTS).toHaveBeenCalledTimes(1);
  expect(mocks.generateTimedTTS.mock.calls[0][0].text).toBe('からだ');
  expect(result.consumeUsage).toHaveBeenCalledTimes(1);
  expect(result.consumeUsage.mock.calls[0][0]).toMatchObject({ characters: 3 });
  const spoken = result.sidecars.get(0)!;
  expect(spoken).toMatchObject({
    status: 'completed',
    alignment: { sentence: '身体からだ', words: [{ text: 'からだ', charStart: 2, charEnd: 5 }] },
  });
  const silent = result.sidecars.get(1)!;
  expect(silent).toMatchObject({ status: 'completed', alignment: { sentence: '漢字', words: [] } });
  expect(silent.durationMs).toBeGreaterThan(0);
  expect(parseMp3FrameLengths(result.audio.get(silent.audioKey)!)).toHaveLength(2);

  // Same document, settings, source and ordinal; changed spoken text has
  // a distinct content-addressed audio key. Legacy plans keep their old key.
  const { rubyOmittedRanges: _ruby, ...legacy } = ruby;
  const old = await generate([legacy]);
  expect(old.sidecars.get(0)?.audioKey).not.toBe(spoken.audioKey);
});
