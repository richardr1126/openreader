import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { usePlaybackMediaResume } from '@/hooks/audio/usePlaybackMediaResume';
import { describe, expect, it, vi } from 'vitest';
import { playNarrationAudio, trackNarrationAudioContext, unlockNarrationAudioContext } from '@/lib/client/tts/playback-audio-sink';

function setup(initial: AudioContextState = 'suspended') {
  const out = { state: initial, resume: vi.fn<() => Promise<void>>() };
  const play = vi.fn(async () => {});
  const audio = { play } as unknown as HTMLMediaElement;
  return { out, play, audio, context: out as unknown as AudioContext };
}

describe('routed narration media', () => {
  it('calls native play synchronously even if the unrelated context is suspended', async () => {
    const { audio, play } = setup();
    const start = playNarrationAudio(audio, () => true);
    expect(play).toHaveBeenCalledOnce();
    await start;
  });

  it('plays only after the existing gesture resume has actually restored output', async () => {
    const { out, play, audio, context } = setup();
    trackNarrationAudioContext(audio, context);
    let finish!: () => void;
    out.resume.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    const unlock = unlockNarrationAudioContext(context);
    const start = playNarrationAudio(audio, () => true);
    expect(play).not.toHaveBeenCalled();
    out.state = 'running';
    finish();
    expect(await unlock).toBe(true);
    await start;
    expect(play).toHaveBeenCalledOnce();
  });

  it('blocks on a rejected or stalled resume without advancing routed media', async () => {
    const { out, audio, play, context } = setup();
    trackNarrationAudioContext(audio, context);
    out.resume.mockRejectedValueOnce(new Error('No audio output'));
    const failed = unlockNarrationAudioContext(context);
    await expect(playNarrationAudio(audio, () => true)).rejects.toHaveProperty('name', 'NotAllowedError');
    expect(await failed).toBe(false);
    out.resume.mockReturnValue(new Promise(() => {}));
    void unlockNarrationAudioContext(context);
    await expect(playNarrationAudio(audio, () => true, 1)).rejects.toHaveProperty('name', 'NotAllowedError');
    expect(play).not.toHaveBeenCalled();
  });

  it('blocks an already-suspended route even if no new statechange occurs', async () => {
    const { audio, play, context } = setup();
    trackNarrationAudioContext(audio, context);
    await expect(playNarrationAudio(audio, () => true)).rejects.toHaveProperty('name', 'NotAllowedError');
    expect(play).not.toHaveBeenCalled();
  });

  it('does not start a discarded route or a canceled play while resuming', async () => {
    const { out, audio, play, context } = setup();
    const untrack = trackNarrationAudioContext(audio, context);
    let finish!: () => void;
    out.resume.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    void unlockNarrationAudioContext(context);
    let current = true;
    const cancelled = playNarrationAudio(audio, () => current);
    const discarded = playNarrationAudio(audio, () => true);
    current = false;
    untrack();
    out.state = 'running';
    finish();
    await Promise.all([cancelled, discarded]);
    expect(play).not.toHaveBeenCalled();
  });
});

it('ignores a failed resume from before Pause → Play on the same retained run', async () => {
  const { window, document } = parseHTML('<html><body><div id="reader"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.getElementById('reader')!);
  try {
    const { out, context, audio, play } = setup();
    trackNarrationAudioContext(audio, context);
    const intent = { current: 1 };
    const active = { current: false };
    const blocked = vi.fn();
    let resume!: (media: HTMLAudioElement) => void;
    const Probe = () => {
      resume = usePlaybackMediaResume({
        isPlayingRef: active, playbackInFlightRef: { current: false }, playbackRunIdRef: { current: 7 },
        readPlaybackStartIntent: () => intent.current, setIsPlaying: () => {}, setPlaybackPhase: () => {},
        activatePreparedSession: () => {}, startPlaybackForegroundSync: () => {}, checkRecovery: () => {},
        onBlocked: blocked,
      });
      return null;
    };
    await act(async () => root.render(createElement(Probe)));

    let rejectFirst!: (error: Error) => void;
    let finishSecond!: () => void;
    out.resume
      .mockReturnValueOnce(new Promise<void>((_, reject) => { rejectFirst = reject; }))
      .mockReturnValueOnce(new Promise<void>(resolve => { finishSecond = resolve; }));
    void unlockNarrationAudioContext(context);
    resume(audio as HTMLAudioElement);

    active.current = false;
    intent.current += 1;
    void unlockNarrationAudioContext(context);
    resume(audio as HTMLAudioElement);
    await act(async () => rejectFirst(new Error('Previous audio resume refused')));
    expect(blocked).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    out.state = 'running';
    await act(async () => finishSecond());
    expect(blocked).not.toHaveBeenCalled();
    expect(play).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
