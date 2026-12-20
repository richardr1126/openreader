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
