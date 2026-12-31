import { afterEach, describe, expect, test, vi } from 'vitest';
import { buildTTSCacheKey, generateTimedTTS, generateTTSBuffer } from '@openreader/tts/generate';
import { MP3_ENCODER_DELAY_SEC } from '@openreader/tts/audio-format';
import { FISH_AUDIO_VOICES, getDefaultVoices, providerSupportsCustomModel, resolveProviderModels } from '@openreader/tts/provider-catalog';
import { resolveProviderDefaults } from '@openreader/tts/provider-policy';
import { parseTtsCredentialBrokerResponse } from '@openreader/tts/credential-broker';
import { EXTERNAL_PROVIDER_ORDER } from '../../src/components/providers/provider-brands';
import { runProviderCheck } from '../../src/lib/server/admin/provider-check';

vi.mock('@openreader/tts/audio-format', async (importOriginal) => ({
  ...await importOriginal<typeof import('@openreader/tts/audio-format')>(),
  normalizeToMp3: vi.fn(async (audio: Buffer) => audio),
  appendCbrSilence: vi.fn(async (audio: Buffer) => audio),
}));

const request = { provider: 'fish-audio', apiKey: 'test-secret', text: 'Fish request test', voice: 'default', speed: 1 };
type Segment = { text: string; start: number; end: number };
/** One Fish timestamp event: an audio piece and the chunk's latest alignment snapshot. */
const event = (audio: number[], seq = 0, segments: Segment[] | null = null, offset = 0) => ({ audio_base64: Buffer.from(audio).toString('base64'),
  content: 'text', alignment: segments && { segments, audio_duration: 1 }, chunk_seq: seq, chunk_audio_offset_sec: offset });
const stream = (...events: object[]) => new Response(events.map((value) => `data: ${JSON.stringify(value)}\n\n`).join(''),
  { headers: { 'Content-Type': 'text/event-stream' } });
afterEach(() => vi.unstubAllGlobals());

describe('Fish Audio', () => {
  test('uses the free model explicitly and supports broker resolution', () => {
    expect(EXTERNAL_PROVIDER_ORDER).toEqual(['openrouter', 'fish-audio', 'openai', 'google-ai-studio', 'replicate', 'trustedrouter', 'custom-openai']);
    expect(resolveProviderDefaults({ providerRef: 'fish-audio' })).toMatchObject({
      providerType: 'fish-audio', defaultModel: 's3-pro-free', defaultVoice: FISH_AUDIO_VOICES[0].id,
    });
    expect(providerSupportsCustomModel('fish-audio')).toBe(false);
    expect(resolveProviderModels('fish-audio').map(({ id }) => id)).toEqual(['s3-pro-free', 's3-pro', 's2.1-pro-free', 's2.1-pro', 's2-pro', 'drama-3']);
    for (const { id } of resolveProviderModels('fish-audio')) {
      expect(getDefaultVoices('fish-audio', id)).toEqual([...FISH_AUDIO_VOICES.map(({ id }) => id), 'default']);
    }
    expect(getDefaultVoices('fish-audio', 's1')).toEqual([]);
    expect(parseTtsCredentialBrokerResponse({ providerRef: 'my-fish', providerType: 'fish-audio',
      apiKey: 'test-secret', baseUrl: null, defaultModel: 's2.1-pro-free', defaultInstructions: null,
    })?.providerType).toBe('fish-audio');
  });

  test.each(resolveProviderModels('fish-audio').map(({ id }) => id))('sends %s as a header with an optional reference ID', async (model) => {
    const fetchMock = vi.fn(async () => stream(event([1, 2, 3])));
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateTTSBuffer({ ...request, model, voice: 'reference-123', speed: 1.2, language: 'en',
      baseUrl: 'https://untrusted.example', instructions: '  [Warm narration]\nwith care  ',
    })).resolves.toEqual(Buffer.from([1, 2, 3]));
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.fish.audio/v1/tts/stream/with-timestamp');
    expect(init.headers).toEqual({ Authorization: 'Bearer test-secret', 'Content-Type': 'application/json', model });
    expect(JSON.parse(init.body as string)).toEqual({ text: `[Warm narration with care] ${request.text}`, format: 'mp3',
      reference_id: 'reference-123', prosody: { speed: 1.2 }, language: 'en' });
    expect(init.redirect).toBe('error');
  });

  test('omits the default voice reference and clamps native speed', async () => {
    const fetchMock = vi.fn(async () => new Response('account text test-secret', { status: 402 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateTTSBuffer({ ...request, text: 'default voice', speed: 3 })).rejects.toMatchObject({
      status: 402, message: 'Fish Audio has no remaining credit for this API key.',
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ text: 'default voice', format: 'mp3', prosody: { speed: 2 } });
    expect((init.headers as Record<string, string>).model).toBe('s3-pro-free');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  test('rejects unknown models and missing keys without fetching', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateTTSBuffer({ ...request, model: 'typo-paid-fallback' })).rejects.toMatchObject({ status: 422 });
    await expect(generateTTSBuffer({ ...request, model: 's1' })).rejects.toMatchObject({ status: 422 });
    await expect(generateTTSBuffer({ ...request, apiKey: '' })).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('retries temporary failures and retains the selected model', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(stream(event([4])));
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateTTSBuffer({ ...request, text: 'retry request' }, undefined, { ttsUpstreamMaxRetries: 1 }))
      .resolves.toEqual(Buffer.from([4]));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].headers.model).toBe('s3-pro-free');
  });

  test('propagates rate limits without exposing upstream text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('test-secret echoed', { status: 429, headers: { 'Retry-After': '0.01' } })));
    await expect(generateTTSBuffer({ ...request, text: 'throttled' }, undefined, { ttsUpstreamMaxRetries: 1 }))
      .rejects.toMatchObject({ status: 429, message: 'Fish Audio rate limited the request (HTTP 429).',
        response: { headers: expect.any(Headers) } });
  });

  test('cancels an active request', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    })));
    const controller = new AbortController();
    const pending = generateTTSBuffer({ ...request, text: 'cancel request' }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('bounds streamed audio and cancels an oversized response', async () => {
    const cancel = vi.fn();
    const piece = new TextEncoder().encode(`data: ${JSON.stringify(event([...new Uint8Array(16 * 1024 * 1024)]))}\n\n`);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(piece); controller.enqueue(piece); controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event([1]))}\n\n`)); },
      cancel,
    }))));
    await expect(generateTTSBuffer({ ...request, text: 'oversized response' })).rejects.toThrow('audio size limit');
    expect(cancel).toHaveBeenCalledOnce();
    // One unfinished event cannot grow without bound either.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(49 * 1024 * 1024).fill(65)); },
      cancel,
    }))));
    await expect(generateTTSBuffer({ ...request, text: 'unfinished event' })).rejects.toThrow('audio size limit');
    // Nor one that arrives whole in a single read.
    const whole = new TextEncoder().encode(`data: ${JSON.stringify({ ...event([1]), content: 'x'.repeat(49 * 1024 * 1024) })}\n\n`);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(whole); } }))));
    await expect(generateTTSBuffer({ ...request, text: 'whole oversized event' })).rejects.toThrow('audio size limit');
    // Nor a stream of small events that together carry too much.
    const small = new TextEncoder().encode(`data: ${JSON.stringify({ ...event([1]), content: 'x'.repeat(8 * 1024 * 1024) })}\n\n`);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(controller) { for (let i = 0; i < 7; i += 1) controller.enqueue(small); controller.close(); },
    }))));
    await expect(generateTTSBuffer({ ...request, text: 'many oversized events' })).rejects.toThrow('audio size limit');
  });

  test('returns each text chunk\'s latest timings on the audio\'s timeline', async () => {
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        const text = [
          event([1], 0, null),
          event([2], 0, [{ text: 'Old', start: 0, end: 9 }]),
          event([3], 0, [{ text: 'Fish', start: 0, end: 0.3 }, { text: 'speaks', start: 0.3, end: 0.3 }]),
          event([4], 1, [{ text: 'again', start: 0.1, end: 0.5 }], 2.5),
          event([5], 1, null, 2.5),
        ].map((value) => `data: ${JSON.stringify(value)}\r\n\r\n`).join('');
        // Events split across reads still parse.
        for (let at = 0; at < text.length; at += 7) controller.enqueue(new TextEncoder().encode(text.slice(at, at + 7)));
        controller.close();
      },
    })));
    vi.stubGlobal('fetch', fetchMock);
    const timed = { ...request, text: 'Fish speaks again.' };
    const speech = await generateTimedTTS(timed);
    expect(speech.audio).toEqual(Buffer.from([1, 2, 3, 4, 5]));
    // Words are moved by the stream encoder's delay to match the returned MP3.
    expect(speech.words).toEqual([
      { word: 'Fish', start: MP3_ENCODER_DELAY_SEC, end: 0.3 + MP3_ENCODER_DELAY_SEC },
      { word: 'speaks', start: 0.3 + MP3_ENCODER_DELAY_SEC, end: 0.3 + MP3_ENCODER_DELAY_SEC },
      { word: 'again', start: 2.6 + MP3_ENCODER_DELAY_SEC, end: 3 + MP3_ENCODER_DELAY_SEC },
    ]);
    // A cached result keeps its timings; a voice preview gets the same audio.
    await expect(generateTimedTTS(timed)).resolves.toEqual(speech);
    await expect(generateTTSBuffer(timed)).resolves.toEqual(speech.audio);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  test('keeps the audio without timings unless every chunk is timed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => stream(event([1], 0, [{ text: 'Timed', start: 0, end: 0.2 }]), event([2], 1, null, 1))));
    await expect(generateTimedTTS({ ...request, text: 'Partly timed.' })).resolves.toEqual({ audio: Buffer.from([1, 2]) });
    // Fish sends no segments for text it could not time.
    vi.stubGlobal('fetch', vi.fn(async () => stream(event([1], 0, [{ text: 'Timed', start: 0, end: 0.2 }]), event([2], 1, [], 1))));
    await expect(generateTimedTTS({ ...request, text: 'Partly timed again.' })).resolves.toEqual({ audio: Buffer.from([1, 2]) });
    // A newer snapshot replaces an earlier one, even when it times nothing.
    vi.stubGlobal('fetch', vi.fn(async () => stream(event([1], 0, [{ text: 'Timed', start: 0, end: 0.2 }]), event([2], 0, []))));
    await expect(generateTimedTTS({ ...request, text: 'Timed, then not.' })).resolves.toEqual({ audio: Buffer.from([1, 2]) });
    vi.stubGlobal('fetch', vi.fn(async () => stream(event([3], 0, null))));
    await expect(generateTimedTTS({ ...request, text: 'Never timed.' })).resolves.toEqual({ audio: Buffer.from([3]) });
    vi.stubGlobal('fetch', vi.fn(async () => stream(event([4], 0, [{ text: 'Bad', start: 'soon', end: 1 } as unknown as Segment]))));
    await expect(generateTimedTTS({ ...request, text: 'Badly timed.' })).resolves.toEqual({ audio: Buffer.from([4]) });
    vi.stubGlobal('fetch', vi.fn(async () => stream({ ...event([5], 0, [{ text: 'Unplaced', start: 0, end: 1 }]), chunk_seq: undefined })));
    await expect(generateTimedTTS({ ...request, text: 'Unplaced audio.' })).resolves.toEqual({ audio: Buffer.from([5]) });
    vi.stubGlobal('fetch', vi.fn(async () => stream({ ...event([6], 0, [{ text: 'Adrift', start: 0, end: 1 }]), chunk_audio_offset_sec: null })));
    await expect(generateTimedTTS({ ...request, text: 'Adrift audio.' })).resolves.toEqual({ audio: Buffer.from([6]) });
    // A last event without its closing blank line still counts.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`data: ${JSON.stringify(event([7]))}`)));
    await expect(generateTimedTTS({ ...request, text: 'Unclosed event.' })).resolves.toEqual({ audio: Buffer.from([7]) });
  });

  test('rejects a stream with no audio or an unreadable event without quoting it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => stream({ status: 'test-secret' })));
    await expect(generateTTSBuffer({ ...request, text: 'No audio' })).rejects.toThrow('Fish Audio returned no audio');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('data: {"audio_base64": "test-secret\n\n')));
    await expect(generateTTSBuffer({ ...request, text: 'Broken event' })).rejects
      .toMatchObject({ message: 'Fish Audio returned invalid timing data' });
    // A failure after some audio fails the request, and the partial audio is not cached.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      `data: ${JSON.stringify(event([1]))}\n\nevent: error\ndata: {"message": "test-secret"}\n\n`)));
    await expect(generateTTSBuffer({ ...request, text: 'Failed stream' })).rejects
      .toMatchObject({ message: 'Fish Audio failed while generating speech' });
    vi.stubGlobal('fetch', vi.fn(async () => stream(event([2]))));
    await expect(generateTTSBuffer({ ...request, text: 'Failed stream' })).resolves.toEqual(Buffer.from([2]));
    // Other event types are skipped.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`event: ping\ndata: ${JSON.stringify(event([9]))}\n\ndata: ${JSON.stringify(event([3]))}\n\n`)));
    await expect(generateTTSBuffer({ ...request, text: 'Pinged stream' })).resolves.toEqual(Buffer.from([3]));
  });

  test('separates cached models and voice references', () => {
    expect(new Set(FISH_AUDIO_VOICES.map(({ id }) => buildTTSCacheKey({ ...request, voice: id }))).size).toBe(5);
    expect(buildTTSCacheKey({ ...request, model: 's2.1-pro-free' })).not.toBe(buildTTSCacheKey({ ...request, model: 's2.1-pro' }));
    expect(buildTTSCacheKey(request)).not.toBe(buildTTSCacheKey({ ...request, voice: 'reference-123' }));
    expect(buildTTSCacheKey(request)).not.toBe(buildTTSCacheKey({ ...request, instructions: 'Warm narration' }));
  });

  test('checks credentials against Fish voice metadata, then speaks through the worker', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}'));
    const preview = vi.fn<import('../../src/lib/server/admin/provider-check').ProviderCheckDeps['synthesizePreview']>(async () => ({ ok: true as const, audio: new ArrayBuffer(1024) }));
    const results = await runProviderCheck({ providerType: 'fish-audio', apiKey: 'test-secret', baseUrl: '',
      defaultModel: 's2.1-pro-free', defaultInstructions: '',
    }, { slug: 'my-fish', enabled: true, matchesDraft: true }, {
      fetch: fetchMock as typeof fetch, resolveVoices: async () => ({ voices: FISH_AUDIO_VOICES.map(({ id }) => id), status: 'listed' as const }), workerAvailable: () => true,
      synthesizePreview: preview,
    }, new AbortController().signal);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.fish.audio/model?page_size=1');
    expect(preview.mock.calls[0][0]).toMatchObject({ settings: { providerRef: 'my-fish', providerType: 'fish-audio', voice: FISH_AUDIO_VOICES[0].id } });
    expect(results.every(({ status }) => status === 'ok')).toBe(true);
    expect(JSON.stringify(results)).not.toContain('test-secret');
  });
});
