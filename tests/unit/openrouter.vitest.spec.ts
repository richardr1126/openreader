import { afterEach, describe, expect, test, vi } from 'vitest';
import { buildTTSCacheKey, generateTimedTTS, generateTTSBuffer } from '@openreader/tts/generate';
import { buildTtsSegmentSettingsHash } from '@openreader/tts/segments';
import { FISH_AUDIO_VOICES, getDefaultVoices, resolveProviderModels } from '@openreader/tts/provider-catalog';
import { resolveTtsProviderModelPolicy } from '@openreader/tts/provider-policy';
import { parseTtsCredentialBrokerResponse } from '@openreader/tts/credential-broker';
import { OPENROUTER_DEFAULT_MODEL, normalizeOpenRouterOptions, openRouterCapabilities, parseOpenRouterModels, pcmToWav, resolveEffectiveOpenRouterOptions } from '@openreader/tts/openrouter';
import { parseTtsSegmentSettings } from '../../src/lib/server/tts/playback-request';

vi.mock('@openreader/tts/audio-format', () => ({
  MP3_ENCODER_DELAY_SEC: 0.025,
  normalizeToMp3: vi.fn(async (audio: Buffer) => audio), appendCbrSilence: vi.fn(async (audio: Buffer) => audio),
}));
afterEach(() => vi.unstubAllGlobals());
const request = { provider: 'openrouter', apiKey: 'synthetic-secret', text: 'A short speech sample.', voice: FISH_AUDIO_VOICES[0].id, speed: 1 };
const settings = { providerRef: 'router-instance', providerType: 'openrouter' as const, ttsModel: OPENROUTER_DEFAULT_MODEL, voice: request.voice, nativeSpeed: 1 };

describe('OpenRouter speech', () => {
  test('discovers all speech models and retains variant IDs and missing voice metadata', () => {
    const models = parseOpenRouterModels({ data: [
      { id: OPENROUTER_DEFAULT_MODEL, name: 'Free Fish', architecture: { output_modalities: ['speech'] }, supported_voices: null },
      { id: 'new/speech', name: 'New model', architecture: { output_modalities: ['speech'] }, supported_voices: ['new-voice'] },
      { id: 'text/model', name: 'Text', architecture: { output_modalities: ['text'] } },
    ] });
    expect(models).toHaveLength(2);
    expect(resolveProviderModels('openrouter', { openRouterModels: models }).map(m => m.id)).toEqual([OPENROUTER_DEFAULT_MODEL, 'new/speech', 'custom']);
    expect(getDefaultVoices('openrouter', OPENROUTER_DEFAULT_MODEL)).toEqual([...FISH_AUDIO_VOICES.map(v => v.id), 'default']);
    expect(getDefaultVoices('openrouter', 'new/speech')).toEqual([]);
    expect(getDefaultVoices('openrouter', 'bytedance-seed/seed-audio-1-0')).toEqual(['default']);
  });

  test.each([
    ['fish-audio/s1', true, true, 'mp3'], ['fish-audio/drama-3', true, true, 'mp3'],
    ['fish-audio/s2-pro', true, true, 'mp3'], [OPENROUTER_DEFAULT_MODEL, true, true, 'mp3'],
    ['fish-audio/s2.1-pro', true, true, 'mp3'], ['openai/gpt-4o-mini-tts-2025-12-15', true, true, 'mp3'],
    ['google/gemini-3.8-flash-lite-tts', true, false, 'pcm'], ['google/gemini-3.1-flash-tts-preview', true, false, 'pcm'],
    ['heygen/heygen-voice-1', false, false, 'pcm'], ['elevenlabs/eleven-v4', false, false, 'mp3'],
    ['microsoft/mai-voice-2.1', false, false, 'mp3'], ['deepgram/flux-tts', false, false, 'mp3'],
    ['qwen/qwen-audio-3.0-tts-plus', false, false, 'mp3'], ['minimax/speech-2.8-hd', false, false, 'mp3'],
    ['x-ai/grok-voice-tts-1.0', false, false, 'mp3'], ['canopylabs/orpheus-3b-0.1-ft', false, false, 'mp3'],
    ['sesame/csm-1b', false, false, 'mp3'], ['hexgrad/kokoro-82m', false, false, 'mp3'],
    ['mistralai/voxtral-mini-tts-3-0', false, false, 'mp3'], ['bytedance-seed/seed-audio-1-0', false, true, 'mp3'],
  ])('resolves %s controls and wire format', (model, instructions, speed, format) => {
    const p = resolveTtsProviderModelPolicy({ providerRef: 'router', providerType: 'openrouter', model: String(model) });
    expect(p.supportsInstructions).toBe(instructions); expect(p.supportsNativeModelSpeed).toBe(speed);
    expect(p.isKokoroModel).toBe(false); expect(openRouterCapabilities(String(model)).format).toBe(format);
  });

  test('sends Fish instructions once through OpenRouter, options nested by slug and no endpoint override', async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2]))); vi.stubGlobal('fetch', fetchMock);
    await generateTTSBuffer({ ...request, text: 'Wire options sample', instructions: 'Warm narration', baseUrl: 'https://wrong.example',
      modelOptions: '{"provider":{"options":{"fish-audio":{"temperature":0.7}}}}' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://openrouter.ai/api/v1/audio/speech'); expect(init.redirect).toBe('error');
    expect(JSON.parse(String(init.body))).toEqual({ model: OPENROUTER_DEFAULT_MODEL, input: 'Wire options sample', voice: request.voice,
      instructions: 'Warm narration', speed: 1, response_format: 'mp3', provider: { options: { 'fish-audio': { temperature: 0.7 } } } });
  });

  test('omits hidden instructions, unsupported speed and Automatic voice and wraps PCM', async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2]))); vi.stubGlobal('fetch', fetchMock);
    await expect(generateTTSBuffer({ ...request, model: 'heygen/heygen-voice-1', text: 'PCM sample', voice: 'nadine', instructions: 'ignored', speed: 2 }))
      .resolves.toEqual(Buffer.from(pcmToWav(new Uint8Array([1, 2]))));
    let body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body).not.toHaveProperty('instructions'); expect(body).not.toHaveProperty('speed'); expect(body.response_format).toBe('pcm');
    await generateTTSBuffer({ ...request, text: 'Automatic sample', voice: 'default' });
    body = JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body)); expect(body).not.toHaveProperty('voice');
    expect(() => pcmToWav(new Uint8Array([1]))).toThrow('invalid PCM');
  });

  test.each([OPENROUTER_DEFAULT_MODEL, 'fish-audio/s3-pro:free', 'fish-audio/s2-pro', 'fish-audio/s2.1-pro'])(
    'opts into timings for %s document audio without changing previews', async (model) => {
      const wire: Array<Record<string, unknown>> = [];
      const audio = Buffer.from([1, 2, 3]);
      vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        wire.push(body);
        return body.timestamp_granularities
          ? Response.json({ audio: audio.toString('base64'), media_type: 'audio/mpeg',
            words: [{ text: 'Hello', start: 0, end: 0.4 }, { text: 'reader', start: 0.4, end: 0.8 }] })
          : new Response(audio);
      }));
      const input = { ...request, model, text: 'Hello, reader!' };
      await expect(generateTTSBuffer(input)).resolves.toEqual(audio);
      const speech = await generateTimedTTS(input);
      expect(speech.audio).toEqual(audio);
      expect(speech.words?.map(word => word.word)).toEqual(['Hello', 'reader']);
      expect(speech.words?.[0].start).toBeCloseTo(0.025);
      expect(speech.words?.[1].end).toBeCloseTo(0.825);
      await expect(generateTimedTTS(input)).resolves.toEqual(speech);
      expect(wire).toHaveLength(2);
      expect(wire[0]).not.toHaveProperty('timestamp_granularities');
      expect(wire[1].timestamp_granularities).toEqual(['word']);
    },
  );

  test.each([
    { kind: 'missing', words: undefined },
    { kind: 'empty', words: [] },
    { kind: 'partial', words: [{ text: 'Incomplete', start: 0, end: 0.5 }] },
    { kind: 'invalid', words: [{ text: 'Incomplete timing', start: -1, end: 0.5 }] },
  ])('keeps returned audio for $kind timings and leaves alignment to Whisper', async ({ kind, words }) => {
    const audio = Buffer.from([8, 9]);
    const fetchMock = vi.fn(async () => Response.json({ audio: audio.toString('base64'), words }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateTimedTTS({ ...request, text: 'Incomplete timing', voice: kind }))
      .resolves.toEqual({ audio });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  test('falls back to plain audio when timing routing is rejected and keeps privacy options', async () => {
    const wire: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      wire.push(body);
      return body.timestamp_granularities ? new Response(null, { status: 404 }) : new Response(new Uint8Array([4, 5]));
    }));
    await expect(generateTimedTTS({ ...request, text: 'No timed route',
      modelOptions: '{"provider":{"zdr":true,"data_collection":"deny"}}' }))
      .resolves.toEqual({ audio: Buffer.from([4, 5]) });
    expect(wire).toHaveLength(2);
    expect(wire[0].timestamp_granularities).toEqual(['word']);
    expect(wire[1]).not.toHaveProperty('timestamp_granularities');
    expect(wire[1].provider).toMatchObject({ zdr: true, data_collection: 'deny' });
    expect(wire[0].provider).toEqual(wire[1].provider);
  });

  test('keeps unknown models and multi-request passages on the original audio path', async () => {
    const fetchMock = vi.fn(async (_url, init: RequestInit) => {
      expect(JSON.parse(String(init.body))).not.toHaveProperty('timestamp_granularities');
      return new Response(new Uint8Array([4, 5]));
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateTimedTTS({ ...request, model: 'fish-audio/unknown', text: 'Unsupported model' }))
      .resolves.toEqual({ audio: Buffer.from([4, 5]) });
    await expect(generateTimedTTS({ ...request, text: 'longer '.repeat(148) }))
      .resolves.toEqual({ audio: Buffer.from([4, 5, 4, 5]) });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test('canonical options participate in playback and upstream cache identity and survive request parsing', () => {
    const a = normalizeOpenRouterOptions('{"provider":{"options":{"fish-audio":{"top_p":0.5,"temperature":0.7}}}}', OPENROUTER_DEFAULT_MODEL);
    const b = normalizeOpenRouterOptions('{"provider":{"options":{"fish-audio":{"temperature":0.7,"top_p":0.5}}}}', OPENROUTER_DEFAULT_MODEL);
    expect(a).toBe(b);
    expect(buildTTSCacheKey({ ...request, modelOptions: a })).toBe(buildTTSCacheKey({ ...request, modelOptions: b }));
    expect(buildTTSCacheKey({ ...request, modelOptions: a })).not.toBe(buildTTSCacheKey(request));
    expect(buildTtsSegmentSettingsHash({ ...settings, ttsModelOptions: a })).not.toBe(buildTtsSegmentSettingsHash(settings));
    expect(parseTtsSegmentSettings({ ...settings, ttsModelOptions: a })?.ttsModelOptions).toBe(a);
    expect(normalizeOpenRouterOptions(a, 'other/model')).toBe('');
    expect(() => normalizeOpenRouterOptions('{"provider":{"options":{"fish-audio":{"api_key":"bad"}}}}', OPENROUTER_DEFAULT_MODEL)).toThrow('Credentials');
    expect(() => normalizeOpenRouterOptions('{"input_references":[{"type":"input_audio","input_audio":{"url":"http://localhost/x"}}]}', OPENROUTER_DEFAULT_MODEL)).toThrow('HTTPS');
  });

  test('user options replace provider defaults, which apply only to their own model', () => {
    const shared = normalizeOpenRouterOptions('{"provider":{"options":{"fish-audio":{"temperature":0.4}}}}', OPENROUTER_DEFAULT_MODEL);
    const own = normalizeOpenRouterOptions('{"provider":{"options":{"fish-audio":{"temperature":0.9}}}}', OPENROUTER_DEFAULT_MODEL);
    expect(resolveEffectiveOpenRouterOptions(OPENROUTER_DEFAULT_MODEL, '', shared)).toBe(shared);
    expect(resolveEffectiveOpenRouterOptions(OPENROUTER_DEFAULT_MODEL, own, shared)).toBe(own);
    expect(resolveEffectiveOpenRouterOptions('openai/gpt-4o-mini-tts', '', shared)).toBe('');
  });

  test('broker responses carry provider model options and tolerate an app that predates them', () => {
    const response = { providerRef: 'router', providerType: 'openrouter', apiKey: 'k', baseUrl: null, defaultModel: OPENROUTER_DEFAULT_MODEL, defaultInstructions: null };
    expect(parseTtsCredentialBrokerResponse(response)?.defaultModelOptions).toBeNull();
    expect(parseTtsCredentialBrokerResponse({ ...response, defaultModelOptions: '{"model":"x"}' })?.defaultModelOptions).toBe('{"model":"x"}');
    expect(parseTtsCredentialBrokerResponse({ ...response, defaultModelOptions: 7 })).toBeNull();
  });

  test('propagates upstream failure without echoing secrets or switching models', async () => {
    const fetchMock = vi.fn(async () => new Response('synthetic-secret upstream echo', { status: 402 })); vi.stubGlobal('fetch', fetchMock);
    await expect(generateTTSBuffer({ ...request, text: 'Rejected speech' })).rejects.toMatchObject({ status: 402, message: 'OpenRouter has no remaining credit for this API key.' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
