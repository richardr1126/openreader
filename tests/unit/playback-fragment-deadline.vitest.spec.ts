import { afterEach, expect, test, vi } from 'vitest';
import { openFlacPlayback } from '@/lib/client/tts/flac-playback';
import type { TtsPlaybackGrid } from '@/lib/client/tts/playback-grid';
import { createNativeNarrationQueue } from '@/lib/client/tts/standalone-playback';

const clip = { ordinal: 0, startMs: 0, durationMs: 1000 };
const never = () => new Promise<never>(() => {});
class FakeAudio extends EventTarget {
  readyState = 0;
  currentTime = 0;
  seeking = false;
  disableRemotePlayback = false;
  src = '';
  onLoad?: () => void;
  load() { if (this.src) this.onLoad?.(); }
  pause() {}
  async play() {}
  removeAttribute() { this.src = ''; }
  asElement() { return this as unknown as HTMLAudioElement; }
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function native(format: 'wav' | 'opus' = 'wav') {
  const a = new FakeAudio();
  const b = new FakeAudio();
  const queue = createNativeNarrationQueue({
    format,
    audioUrl: 'https://audio.example.test/fragment?fromOrdinal=9',
    elements: [a.asElement(), b.asElement()],
    onActive: vi.fn(),
    isPlaying: () => true,
  });
  return { a, queue };
}
function installLocation() {
  vi.stubGlobal('window', { location: { href: 'https://example.test/read' } });
}

test('FLAC hands off through signed plan-scoped silence to the next real clip', async () => {
  installLocation();
  const clips = [
    { ...clip, ordinal: 0, audioState: 'ready', audioFormat: 'flac' },
    { ...clip, ordinal: 1, startMs: 1000, audioState: 'error' },
    { ...clip, ordinal: 2, startMs: 2000, audioState: 'ready', audioFormat: 'flac' },
  ];
  const fetch = vi.fn(async (_url: URL) => new Response('fragment', { headers: { 'Content-Type': 'audio/mp4' } }));
  vi.stubGlobal('fetch', fetch);
  const makeAudio = () => {
    const audio = new FakeAudio();
    audio.onLoad = () => { audio.readyState = 2; };
    return audio.asElement();
  };
  const a = makeAudio();
  const b = makeAudio();
  const swap = vi.fn();
  const queue = createNativeNarrationQueue({
    format: 'flac', audioUrl: 'https://audio.example.test/play?token=fixture&fromOrdinal=9',
    readGrid: () => ({ segments: clips } as TtsPlaybackGrid),
    elements: [a, b], onActive: swap, isPlaying: () => true,
  });
  try {
    expect(await queue.position(a, clips[0]!, 0.25, new AbortController().signal)).toBe(true);
    expect(a.currentTime).toBe(0.25);
    queue.preload(clips[1]!);
    expect(await queue.advance(clips[1]!)).toBe(true);
    expect(swap).toHaveBeenNthCalledWith(1, b, clips[1]);
    expect(await queue.advance(clips[2]!)).toBe(true);
    expect(swap).toHaveBeenNthCalledWith(2, a, clips[2]);
    expect(fetch.mock.calls.map(([url]) => Object.fromEntries(url.searchParams))).toEqual([
      { token: 'fixture', fragmentOrdinal: '0' },
      { token: 'fixture', fragmentOrdinal: '1', flacAnchorOrdinal: '0' },
      { token: 'fixture', fragmentOrdinal: '2' },
    ]);
  } finally {
    queue.dispose();
  }
});

test('a canceled native preparation releases its object URL and retries the same clip', async () => {
  installLocation();
  const controller = new AbortController();
  const fetch = vi.fn(async () => new Response('media'));
  vi.stubGlobal('fetch', fetch);
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  const { a, queue } = native();
  a.onLoad = () => controller.abort();
  expect(await queue.position(a.asElement(), clip, 0, controller.signal)).toBe(false);
  expect(a.src).toBe('');
  expect(revoke).toHaveBeenCalledOnce();
  a.onLoad = () => { a.readyState = 2; };
  expect(await queue.position(a.asElement(), clip, 0.25, new AbortController().signal)).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  queue.dispose();
});

test.each(['wav', 'opus'] as const)('a replacement %s seek to the same clip does not reuse a canceled fetch', async (format) => {
  installLocation();
  const { a, queue } = native(format);
  let bodyStarted!: () => void;
  const loading = new Promise<void>(resolve => { bodyStarted = resolve; });
  const fetch = vi.fn()
    .mockResolvedValueOnce({ ok: true, blob: () => { bodyStarted(); return never(); } })
    .mockResolvedValueOnce(new Response('media'));
  vi.stubGlobal('fetch', fetch);
  a.onLoad = () => { a.readyState = 2; };
  const first = new AbortController();
  const original = queue.position(a.asElement(), clip, 0.125, first.signal);
  await loading;
  first.abort();
  const replacement = queue.position(a.asElement(), clip, 0.75, new AbortController().signal);
  try {
    await expect(original).resolves.toBe(false);
    await expect(replacement).resolves.toBe(true);
    expect(a.currentTime).toBe(0.75);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    queue.dispose();
  }
});

test.each(['headers', 'body', 'position'])('native fragment deadline includes %s', async (stage) => {
  installLocation();
  vi.useFakeTimers();
  let usedSignal: AbortSignal | undefined;
  vi.stubGlobal('fetch', vi.fn(async (_: URL, init: RequestInit) => {
    usedSignal = init.signal!;
    if (stage === 'headers') return await never();
    return stage === 'body' ? { ok: true, blob: never } : new Response('media');
  }));
  const { a, queue } = native();
  const position = queue.position(a.asElement(), clip, 0, new AbortController().signal);
  const checked = expect(position).rejects.toMatchObject({ name: 'TimeoutError' });
  await vi.advanceTimersByTimeAsync(30_000);
  await checked;
  expect(usedSignal?.aborted).toBe(true);
  expect(a.src).toBe('');
  queue.dispose();
});

function fakeFlac() {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const audio = new FakeAudio();
  const buffer = Object.assign(new EventTarget(), {
    appendBuffer() { queueMicrotask(() => buffer.dispatchEvent(new Event('updateend'))); },
  });
  const source = Object.assign(new EventTarget(), {
    duration: 0,
    readyState: 'open',
    addSourceBuffer: () => buffer,
    endOfStream() { this.readyState = 'ended'; },
  });
  vi.stubGlobal('MediaSource', class {
    static isTypeSupported() { return true; }
    constructor() { return source; }
  });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:flac');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  queueMicrotask(() => source.dispatchEvent(new Event('sourceopen')));
  const grid = { status: 'running', durationMs: 2000, segments: [
    { ...clip, endMs: 1000, audioState: 'error' },
    { ordinal: 1, startMs: 1000, endMs: 2000, durationMs: 1000, audioState: 'ready', audioFormat: 'flac' },
  ] } as TtsPlaybackGrid;
  const getAudioUrl = vi.fn(async () => 'https://audio.example.test/fragment?token=fresh');
  const open = () => openFlacPlayback({
    audio: audio.asElement(), audioUrl: 'https://audio.example.test/stale',
    getAudioUrl, ordinal: 0, signal: new AbortController().signal, readGrid: () => grid,
  });
  return { open, fetch, getAudioUrl, audio, grid };
}

test('opening on a failed FLAC row appends silence using a later ready reference', async () => {
  installLocation();
  const { open, fetch, getAudioUrl } = fakeFlac();
  fetch.mockImplementation(async () => new Response('fragment'));
  const transport = await open();
  expect(String(fetch.mock.calls[0]![0])).toBe(
    'https://audio.example.test/fragment?token=fresh&fragmentOrdinal=0&flacAnchorOrdinal=1',
  );
  expect(getAudioUrl).toHaveBeenCalled();
  transport.dispose();
});

test('a stalled FLAC fragment body times out and revokes its media source', async () => {
  installLocation();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { open, fetch, audio } = fakeFlac();
  fetch.mockResolvedValue({ ok: true, arrayBuffer: never });
  const checked = expect(open()).rejects.toMatchObject({ name: 'TimeoutError' });
  await vi.advanceTimersByTimeAsync(30_000);
  await checked;
  expect(audio.src).toBe('');
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:flac');
});

test('opening a failed FLAC slot waits for an in-memory grid update before fetching silence', async () => {
  installLocation();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { open, fetch, grid } = fakeFlac();
  grid.segments[1]!.audioState = 'generating';
  fetch.mockImplementation(async () => new Response('fragment'));
  const opening = open();
  await vi.advanceTimersByTimeAsync(200);
  expect(fetch).not.toHaveBeenCalled();
  grid.segments[1]!.audioState = 'ready';
  await vi.advanceTimersByTimeAsync(100);
  const transport = await opening;
  expect(String(fetch.mock.calls[0]![0])).toContain('fragmentOrdinal=0&flacAnchorOrdinal=1');
  transport.dispose();
});

test('an all-error completed FLAC grid has no decoder reference and does not fetch', async () => {
  installLocation();
  const { open, fetch, grid } = fakeFlac();
  grid.status = 'succeeded';
  grid.segments[1]!.audioState = 'error';
  await expect(open()).rejects.toThrow('No ready FLAC segment');
  expect(fetch).not.toHaveBeenCalled();
});
