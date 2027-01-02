import { afterEach, describe, expect, test, vi } from 'vitest';
import { parseMp3FrameLengths, readFlacSampleCount } from '@openreader/tts/audio-format';
import { pcmToWav } from '@openreader/tts/openrouter';

import {
  buildReplicateInput,
  buildTTSCacheKey,
  extractReplicateAudioUrl,
  generateTimedPlaybackFlac,
  generateTimedStandalonePlayback,
  generateTTSBuffer,
  registerLocalTtsSynthesizer,
  resolveReplicateLanguageValue,
} from '@openreader/tts/generate';

describe('replicate output URL extraction', () => {
  test('returns direct URL string output', () => {
    expect(extractReplicateAudioUrl('https://replicate.delivery/audio.mp3')).toBe(
      'https://replicate.delivery/audio.mp3'
    );
  });

  test('extracts URL from FileOutput-like objects', () => {
    const output = {
      url: () => new URL('https://replicate.delivery/file.wav'),
    };
    expect(extractReplicateAudioUrl(output)).toBe('https://replicate.delivery/file.wav');
  });

  test('extracts first URL from array outputs', () => {
    const output: unknown[] = [
      { value: 'not-a-url' },
      { toString: () => 'https://replicate.delivery/chunk-0.mp3' },
      'https://replicate.delivery/chunk-1.mp3',
    ];
    expect(extractReplicateAudioUrl(output)).toBe('https://replicate.delivery/chunk-0.mp3');
  });

  test('extracts nested URL from object outputs', () => {
    const output = {
      output: {
        audio: {
          url: 'https://replicate.delivery/nested.mp3',
        },
      },
    };
    expect(extractReplicateAudioUrl(output)).toBe('https://replicate.delivery/nested.mp3');
  });

  test('returns null for non-url outputs', () => {
    const output = { status: 'ok', value: 123 };
    expect(extractReplicateAudioUrl(output)).toBeNull();
  });

  test('allows replicate.delivery subdomains', () => {
    expect(extractReplicateAudioUrl('https://pbxt.replicate.delivery/out-0.wav')).toBe(
      'https://pbxt.replicate.delivery/out-0.wav'
    );
  });

  test('rejects URLs from non-replicate hosts (SSRF guard)', () => {
    expect(extractReplicateAudioUrl('http://169.254.169.254/latest/meta-data/')).toBeNull();
    expect(extractReplicateAudioUrl('https://evil.example.com/audio.mp3')).toBeNull();
    // a host that merely embeds the allowed host as a substring must not pass
    expect(extractReplicateAudioUrl('https://replicate.delivery.evil.com/x.mp3')).toBeNull();
    expect(extractReplicateAudioUrl({ url: () => new URL('http://localhost:6379/') })).toBeNull();
  });
});

describe('TTS upstream cache identity', () => {
  test('retains the released Inworld model identity for saved audio', () => {
    expect(buildTTSCacheKey({
      text: 'A saved Inworld passage.', voice: 'Ashley', speed: 1,
      provider: 'replicate', model: 'inworld/tts-1.5-mini', apiKey: 'test',
    })).toBe('a025f53b850fdfdd2f1f0dcb5f35eab1bef2cf93f6a5d353c3f52a0127a36f53');
  });
  test('includes language in the upstream audio cache key', () => {
    const request = {
      text: '同じ文章です。',
      voice: 'jf_alpha',
      speed: 1,
      format: 'mp3',
      model: 'kokoro',
      provider: 'custom-openai',
      apiKey: 'test',
    };

    expect(buildTTSCacheKey({ ...request, language: 'ja' }))
      .not.toBe(buildTTSCacheKey({ ...request, language: 'en' }));
  });
});

describe('renamed Replicate Inworld model', () => {
  afterEach(() => vi.unstubAllGlobals());

  test.each(['inworld/tts-1.5-mini', 'inworld/realtime-tts-1.5-mini'])(
    'executes %s through the current SDK endpoint with native rate and language', async (model) => {
      const calls: { url: string; body: Record<string, unknown> | null }[] = [];
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const body = request.method === 'POST' ? await request.json() : null;
        calls.push({ url: request.url, body });
        if (request.url.endsWith('/predictions')) {
          return new Response(JSON.stringify({ id: 'prediction1', status: 'succeeded',
            output: 'https://replicate.delivery/inworld-check.mp3' }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (request.url.startsWith('https://replicate.delivery/')) {
          // Stop after verifying SDK dispatch; no transcoding or real service.
          return new Response('', { status: 404 });
        }
        return new Response(JSON.stringify({ latest_version: { openapi_schema: {
          components: { schemas: { Input: { properties: { language: { enum: ['English', 'Spanish'] } } } } },
        } } }), { headers: { 'Content-Type': 'application/json' } });
      });
      await expect(generateTTSBuffer({ text: `Inworld endpoint check ${model}`, voice: 'Ashley', speed: 1.2,
        provider: 'replicate', model, language: 'es', apiKey: 'test-key' })).rejects.toThrow();
      const prediction = calls.find((call) => call.url.endsWith('/predictions'));
      expect(prediction?.url).toBe('https://api.replicate.com/v1/models/inworld/realtime-tts-1.5-mini/predictions');
      expect(prediction?.body?.input).toMatchObject({ voice_id: 'Ashley', speaking_rate: 1.2, language: 'Spanish' });
      expect(prediction?.body?.input).not.toHaveProperty('speed');
      expect(calls.every((call) => !call.url.includes('/inworld/tts-1.5-mini'))).toBe(true);
    },
  );
});

describe('Replicate language schema values', () => {
  test('uses language codes or advertised display names without a model table', () => {
    expect(resolveReplicateLanguageValue('ja-JP', [])).toBe('ja-JP');
    expect(resolveReplicateLanguageValue('ja-JP', ['en', 'ja', 'zh'])).toBe('ja');
    expect(resolveReplicateLanguageValue('ja-JP', ['English', 'Japanese'])).toBe('Japanese');
    expect(resolveReplicateLanguageValue('ja-JP', ['English', 'French'])).toBeNull();
  });

  test('expands a bare language to its likely region for region-only enums', () => {
    const gemini = ['en-AU', 'en-GB', 'en-US', 'ja-JP', 'pt-BR', 'pt-PT'];
    expect(resolveReplicateLanguageValue('en', gemini)).toBe('en-US');
    expect(resolveReplicateLanguageValue('en-GB', gemini)).toBe('en-GB');
    expect(resolveReplicateLanguageValue('ja', gemini)).toBe('ja-JP');
    expect(resolveReplicateLanguageValue('pt', gemini)).toBe('pt-BR');
    expect(resolveReplicateLanguageValue('fr', gemini)).toBeNull();
  });

  test.each(['alphanumericuser/kokoro-82m', `alphanumericuser/kokoro-82m:${'a'.repeat(64)}`])('rejects retired model %s without fetching or replacing it', async (model) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const request = { text: 'Hello world', voice: 'af_sarah', speed: 1.2, format: 'mp3', model, provider: 'replicate', apiKey: 'mock-key' };
      const key = buildTTSCacheKey(request);
      await expect(generateTTSBuffer(request)).rejects.toMatchObject({ status: 422, message: expect.stringContaining('Choose another model') });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(request.model).toBe(model);
      expect(buildTTSCacheKey(request)).toBe(key);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('provider request text', () => {
  test('drops private-use glyphs such as Word symbol-font bullets', async () => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: unknown) => new Response(
      JSON.stringify({ error: { message: 'stop after the request' } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(generateTTSBuffer({
        text: '\tTables, lists and footnotes.',
        voice: 'af_bella',
        speed: 1,
        model: 'hexgrad/Kokoro-82M',
        provider: 'custom-openai',
        baseUrl: 'https://tts.example.test/v1',
        apiKey: 'test-key',
      })).rejects.toThrow();
      const [input, init] = fetchMock.mock.calls[0];
      const body = input instanceof Request ? await input.text() : String((init as RequestInit).body);
      expect(JSON.parse(body).input).toBe('\tTables, lists and footnotes.');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('OpenAI-compatible response negotiation', () => {
  afterEach(() => vi.unstubAllGlobals());

  test('stores provider WAV directly as FLAC without replacing the default MP3 cache', async () => {
    const wav = pcmToWav(new Uint8Array(4800), 24000);
    const fetchMock = vi.fn(async () => new Response(new Uint8Array(wav)));
    vi.stubGlobal('fetch', fetchMock);
    const request = {
      text: 'Same utterance in two independent caches.',
      voice: 'test', speed: 1, model: 'test', provider: 'custom-openai',
      apiKey: '', baseUrl: 'https://tts-flac-check.invalid/v1', format: 'wav',
    };
    const mp3 = await generateTTSBuffer(request);
    expect(parseMp3FrameLengths(mp3).length).toBeGreaterThan(0);
    const { audio: flac } = await generateTimedPlaybackFlac(request);
    expect(flac.toString('ascii', 0, 4)).toBe('fLaC');
    expect(readFlacSampleCount(flac)).toBe(2400);
    const { audio: storedWav } = await generateTimedStandalonePlayback(request, 'wav');
    expect(storedWav.equals(Buffer.from(wav))).toBe(true);
    expect((await generateTimedStandalonePlayback(request, 'wav')).audio).toBe(storedWav);
    expect(await generateTTSBuffer(request)).toEqual(mp3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test('joins split OpenRouter PCM in FLAC without MP3 frame padding', async () => {
    const body = new Uint8Array(4800);
    const fetchMock = vi.fn(async () => new Response(body));
    vi.stubGlobal('fetch', fetchMock);
    const { audio } = await generateTimedPlaybackFlac({
      text: 'A source passage longer than one request. '.repeat(30),
      voice: 'default', speed: 1, provider: 'openrouter',
      model: 'heygen/heygen-voice-1', apiKey: 'synthetic-key',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFlacSampleCount(audio)).toBe(4800);
  });

  test('retains provider word timings in FLAC without adding MP3 encoder delay', async () => {
    const wav = Buffer.from(pcmToWav(new Uint8Array(4800), 24000));
    vi.stubGlobal('fetch', async () => Response.json({
      audio: wav.toString('base64'),
      media_type: 'audio/wav',
      words: [{ text: 'Hi', start: 0, end: 0.1 }],
    }));
    const speech = await generateTimedPlaybackFlac({
      text: 'Hi', voice: 'default', speed: 1, provider: 'openrouter',
      model: 'fish-audio/s2.1-pro', apiKey: 'synthetic-key',
    });
    expect(readFlacSampleCount(speech.audio)).toBe(2400);
    expect(speech.words).toEqual([{ word: 'Hi', start: 0, end: 0.1 }]);
  });

  test('only remembers a working fallback for the rejected request format', async () => {
    const requests: (string | undefined)[] = [];
    const audio = pcmToWav(new Uint8Array(4800), 24000);
    let validDefaultResponse = false;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = await new Request(input, init).json() as { response_format?: string };
      requests.push(body.response_format);
      if (body.response_format === 'mp3') {
        return Response.json({ error: { message: 'unsupported response format' } }, { status: 422 });
      }
      if (body.response_format === undefined && !validDefaultResponse) {
        // A response that was accepted by the SDK but that the audio decoder
        // could not read is not proof that omitting the field works.
        return Response.json({ unexpected: true });
      }
      // Deliberately send a generic MIME type: compatible servers are not
      // required to label the WAV body correctly for the playback pipeline.
      return new Response(new Uint8Array(audio), { headers: { 'Content-Type': 'application/octet-stream' } });
    });
    const request = {
      voice: 'compatible-voice', speed: 1, model: 'compatible-format-check',
      provider: 'custom-openai', apiKey: '', baseUrl: 'https://tts-format-check.invalid/v1',
    };
    await expect(generateTTSBuffer({ ...request, text: 'First attempt.' })).rejects.toThrow();
    expect(requests).toEqual(['mp3', undefined]);

    validDefaultResponse = true;
    const played = await generateTTSBuffer({ ...request, text: 'Second attempt.' });
    expect(parseMp3FrameLengths(played).length).toBeGreaterThan(0);
    await generateTTSBuffer({ ...request, text: 'Use the working default.' });
    await generateTTSBuffer({ ...request, text: 'WAV is accepted explicitly.', format: 'wav' });
    expect(requests).toEqual(['mp3', undefined, 'mp3', undefined, undefined, 'wav']);
  });
});

describe('retired direct OpenAI speech', () => {
  afterEach(() => vi.unstubAllGlobals());
  test.each([
    ['openai', undefined],
    ['custom-openai', undefined],
    ['custom-openai', 'https://API.OPENAI.COM./v1'],
    ['openai', 'https://api.openai.com:443/v1'],
  ])('blocks %s %s without calling upstream or modifying cache identity', async (provider, baseUrl) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const request = { provider, baseUrl, text: 'A saved passage.', voice: 'alloy', model: 'tts-1', apiKey: 'test-key', speed: 1 };
    const key = buildTTSCacheKey(request);
    await expect(generateTTSBuffer(request)).rejects.toMatchObject({ code: 'OPENAI_SPEECH_RETIRED', status: 422 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(buildTTSCacheKey(request)).toBe(key);
  });

  test.each(['https://api.openai.com.example.test/v1', 'http://127.0.0.1:8880/v1'])('permits compatible host %s even with a legacy model ID', async baseUrl => {
    const fetchMock = vi.fn(async () => new Response('', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateTTSBuffer({ provider: 'custom-openai', baseUrl, text: 'Custom compatible passage.', voice: 'alloy', model: 'tts-1', apiKey: '', speed: 1 })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalled();
  });
});

describe('local Kokoro provider', () => {
  afterEach(() => {
    registerLocalTtsSynthesizer(null);
  });

  test('refuses to synthesize outside the compute worker', async () => {
    await expect(generateTTSBuffer({
      text: 'local kokoro without an engine',
      voice: 'af_heart',
      speed: 1,
      provider: 'kokoro-local',
      apiKey: '',
    })).rejects.toThrow(/only in the compute worker/);
  });

  test('hands the registered engine the text, the voice blend and the native speed', async () => {
    const synthesize = vi.fn(async () => {
      throw new Error('stop before transcoding');
    });
    registerLocalTtsSynthesizer(synthesize);

    await expect(generateTTSBuffer({
      text: 'local kokoro with an engine',
      voice: 'af_heart(0.7)+bf_emma(0.3)',
      speed: 1.25,
      model: 'gpt-4o-mini-tts',
      provider: 'kokoro-local',
      apiKey: '',
    })).rejects.toThrow('stop before transcoding');

    expect(synthesize).toHaveBeenCalledWith(
      { text: 'local kokoro with an engine', voice: 'af_heart(0.7)+bf_emma(0.3)', speed: 1.25 },
      expect.any(AbortSignal),
    );
  });
});
