import { act, createElement, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { expect, test, vi } from 'vitest';
import { useMediaSession, type MediaSessionInput } from '@/hooks/audio/useMediaSession';

test('OS Play reads the committed controls before passive effects run', async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler>();
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('MediaMetadata', class {});
  vi.stubGlobal('navigator', { mediaSession: {
    setActionHandler: (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      if (handler) handlers.set(action, handler);
      else handlers.delete(action);
    },
    setPositionState: vi.fn(),
  } });
  const root = createRoot(dom.document.getElementById('root') as unknown as HTMLElement);
  const beforeReady = vi.fn();
  const afterReady = vi.fn();
  const input: MediaSessionInput = {
    title: null, artworkUrl: null, isPlaying: false, positionSec: 0, durationSec: 10, playbackRate: 1,
    togglePlay: beforeReady, skipForward: vi.fn(), skipBackward: vi.fn(), seekTo: vi.fn(),
  };
  function Player({ controls, dispatch }: { controls: MediaSessionInput; dispatch: boolean }) {
    useMediaSession(controls);
    useLayoutEffect(() => {
      if (dispatch) handlers.get('play')!({ action: 'play' });
    }, [controls, dispatch]);
    return null;
  }
  try {
    await act(async () => root.render(createElement(Player, { controls: input, dispatch: false })));
    await act(async () => root.render(createElement(Player, { controls: { ...input, togglePlay: afterReady }, dispatch: true })));
    expect(afterReady).toHaveBeenCalledOnce();
    expect(beforeReady).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
