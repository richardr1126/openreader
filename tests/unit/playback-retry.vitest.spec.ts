import { act, createElement, useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import toast from 'react-hot-toast';
import { useTtsPlayback } from '@/hooks/audio/useTtsPlayback';
import type { TtsPlaybackSeekLayout } from '@/lib/client/api/tts';
import type { TtsPlaybackPlan } from '@/lib/shared/playback-plan';
import { planCanonicalTtsSegments } from '@openreader/tts/segment-plan';

const mocks = vi.hoisted(() => ({
  createSession: vi.fn(), recovery: vi.fn(), foreground: vi.fn(),
  activity: vi.fn(async () => undefined), stop: vi.fn(), refresh: vi.fn(), layoutChanged: vi.fn(() => true),
}));
vi.mock('@/lib/client/api/tts', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/client/api/tts')>(),
  createTtsPlaybackSession: mocks.createSession,
}));
vi.mock('@/lib/client/tts/playback-recovery', () => ({ createTtsMediaRecovery: mocks.recovery }));
vi.mock('@/hooks/audio/usePlaybackForegroundSync', () => ({ usePlaybackForegroundSync: mocks.foreground }));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn() } }));

class TestAudio extends EventTarget {
  static instance: TestAudio;
  src = '';
  currentTime = 0;
  volume = 1;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  readyState = 4;
  seeking = false;
  paused = true;
  ended = false;
  error = null;
  onplay: ((event: Event) => void) | null = null;
  onpause: ((event: Event) => void) | null = null;
  onended: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  ontimeupdate: ((event: Event) => void) | null = null;
  onwaiting: ((event: Event) => void) | null = null;
  onstalled: ((event: Event) => void) | null = null;
  onplaying: ((event: Event) => void) | null = null;
  constructor() { super(); TestAudio.instance = this; }
  setAttribute() {}
  removeAttribute(name: string) { if (name === 'src') this.src = ''; }
  load() { this.currentTime = 0; }
  async play() {
    this.paused = false;
    this.onplay?.(new Event('play'));
    this.onplaying?.(new Event('playing'));
  }
  pause() { this.paused = true; this.onpause?.(new Event('pause')); }
}

const segments = planCanonicalTtsSegments([
  { sourceKey: 'one', text: 'First sentence.', locator: { readerType: 'html', location: '1' } },
  { sourceKey: 'two', text: 'Second sentence.', locator: { readerType: 'html', location: '1' } },
], { readerType: 'html', enforceSourceBoundaries: true }).segments;
const layout: TtsPlaybackSeekLayout = {
  planId: 'plan', sessionId: 'canonical', status: 'running', startOrdinal: 0,
  generationStartOrdinal: 1, durationMs: 40_000,
  segments: segments.map((segment) => ({
    ordinal: segment.ordinal, segmentKey: segment.key, startMs: segment.ordinal * 20_000,
    endMs: (segment.ordinal + 1) * 20_000, durationMs: 20_000, generated: true,
    estimated: false, audioState: 'ready', durationSource: 'exact', alignment: null,
    locator: segment.ownerLocator,
  })),
};
let root: Root;
let setProbePlaying: (value: boolean) => void = () => undefined;
beforeEach(() => {
  vi.clearAllMocks();
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  Object.defineProperty(window, 'location', { configurable: true, value: { href: 'http://localhost/reader' } });
  vi.stubGlobal('document', document);
  vi.stubGlobal('navigator', {});
  vi.stubGlobal('Audio', TestAudio);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => layout })));
  mocks.createSession.mockImplementation(async () => ({
    sessionId: 'canonical', sessionInstanceId: `instance-${mocks.createSession.mock.calls.length}`,
    audioUrl: '/audio', timelineUrl: '/timeline', eventTicketUrl: '/event-ticket', cursorUrl: '/cursor',
  }));
  mocks.activity.mockImplementation(async () => undefined);
  mocks.recovery.mockReturnValue({ check: vi.fn(), stop: vi.fn() });
  mocks.foreground.mockImplementation((input: { setPlaybackSeekLayout: (value: TtsPlaybackSeekLayout) => void }) => ({
    modelDownload: null, setWorkerPlaybackActive: mocks.activity,
    startPlaybackForegroundSync: () => input.setPlaybackSeekLayout({ ...layout }),
    stopPlaybackForegroundSync: mocks.stop, updateWorkerPlaybackCursor: vi.fn(),
    refreshPlaybackOverview: mocks.refresh,
  }));
  root = createRoot(document.getElementById('root') as unknown as HTMLElement);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function fixture(initialLayout = layout) {
  let playback!: ReturnType<typeof useTtsPlayback>;
  let publishLayout!: (value: TtsPlaybackSeekLayout) => void;
  const plan: TtsPlaybackPlan = {
    planId: 'plan', planSignature: 'signature', planObjectKey: 'plans/document', sessionId: 'canonical',
    documentId: 'document', readerType: 'html',
    segments: segments.map((segment) => ({
      ordinal: segment.ordinal, segmentKey: segment.key, text: segment.text, locator: segment.ownerLocator,
    })),
  };
  const request = {
    headers: { 'Content-Type': 'application/json', 'x-tts-provider': 'kitten' },
    payload: { documentId: 'document', settings: {
      providerRef: 'kitten', providerType: 'custom-openai' as const, ttsModel: 'KittenTTS',
      voice: 'Bella', nativeSpeed: 1, language: 'en',
    } },
  };
  function Probe() {
    const [isPlaying, setIsPlaying] = useState(false);
    setProbePlaying = setIsPlaying;
    const [seekLayout, setSeekLayout] = useState<TtsPlaybackSeekLayout | null>(initialLayout);
    publishLayout = setSeekLayout;
    const selectedOrdinalRef = useRef<number | null>(1);
    const isPlayingRef = useRef(false);
    // Match the intent synchronization owned by useTtsDocumentNavigation.
    useEffect(() => { isPlayingRef.current = isPlaying; }, [isPlaying]);
    playback = useTtsPlayback({
      audioContext: null, audioSpeed: 1, canStartPlayback: true, isPlaying, isPlayingRef,
      playbackSegmentsRef: useRef(segments), playbackSeekLayout: seekLayout,
      selectedOrdinal: selectedOrdinalRef.current, selectedOrdinalRef, playbackRunIdRef: useRef(0),
      setIsPlaying, setSelectedOrdinal: (ordinal) => { selectedOrdinalRef.current = ordinal; },
      setPlaybackSeekLayout: setSeekLayout, setCurrentSentenceAlignment: vi.fn(), setCurrentWordIndex: vi.fn(), onAdvance: vi.fn(),
      onPlanLayoutChanged: mocks.layoutChanged,
      controller: {
        buildPlaybackPlanRequest: () => request,
        buildPlaybackSessionRequest: () => ({ ...request, selectedOrdinal: selectedOrdinalRef.current ?? 0 }),
        getPlaybackPlan: () => plan, applyPlaybackPlan: (value) => value,
      },
    });
    return null;
  }
  await act(async () => root.render(createElement(Probe)));
  return { get playback() { return playback; }, publishLayout: (value: TtsPlaybackSeekLayout) => publishLayout(value) };
}

test.each([true, false])('an explicit retired cache seek prepares one new session and %s', async recovered => {
  const retired: TtsPlaybackSeekLayout = {
    ...layout, status: 'succeeded', stopReason: 'provider_retired',
    segments: layout.segments.map((segment, index) => index === 0 ? {
      ...segment, generated: false, estimated: true, audioState: 'pending',
    } : segment),
  };
  const renewed = recovered ? { ...retired, segments: layout.segments } : retired;
  const currentLayout = () => mocks.createSession.mock.calls.length <= 1 ? retired : renewed;
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => currentLayout() })));
  mocks.foreground.mockImplementation((input: { setPlaybackSeekLayout: (value: TtsPlaybackSeekLayout) => void }) => ({
    modelDownload: null, setWorkerPlaybackActive: mocks.activity,
    startPlaybackForegroundSync: () => input.setPlaybackSeekLayout(currentLayout()),
    stopPlaybackForegroundSync: mocks.stop, updateWorkerPlaybackCursor: vi.fn(),
    refreshPlaybackOverview: mocks.refresh,
  }));
  const f = await fixture(retired);
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('playing'));
  expect(mocks.createSession).toHaveBeenCalledTimes(1);
  await act(async () => f.playback.seekPlaybackTo(0));
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe(recovered ? 'playing' : 'failed'));
  expect(mocks.createSession).toHaveBeenCalledTimes(2);
  expect(mocks.createSession.mock.calls[1][0]).toMatchObject({ ordinal: 0, planId: 'plan' });
  if (recovered) {
    expect(TestAudio.instance.src).toContain('fromOrdinal=0');
    expect(toast.error).not.toHaveBeenCalled();
  } else {
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('OpenAI speech is retired'), expect.anything());
  }
});

test('Play after recovery exhaustion reinstalls media events and advances the preserved cursor', async () => {
  const f = await fixture();
  const playback = f.playback;
  await act(async () => playback.togglePlay());
  await vi.waitFor(() => expect(mocks.recovery).toHaveBeenCalledTimes(1));
  const audio = TestAudio.instance;
  await act(async () => { audio.currentTime = 2; audio.ontimeupdate?.(new Event('timeupdate')); });
  expect(f.playback.playbackPhase).toBe('playing');
  expect(f.playback.playbackTimeSec).toBe(22);

  await act(async () => mocks.recovery.mock.calls[0][0].onExhausted());
  expect(audio.onplaying).toBeNull();
  expect(playback.playbackActiveRef.current).toBe(false);
  expect(f.playback.playbackPhase).toBe('failed');
  expect(f.playback.playbackTimeSec).toBe(22);

  await act(async () => playback.togglePlay());
  await vi.waitFor(() => expect(mocks.recovery).toHaveBeenCalledTimes(2));
  expect(mocks.createSession).toHaveBeenCalledTimes(2);
  expect(mocks.createSession.mock.calls[1][0]).toMatchObject({ planId: 'plan', ordinal: 1 });
  expect(f.playback.playbackPhase).toBe('playing');
  expect(audio.onplaying).toBeTypeOf('function');
  await act(async () => { audio.currentTime = 5; audio.ontimeupdate?.(new Event('timeupdate')); });
  expect(f.playback.playbackTimeSec).toBe(25);
});

test('a retarget during slow preparation keeps startup readiness ownership past the seek deadline', async () => {
  vi.useFakeTimers();
  const pending: TtsPlaybackSeekLayout = {
    ...layout,
    segments: layout.segments.map((segment) => ({ ...segment, generated: false, estimated: true, audioState: 'pending' })),
  };
  let prepare!: (value: unknown) => void;
  mocks.createSession.mockImplementationOnce(() => new Promise((resolve) => { prepare = resolve; }));
  mocks.foreground.mockImplementation((input: { setPlaybackSeekLayout: (value: TtsPlaybackSeekLayout) => void }) => ({
    modelDownload: null, setWorkerPlaybackActive: mocks.activity,
    startPlaybackForegroundSync: () => input.setPlaybackSeekLayout({ ...pending }),
    stopPlaybackForegroundSync: mocks.stop, updateWorkerPlaybackCursor: vi.fn(),
    refreshPlaybackOverview: mocks.refresh,
  }));
  const f = await fixture(pending);
  await act(async () => f.playback.togglePlay());
  await act(async () => f.playback.seekPlaybackTo(0));
  await act(async () => vi.advanceTimersByTimeAsync(25_000));
  await act(async () => prepare({ sessionId: 'canonical', sessionInstanceId: 'instance', audioUrl: '/audio', timelineUrl: '/timeline' }));
  await act(async () => vi.advanceTimersByTimeAsync(40_000));
  expect(f.playback.playbackPhase).toBe('ready');
  expect(f.playback.playbackActiveRef.current).toBe(false);
  // The selected target arrives 70s after Play, 45s into startup's readiness budget.
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  await act(async () => f.publishLayout({ ...layout }));
  await act(async () => vi.advanceTimersByTimeAsync(250));
  expect(f.playback.playbackPhase).toBe('playing');
  expect(mocks.createSession).toHaveBeenCalledTimes(1);
  expect(TestAudio.instance.src).toContain('fromOrdinal=0');
  expect(f.playback.playbackTimeSec).toBe(0);
  await act(async () => { TestAudio.instance.currentTime = 2; TestAudio.instance.ontimeupdate?.(new Event('timeupdate')); });
  expect(f.playback.playbackTimeSec).toBe(2);
});

test('a preparation deadline settles loading and permits another Play', async () => {
  mocks.createSession.mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  const f = await fixture();
  await act(async () => f.playback.togglePlay());
  expect(f.playback.playbackPhase).toBe('failed');
  expect(f.playback.playbackActiveRef.current).toBe(false);
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('playing'));
  expect(mocks.createSession).toHaveBeenCalledTimes(2);
});

test('resuming a session another tab cleared starts a new session from the same passage', async () => {
  const { PlaybackSessionGoneError } = await import('@/lib/client/api/tts');
  const toast = (await import('react-hot-toast')).default;
  const f = await fixture();
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('playing'));
  await act(async () => f.playback.togglePlay());
  expect(f.playback.playbackPhase).toBe('ready');

  mocks.activity.mockImplementationOnce(async () => { throw new PlaybackSessionGoneError(); });
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(2));
  expect(mocks.createSession.mock.calls[1][0]).toMatchObject({ ordinal: 1 });
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('playing'));
  expect(toast.error).not.toHaveBeenCalled();
});

test('a plan refused for an earlier PDF layout re-plans instead of failing playback', async () => {
  const toast = (await import('react-hot-toast')).default;
  // The TTS context owns the re-plan: it stops playback until the new plan is adopted.
  mocks.layoutChanged.mockImplementationOnce(() => { setProbePlaying(false); return true; });
  mocks.createSession.mockRejectedValueOnce(Object.assign(new Error('refused'), { status: 409, code: 'PLAN_LAYOUT_CHANGED' }));
  const f = await fixture();
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(mocks.layoutChanged).toHaveBeenCalledTimes(1));
  expect(f.playback.playbackPhase).toBe('idle');
  expect(mocks.createSession).toHaveBeenCalledTimes(1);
  expect(toast.error).not.toHaveBeenCalled();
});

test('a layout refusal that cannot re-plan reports the failure', async () => {
  const toast = (await import('react-hot-toast')).default;
  mocks.layoutChanged.mockReturnValueOnce(false);
  mocks.createSession.mockRejectedValueOnce(Object.assign(new Error('refused'), { status: 409, code: 'PLAN_LAYOUT_CHANGED' }));
  const f = await fixture();
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('failed'));
  expect(toast.error).toHaveBeenCalledTimes(1);
});

test('a seek on a session another tab cleared restarts even when its media fails first', async () => {
  const { PlaybackSessionGoneError } = await import('@/lib/client/api/tts');
  const toast = (await import('react-hot-toast')).default;
  const f = await fixture();
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('playing'));
  await act(async () => f.playback.togglePlay());
  // The clear's canceled snapshot leaves the seek target without audio.
  await act(async () => f.publishLayout({
    ...layout, status: 'canceled',
    segments: layout.segments.map((segment) => ({ ...segment, generated: false, estimated: true, audioState: 'pending' })),
  }));
  await act(async () => f.playback.seekPlaybackTo(25));

  let refuse!: () => void;
  mocks.activity.mockImplementationOnce(() => new Promise<undefined>((_resolve, reject) => {
    refuse = () => reject(new PlaybackSessionGoneError());
  }));
  // The removed session's media fails before its activation is refused.
  const audio = TestAudio.instance;
  const play = audio.play.bind(audio);
  let mediaFailed = false;
  audio.play = async () => {
    audio.play = play;
    mediaFailed = true;
    throw new DOMException('no source', 'NotSupportedError');
  };
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(mediaFailed).toBe(true));
  expect(f.playback.playbackPhase).not.toBe('failed');
  await act(async () => refuse());
  await vi.waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('playing'));
  expect(toast.error).not.toHaveBeenCalled();
});

test('an expiry deferred behind an activation leaves a later seek playing', async () => {
  const toast = (await import('react-hot-toast')).default;
  const f = await fixture();
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('playing'));
  await act(async () => f.playback.togglePlay());
  await act(async () => f.publishLayout({
    ...layout, status: 'canceled',
    segments: layout.segments.map((segment) => ({ ...segment, generated: false, estimated: true, audioState: 'pending' })),
  }));
  await act(async () => f.playback.seekPlaybackTo(25));

  let confirm!: () => void;
  mocks.activity.mockImplementationOnce(() => new Promise<undefined>((resolve) => {
    confirm = () => resolve(undefined);
  }));
  const audio = TestAudio.instance;
  const play = audio.play.bind(audio);
  let mediaFailed = false;
  audio.play = async () => {
    audio.play = play;
    mediaFailed = true;
    throw new DOMException('no source', 'NotSupportedError');
  };
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(mediaFailed).toBe(true));
  // A newer seek lands on ready audio before the first activation settles.
  await act(async () => f.publishLayout(layout));
  await act(async () => f.playback.seekPlaybackTo(5));
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('playing'));
  await act(async () => confirm());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(f.playback.playbackPhase).toBe('playing');
  expect(toast.error).not.toHaveBeenCalled();
});

const canceledLayout: TtsPlaybackSeekLayout = {
  ...layout, status: 'canceled',
  segments: layout.segments.map((segment) => ({ ...segment, generated: false, estimated: true, audioState: 'pending' })),
};

test('a session another tab cleared during playback pauses, and Play starts a new one', async () => {
  const { PlaybackSessionGoneError } = await import('@/lib/client/api/tts');
  const toast = (await import('react-hot-toast')).default;
  const f = await fixture();
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('playing'));
  mocks.activity.mockClear();
  // The worker refuses every write to the canceled session.
  mocks.activity.mockImplementation(async (...args: unknown[]) => {
    if (args[0] === true) throw new PlaybackSessionGoneError();
    return undefined;
  });
  await act(async () => f.publishLayout(canceledLayout));
  expect(mocks.activity).toHaveBeenCalledWith(true, true);
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('ready'));
  expect(TestAudio.instance.paused).toBe(true);
  // Starting a session is the user's call, so another tab keeps its session.
  expect(mocks.createSession).toHaveBeenCalledTimes(1);

  // Play's activation of the canceled session is refused; the new one is not.
  mocks.activity.mockImplementation(async () => undefined);
  mocks.activity.mockImplementationOnce(async () => { throw new PlaybackSessionGoneError(); });
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('playing'));
  expect(toast.error).not.toHaveBeenCalled();
});

test('a late canceled snapshot leaves a live session playing', async () => {
  const f = await fixture();
  await act(async () => f.playback.togglePlay());
  await vi.waitFor(() => expect(f.playback.playbackPhase).toBe('playing'));
  mocks.activity.mockClear();
  await act(async () => f.publishLayout(canceledLayout));
  expect(mocks.activity).toHaveBeenCalledWith(true, true);
  expect(mocks.createSession).toHaveBeenCalledTimes(1);
  expect(f.playback.playbackPhase).toBe('playing');
});

test('a start the browser refuses stops at once and Play resumes the same session', async () => {
  const play = vi.spyOn(TestAudio.prototype, 'play');
  try {
    // The silent unlock and the stream are both refused, as in Safari without a gesture.
    play.mockRejectedValue(new DOMException('', 'NotAllowedError'));
    const f = await fixture();
    await act(async () => f.playback.togglePlay());
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith('Press Play to start audio.', expect.anything()));
    expect(f.playback.playbackPhase).toBe('ready');
    expect(mocks.recovery.mock.results[0].value.check).not.toHaveBeenCalled();
    play.mockRestore();
    await act(async () => f.playback.togglePlay());
    expect(f.playback.playbackPhase).toBe('playing');
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
  } finally {
    play.mockRestore();
  }
});
