import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { usePlaybackAudioElement } from '@/hooks/audio/usePlaybackAudioElement';

const { primary, routed, reserve, dispose } = vi.hoisted(() => {
  const audio = () => ({
    defaultPlaybackRate: 1, playbackRate: 1,
    pause() {}, removeAttribute() {}, load() { this.playbackRate = this.defaultPlaybackRate; },
  });
  return { primary: audio(), routed: audio(), reserve: audio(), dispose: vi.fn() };
});

vi.mock('@/lib/client/tts/page-audio', () => ({ pageAudio: () => primary }));
vi.mock('@/lib/client/tts/playback-eq', () => ({
  DEFAULT_PLAYBACK_EQ: {},
  tryPrepareFragmentEq: () => [routed, reserve].map((audio) => ({ audio, dispose, setEq: () => undefined })),
}));

test('dropping EQ restores both rates on the pooled native element before load', async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(dom.document.getElementById('root') as unknown as HTMLElement);
  let player!: ReturnType<typeof usePlaybackAudioElement>;
  function Probe({ speed }: { speed: number }) {
    player = usePlaybackAudioElement({ audioContext: null, audioSpeed: speed });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe, { speed: 1.25 })));
    expect(player.prepareFragmentEffects(player.ensureAudio(), true)).toBe(routed);
    expect(player.ensureReserve()).toBe(reserve);
    await act(async () => root.render(createElement(Probe, { speed: 1.75 })));
    expect(primary).toMatchObject({ playbackRate: 1.25, defaultPlaybackRate: 1.25 });
    const restored = player.discardFragmentEffects();
    expect(restored).toBe(primary);
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(restored).toMatchObject({ playbackRate: 1.75, defaultPlaybackRate: 1.75 });
    restored.load();
    expect(restored.playbackRate).toBe(1.75);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
