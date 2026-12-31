import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { TtsPlaybackSegmentMetadata, TtsPlaybackStorage } from '../../src/playback/storage';

const mocks = vi.hoisted(() => ({
  providerType: 'fish-audio',
  model: 's3-pro-free',
  generateTimedTTS: vi.fn(async (_request: { text: string }) => ({ audio: Buffer.from('mp3') })),
}));

vi.mock('@openreader/tts/generate', () => ({ generateTimedTTS: mocks.generateTimedTTS }));
vi.mock('@openreader/tts/segments', async (importOriginal) => ({
  ...await importOriginal<typeof import('@openreader/tts/segments')>(),
  probeAudioDurationMsFromBuffer: vi.fn(async () => 1_000),
}));
vi.mock('../../src/inference/runtime', () => ({ runWhisperAlignmentFromAudioBuffer: vi.fn(async () => ({ alignments: [] })) }));
vi.mock('../../src/jobs/tts-credential-broker', () => ({
  resolveTtsCredentialsFromBroker: vi.fn(async () => ({
    providerRef: 'speech', providerType: mocks.providerType, apiKey: 'test-key', baseUrl: null,
    defaultModel: mocks.model, defaultInstructions: null,
  })),
}));

/** Generates two passages and returns the text each was spoken from and its saved audio key. */
async function generate(providerType: string, model = 's3-pro-free') {
  mocks.providerType = providerType;
  mocks.model = model;
  mocks.generateTimedTTS.mockClear();
  const sidecars = new Map<number, TtsPlaybackSegmentMetadata>();
  const putAudioObject = vi.fn(async () => undefined);
  const { generateExplicitTtsPlaybackSegments } = await import('../../src/jobs/playback/segment-generation');
  await generateExplicitTtsPlaybackSegments({
    request: {
      sessionId: 'session-1', userId: 'user-1', storageUserId: 'user-1', documentId: 'document-1',
      documentVersion: 1, readerType: 'html', settingsHash: 'settings-1', planObjectKey: 'plan-key',
      generationExtent: 'window', planning: {},
      settingsJson: { providerRef: 'speech', providerType, ttsModel: model, voice: 'default',
        nativeSpeed: 1, ttsInstructions: '', language: 'en' },
    },
    sessionInstanceId: 'instance-1', s3Prefix: 'openreader',
    segments: [
      { ordinal: 0, text: '[The captain] said dry air [12] sinks.', locator: { readerType: 'html', location: '1' } },
      { ordinal: 1, text: 'No brackets (here) at all.', locator: { readerType: 'html', location: '2' } },
    ],
    putAudioObject, audioObjectExists: vi.fn(async () => false),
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
  const spoken = mocks.generateTimedTTS.mock.calls.map(([request]) => request.text);
  const keys = (putAudioObject.mock.calls as unknown as [string][]).map(([key]) => key);
  return { spoken, keys };
}

describe('Fish Audio playback of bracketed text', () => {
  beforeAll(async () => {
    await import('../../src/jobs/playback/segment-generation');
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('speaks the words in square brackets and keeps saved audio names', async () => {
    const fish = await generate('fish-audio');
    const other = await generate('custom-openai');
    expect(fish.spoken).toEqual([' The captain  said dry air  12  sinks.', 'No brackets (here) at all.']);
    expect(other.spoken).toEqual(['[The captain] said dry air [12] sinks.', 'No brackets (here) at all.']);
    // Same settings scope in both runs: audio stays named by the passage as written.
    expect(fish.keys).toHaveLength(2);
    expect(fish.keys).toEqual(other.keys);
  });

  test('speaks them with Fish models through OpenRouter, and only those', async () => {
    const fish = await generate('openrouter', 'fish-audio/s2.1-pro-free:free');
    const other = await generate('openrouter', 'openai/gpt-4o-mini-tts');
    expect(fish.spoken).toEqual([' The captain  said dry air  12  sinks.', 'No brackets (here) at all.']);
    expect(other.spoken).toEqual(['[The captain] said dry air [12] sinks.', 'No brackets (here) at all.']);
  });

  test('speaks them with Fish models through TrustedRouter, and only those', async () => {
    const fish = await generate('trustedrouter', 'fish-audio/s2.1-pro');
    const other = await generate('trustedrouter', 'x-ai/grok-voice-tts-1.0');
    expect(fish.spoken).toEqual([' The captain  said dry air  12  sinks.', 'No brackets (here) at all.']);
    expect(other.spoken).toEqual(['[The captain] said dry air [12] sinks.', 'No brackets (here) at all.']);
  });
});
