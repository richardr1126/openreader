import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { usePlanLayoutRecovery } from '@/hooks/audio/usePlanLayoutRecovery';
import type { TtsPlaybackPlan } from '@/lib/shared/playback-plan';

let root: Root;
beforeEach(() => {
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.getElementById('root') as unknown as HTMLElement);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function setup() {
  const refs = {
    recoveryRef: { current: () => false },
    isPlayingRef: { current: true },
    playbackPlanRef: { current: { planObjectKey: 'plans/refused.json' } as TtsPlaybackPlan },
    restartSeqRef: { current: 0 },
    pauseEpochRef: { current: 0 },
  };
  const setIsPlaying = vi.fn();
  function Probe({ playbackPlanKey }: { playbackPlanKey: string }) {
    usePlanLayoutRecovery({ ...refs, playbackPlanKey, clearSegmentCaches: vi.fn(), setIsPlaying, togglePlay: vi.fn() });
    return null;
  }
  const render = (playbackPlanKey: string) => act(() => root.render(createElement(Probe, { playbackPlanKey })));
  render('plans/refused.json');
  return { refs, setIsPlaying, render };
}

test('a re-plan started while playing resumes on the new plan', () => {
  const { refs, setIsPlaying, render } = setup();
  expect(refs.recoveryRef.current()).toBe(true);
  render('plans/relaid.json');
  expect(setIsPlaying).toHaveBeenCalledWith(true);
});

test('a Pause during the re-plan keeps the new plan paused', () => {
  const { refs, setIsPlaying, render } = setup();
  expect(refs.recoveryRef.current()).toBe(true);
  refs.pauseEpochRef.current += 1;
  render('plans/relaid.json');
  expect(setIsPlaying).not.toHaveBeenCalled();
});
