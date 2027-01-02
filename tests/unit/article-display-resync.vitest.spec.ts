import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../../packages/browser-extension/src/article-player-icons.jsx', () => ({ mountArticlePlayerIcons: () => undefined }));

afterEach(() => vi.unstubAllGlobals());

test.each(['visibility', 'frame-gap', 'article-end', 'retired-gap'])('handles %s after the display stops drawing', async trigger => {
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
  const parent = new EventTarget();
  const win = Object.assign(new EventTarget(), {
    parent, location: { hash: '#01fd0960-c2d6-4cbe-8ad0-b9f2edc3d7aa' },
  });
  const nodes = new Map();
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    querySelector(selector: string) {
      if (!nodes.has(selector)) nodes.set(selector, Object.assign(new EventTarget(), {
        dataset: {}, setAttribute: vi.fn(),
      }));
      return nodes.get(selector);
    },
  });
  let raf: FrameRequestCallback;
  const requestFrame = (cb: FrameRequestCallback) => { raf = cb; return 1; };
  const timeline = {
    sessionId: 'one', status: trigger === 'retired-gap' ? 'succeeded' : 'running', durationMs: 30_000,
    ...(trigger === 'retired-gap' ? { stopReason: 'provider_retired' } : {}),
    segments: [0, 1, 2].map(ordinal => ({
      ordinal, startMs: ordinal * 10000, endMs: (ordinal + 1) * 10000, durationMs: 10000,
      generated: trigger !== 'retired-gap' || ordinal !== 1,
      audioState: trigger === 'retired-gap' && ordinal === 1 ? 'pending' : 'ready', durationSource: 'exact',
      alignment: { words: [
        { startSec: 0, endSec: 4, charStart: 0, charEnd: 3 },
        { startSec: 4, endSec: 10, charStart: 4, charEnd: 7 },
      ] },
    })),
  };
  type Message = { intent: string; minOrdinal?: number; word?: unknown };
  type Result = { value: unknown };
  let finishRefresh: (result: Result) => void;
  let timelineReads = 0;
  const sendMessage = vi.fn(async ({ intent }: Message): Promise<Result> => {
    switch (intent) {
      case 'connect': return { value: { id: 'article' } };
      case 'prepare': return { value: { status: 'ready', segments: [] } };
      case 'voice': return { value: { voiceName: 'Voice' } };
      case 'map': return { value: { covered: true, firstOrdinal: 0, lastOrdinal: trigger === 'article-end' ? 1 : 2 } };
      case 'session': return { value: { sessionId: 'one', sessionInstanceId: 'instance', audioUrl: 'https://worker.test/v1/tts-playback/sessions/one/audio' } };
      case 'timeline': {
        if (++timelineReads === 1) return { value: timeline };
        return new Promise<Result>(resolve => { finishRefresh = resolve; });
      }
      default: return { value: { matched: true, following: true, revision: 0 } };
    }
  });

  vi.stubGlobal('Audio', function () { return audio; });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('requestAnimationFrame', requestFrame);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal('browser', { runtime: { sendMessage }, storage: { onChanged: { addListener() {}, removeListener() {} } } });

  await import('../../packages/browser-extension/src/article-player-frame.js');
  try {
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1));
    const previousSrc = audio.src;
    const now = performance.now();
    raf!(now);
    if (trigger === 'retired-gap') {
      // A background tab may miss frames and jump past the first gap.
      // Do not paint a later cached island over the retired stream's silence.
      audio.currentTime = 25;
      audio.dispatchEvent(new Event('timeupdate'));
      expect(audio.pause).toHaveBeenCalledTimes(1);
      expect(nodes.get('#status-detail').textContent).toContain('OpenAI speech is retired');
      expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ intent: 'word', ordinal: 2 }));
      return;
    }
    if (trigger === 'article-end') {
      audio.currentTime = 24;
      doc.dispatchEvent(new Event('visibilitychange'));
      // The worker has not answered yet. Use the known boundary to stop.
      expect(timelineReads).toBe(2);
      raf!(now + 1500);
      expect(audio.pause).toHaveBeenCalledTimes(1);
      expect(nodes.get('#status-label').textContent).toBe('Finished');
      finishRefresh!({ value: timeline });
      return;
    }
    if (trigger === 'visibility') {
      audio.currentTime = 12;
      doc.dispatchEvent(new Event('visibilitychange'));
      raf!(now + 1500);
    } else {
      // Still-throttled frames don't drive timeline reads. The last drawn
      // sentence is intentionally different from the audible one on resume.
      audio.currentTime = 2;
      raf!(now + 1500);
      audio.currentTime = 3;
      raf!(now + 3000);
      expect(timelineReads).toBe(1);
      audio.currentTime = 12;
      raf!(now + 3016);
    }
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ intent: 'timeline', minOrdinal: 1 })));
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ intent: 'word', word: { ordinal: 1, start: 4, end: 7 } }));
    expect(timelineReads).toBe(2);

    audio.currentTime = 16;
    finishRefresh!({ value: timeline });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      intent: 'word', word: { ordinal: 1, start: 4, end: 7 },
    })));
    expect(audio.src).toBe(previousSrc);
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(audio.pause).not.toHaveBeenCalled();
    expect(audio.currentTime).toBe(16);
  } finally {
    win.dispatchEvent(new Event('pagehide'));
  }
});
