import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../../packages/browser-extension/src/article-player-icons.jsx', () => ({ mountArticlePlayerIcons: () => undefined }));

afterEach(() => vi.unstubAllGlobals());

test('adjacent sentence controls keep the worker session and preserve play or pause intent', async () => {
  vi.resetModules();
  class FakeAudio extends EventTarget {
    paused = true;
    ended = false;
    error = null;
    currentTime = 0;
    src = '';
    play = vi.fn(async () => { this.paused = false; this.dispatchEvent(new Event('playing')); });
    pause = vi.fn(() => { this.paused = true; });
    load = vi.fn();
    removeAttribute = vi.fn();
  }
  const audio = new FakeAudio();
  const win = Object.assign(new EventTarget(), {
    parent: new EventTarget(), location: { hash: '#01fd0960-c2d6-4cbe-8ad0-b9f2edc3d7aa' },
  });
  const nodes = new Map<string, EventTarget & { dataset: Record<string, string>; disabled: boolean; setAttribute: ReturnType<typeof vi.fn> }>();
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    querySelector(selector: string) {
      if (!nodes.has(selector)) nodes.set(selector, Object.assign(new EventTarget(), {
        dataset: {}, disabled: true, setAttribute: vi.fn(),
      }));
      return nodes.get(selector)!;
    },
  });
  const timeline = {
    sessionId: 'one', status: 'running', durationMs: 50000,
    segments: [0, 1, 2, 3, 4].map(ordinal => ({
      ordinal, startMs: ordinal * 10000, endMs: (ordinal + 1) * 10000, durationMs: 10000,
      generated: true, audioState: 'ready', durationSource: 'exact',
    })),
  };
  type Message = { intent: string; cursor?: { ordinal: number; playbackActive: boolean; sessionInstanceId: string } };
  const sendMessage = vi.fn(async ({ intent }: Message) => {
    switch (intent) {
      case 'connect': return { value: { id: 'article' } };
      case 'prepare': return { value: { status: 'ready', segments: [] } };
      case 'voice': return { value: { voiceName: 'Voice' } };
      case 'map': return { value: { covered: true, firstOrdinal: 1, lastOrdinal: 3 } };
      case 'session': return { value: { sessionId: 'one', sessionInstanceId: 'original-instance', audioUrl: 'https://worker.test/v1/tts-playback/sessions/one/audio' } };
      case 'timeline': return { value: timeline };
      default: return { value: { matched: true, following: true, revision: 0 } };
    }
  });

  vi.stubGlobal('Audio', function () { return audio; });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal('browser', { runtime: { sendMessage }, storage: { onChanged: { addListener() {}, removeListener() {} } } });

  await import('../../packages/browser-extension/src/article-player-frame.js');
  const click = (selector: string) => nodes.get(selector)!.dispatchEvent(new Event('click'));
  const startOrdinal = () => new URL(audio.src).searchParams.get('fromOrdinal');
  try {
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1));
    expect(nodes.get('#skip-backward')!.disabled).toBe(true);
    expect(startOrdinal()).toBe('1');
    click('#listen');

    click('#skip-forward');
    click('#skip-forward');
    click('#skip-forward'); // The final plan row is provenance, not article text.
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(startOrdinal()).toBe('1'); // A paused skip never opens media.
    expect(nodes.get('#skip-forward')!.disabled).toBe(true);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      intent: 'cursor', cursor: { ordinal: 3, playbackActive: false, sessionInstanceId: 'original-instance' },
    })));
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ intent: 'word', ordinal: 3, word: null }));

    click('#listen');
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(startOrdinal()).toBe('3');
    click('#skip-backward');
    click('#skip-backward');
    click('#skip-backward'); // No replay of titles before the mapped body.
    expect(audio.play).toHaveBeenCalledTimes(4);
    expect(startOrdinal()).toBe('1');
    expect(nodes.get('#skip-backward')!.disabled).toBe(true);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      intent: 'cursor', cursor: { ordinal: 2, playbackActive: true, sessionInstanceId: 'original-instance' },
    })));
    // Safari can block a media reopen. Preserve the selected sentence and
    // offer Play rather than replacing the worker session or skipping again.
    audio.play.mockRejectedValueOnce(new DOMException('User activation required', 'NotAllowedError'));
    click('#skip-forward');
    await vi.waitFor(() => expect(nodes.get('#listen')!.dataset.playing).toBe('false'));
    expect(startOrdinal()).toBe('2');
    click('#listen');
    expect(nodes.get('#listen')!.dataset.playing).toBe('true');
    expect(startOrdinal()).toBe('2');
    expect(sendMessage.mock.calls.filter(([message]) => message.intent === 'session')).toHaveLength(1);
  } finally {
    win.dispatchEvent(new Event('pagehide'));
  }
});
