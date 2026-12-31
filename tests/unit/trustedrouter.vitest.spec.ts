import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getDefaultVoices, isBuiltInTtsProviderId, resolveProviderModels } from '@openreader/tts/provider-catalog';
import { defaultBaseUrlForProviderType, resolveProviderDefaults, resolveTtsProviderModelPolicy } from '@openreader/tts/provider-policy';
import { parseTtsCredentialBrokerResponse } from '@openreader/tts/credential-broker';
import { pcmToWav } from '@openreader/tts/openrouter';
import { TRUSTEDROUTER_DEFAULT_MODEL, parseTrustedRouterModels } from '@openreader/tts/trustedrouter';
import { runProviderCheck, type ProviderCheckDeps } from '../../src/lib/server/admin/provider-check';

vi.mock('@openreader/tts/audio-format', () => ({
  MP3_ENCODER_DELAY_SEC: 0.025,
  normalizeToMp3: vi.fn(async (audio: Buffer) => audio), appendCbrSilence: vi.fn(async (audio: Buffer) => audio),
}));

const entry = (id: string, speech: unknown, voices: unknown = ['default']) => ({
  id, name: `Name of ${id}`, architecture: { output_modalities: ['speech'] }, supported_voices: voices, trustedrouter: { speech },
});
const fixed = { min: 1, max: 1, default: 1 };
const CATALOG = { data: [
  entry(TRUSTEDROUTER_DEFAULT_MODEL, { response_formats: ['mp3', 'pcm'], max_input_characters: 60000, speed: { min: 0.7, max: 1.5, default: 1 } }, ['eve', 'ara']),
  entry('hexgrad/kokoro-82m', { response_formats: ['wav'], max_input_characters: 256, speed: fixed }),
  entry('google/gemini-3.1-flash-tts-preview', { response_formats: ['pcm'], max_input_characters: 8192, speed: fixed }, ['Zephyr']),
  { id: 'text/model', name: 'Text', architecture: { output_modalities: ['text'] } },
] };
const request = { provider: 'trustedrouter', apiKey: 'synthetic-secret', text: 'A short speech sample.', voice: 'eve', speed: 1 };

/** The catalog and each synthesized sample are cached per module, so every test loads its own. */
let generateTTSBuffer: typeof import('@openreader/tts/generate').generateTTSBuffer;
let resolveVoices: typeof import('@openreader/tts/voice-resolution').resolveVoices;
beforeEach(async () => {
  vi.resetModules();
  ({ generateTTSBuffer } = await import('@openreader/tts/generate'));
  ({ resolveVoices } = await import('@openreader/tts/voice-resolution'));
});
afterEach(() => vi.unstubAllGlobals());

function stubFetch(speech: (init: RequestInit) => Response, catalog: () => Response = () => Response.json(CATALOG)) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return String(url).includes('/models') ? catalog() : speech(init);
  }));
  return {
    calls,
    bodies: () => calls.filter(({ url }) => url.endsWith('/audio/speech')).map(({ init }) => JSON.parse(String(init.body))),
  };
}

describe('TrustedRouter speech', () => {
  test('lists every speech model and tolerates metadata it does not know', () => {
    const models = parseTrustedRouterModels({ data: [...CATALOG.data,
      null, 'text', { id: 7 }, { id: 'no/modality' },
      { id: 'new/plain', architecture: { output_modalities: ['speech'] } },
      { id: 'new/odd', name: 5, architecture: { output_modalities: ['speech'] }, supported_voices: ['a', 1, null], trustedrouter: { speech: { response_formats: 'mp3', max_input_characters: 'many', speed: 2 } } },
    ] });
    expect(models.map(({ id }) => id)).toEqual([TRUSTEDROUTER_DEFAULT_MODEL, 'hexgrad/kokoro-82m', 'google/gemini-3.1-flash-tts-preview', 'new/plain', 'new/odd']);
    expect(models.at(-2)).toEqual({ id: 'new/plain', name: 'new/plain', supportedVoices: null, formats: [], maxInputCharacters: null, speed: null });
    expect(models.at(-1)).toEqual({ id: 'new/odd', name: 'new/odd', supportedVoices: ['a'], formats: [], maxInputCharacters: null, speed: null });
    expect(resolveProviderModels('trustedrouter', { trustedRouterModels: models }).map(({ id }) => id)).toEqual([...models.map(({ id }) => id), 'custom']);
    expect(resolveProviderModels('trustedrouter').map(({ id }) => id)).toEqual([TRUSTEDROUTER_DEFAULT_MODEL, 'custom']);
    for (const body of [null, {}, { data: {} }]) expect(() => parseTrustedRouterModels(body)).toThrow('invalid speech catalog');
  });

  test('is a hosted provider with its own defaults, address and controls', () => {
    expect(isBuiltInTtsProviderId('trustedrouter')).toBe(true);
    expect(defaultBaseUrlForProviderType('trustedrouter')).toBe('https://api.trustedrouter.com/v1');
    expect(resolveProviderDefaults({ providerRef: 'trustedrouter' })).toMatchObject({ defaultModel: TRUSTEDROUTER_DEFAULT_MODEL, defaultVoice: 'eve', defaultModelOptions: '' });
    expect(getDefaultVoices('trustedrouter', TRUSTEDROUTER_DEFAULT_MODEL)).toContain('eve');
    expect(getDefaultVoices('trustedrouter', 'other/model')).toEqual([]);
    expect(resolveTtsProviderModelPolicy({ providerRef: 'trustedrouter', model: TRUSTEDROUTER_DEFAULT_MODEL }))
      .toMatchObject({ supportsNativeModelSpeed: true, maxNativeModelSpeed: 1.5, supportsInstructions: false, supportsCustomModel: true });
    // Models that take these controls elsewhere do not take them here.
    for (const model of ['qwen/qwen3-tts', 'hexgrad/kokoro-82m', 'fish-audio/s2.1-pro']) {
      expect(resolveTtsProviderModelPolicy({ providerRef: 'trustedrouter', model }))
        .toMatchObject({ supportsNativeModelSpeed: false, supportsInstructions: false, isKokoroModel: false, maxVoices: 1 });
    }
    expect(parseTtsCredentialBrokerResponse({ providerRef: 'mine', providerType: 'trustedrouter', apiKey: 'k', baseUrl: null, defaultModel: null, defaultInstructions: null })?.providerType).toBe('trustedrouter');
  });

  test('sends only supported fields and keeps the key out of the catalog request', async () => {
    const { calls, bodies } = stubFetch(() => new Response(new Uint8Array([1, 2])));
    await expect(generateTTSBuffer({ ...request, speed: 2, instructions: 'Warm narration', baseUrl: 'https://wrong.example',
      modelOptions: '{"provider":{"zdr":true}}' })).resolves.toEqual(Buffer.from([1, 2]));
    expect(calls.map(({ url }) => url)).toEqual(['https://api.trustedrouter.com/v1/models?output_modalities=speech', 'https://api.trustedrouter.com/v1/audio/speech']);
    expect(calls[0].init.headers).toBeUndefined();
    expect(calls[1].init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer synthetic-secret', 'Content-Type': 'application/json' } });
    expect(bodies()).toEqual([{ model: TRUSTEDROUTER_DEFAULT_MODEL, input: request.text, voice: 'eve', speed: 1.5, response_format: 'mp3' }]);
  });

  test('asks for a format the model has, wraps PCM and splits at the model’s limit', async () => {
    const { bodies } = stubFetch(() => new Response(new Uint8Array([1, 2])));
    await expect(generateTTSBuffer({ ...request, model: 'google/gemini-3.1-flash-tts-preview', voice: '', speed: 2 }))
      .resolves.toEqual(Buffer.from(pcmToWav(new Uint8Array([1, 2]))));
    expect(bodies()).toEqual([{ model: 'google/gemini-3.1-flash-tts-preview', input: request.text, voice: 'Zephyr', response_format: 'pcm' }]);

    const text = `${'x'.repeat(255)} ${'Long narration sentence. '.repeat(30)}`;
    await generateTTSBuffer({ ...request, model: 'hexgrad/kokoro-82m', voice: 'default', text });
    const pieces = bodies().slice(1);
    expect(pieces.length).toBeGreaterThan(3);
    expect(pieces.map(({ input }) => input).join('')).toBe(text);
    expect(pieces.every(({ input, response_format }) => input.length <= 256 && response_format === 'wav')).toBe(true);

    await generateTTSBuffer({ ...request, model: 'custom/unlisted', voice: 'mine+yours' });
    expect(bodies().at(-1)).toEqual({ model: 'custom/unlisted', input: request.text, voice: 'mine+yours', response_format: 'mp3' });
  });

  test('retries throttling with the same request and stops on a rejected key', async () => {
    let answers = [new Response('', { status: 429, headers: { 'Retry-After': '0.001' } }), new Response(new Uint8Array([3, 4]))];
    const { bodies } = stubFetch(() => answers.shift()!);
    await expect(generateTTSBuffer(request)).resolves.toEqual(Buffer.from([3, 4]));
    expect(bodies()).toHaveLength(2);
    expect(bodies()[0]).toEqual(bodies()[1]);

    answers = [new Response('synthetic-secret upstream echo', { status: 401 })];
    await expect(generateTTSBuffer({ ...request, text: 'Rejected speech' }))
      .rejects.toMatchObject({ status: 401, message: 'TrustedRouter rejected the API key. Check it in provider settings.' });
    expect(bodies()).toHaveLength(3);
  });

  test('offers the catalog’s voices, or the standard ones when it does not answer', async () => {
    stubFetch(() => new Response(), () => new Response('', { status: 503 }));
    await expect(resolveVoices({ provider: 'trustedrouter', model: TRUSTEDROUTER_DEFAULT_MODEL }))
      .resolves.toEqual({ voices: ['eve', 'ara', 'rex', 'sal', 'leo'], status: 'unreachable' });
    stubFetch(() => new Response());
    await expect(resolveVoices({ provider: 'trustedrouter', model: 'google/gemini-3.1-flash-tts-preview' }))
      .resolves.toEqual({ voices: ['Zephyr'], status: 'listed' });
  });

  test('checks a key against the key endpoint at TrustedRouter’s own address', async () => {
    const deps = {
      fetch: vi.fn(async () => new Response('', { status: 401 })),
      resolveVoices: vi.fn(), workerAvailable: () => true, synthesizePreview: vi.fn(),
    };
    const items = await runProviderCheck({ providerType: 'trustedrouter', baseUrl: 'https://wrong.example', apiKey: 'bad', defaultModel: '', defaultInstructions: '' },
      null, deps as unknown as ProviderCheckDeps, new AbortController().signal);
    expect(deps.fetch).toHaveBeenCalledExactlyOnceWith('https://api.trustedrouter.com/v1/key', expect.objectContaining({ headers: { Authorization: 'Bearer bad' } }));
    expect(items.at(-1)).toMatchObject({ id: 'connection', status: 'error', detail: 'api.trustedrouter.com rejected the API key.' });
  });
});
