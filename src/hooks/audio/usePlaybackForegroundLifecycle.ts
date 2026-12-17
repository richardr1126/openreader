'use client';

import { useEffect, type MutableRefObject } from 'react';
import { PlaybackSessionGoneError, type TtsPlaybackSeekLayout } from '@/lib/client/api/tts';
import type { PlaybackSessionState } from './usePlaybackProjection';

export function usePlaybackForegroundLifecycle(input: {
  layout: TtsPlaybackSeekLayout | null;
  playbackSessionRef: MutableRefObject<PlaybackSessionState | null>;
  playbackRunIdRef: MutableRefObject<number>;
  playbackActiveRef: MutableRefObject<boolean>;
  isPlayingRef: MutableRefObject<boolean>;
  unlockedAudioRef: MutableRefObject<HTMLAudioElement | null>;
  setWorkerPlaybackActive: (active: boolean, force: boolean) => Promise<unknown>;
  cancelPendingSeek: () => void;
  onSessionGone: () => void;
  refreshPlaybackTimeline: (url: string) => Promise<unknown>;
  projectPlaybackTime: (time: number) => void;
  documentTimeForAudio: (audio: HTMLAudioElement) => number;
}) {
  const { layout, playbackSessionRef, playbackRunIdRef, playbackActiveRef, isPlayingRef, unlockedAudioRef,
    setWorkerPlaybackActive, cancelPendingSeek, onSessionGone, refreshPlaybackTimeline, projectPlaybackTime,
    documentTimeForAudio } = input;
  const layoutStatus = layout?.status ?? null;
  const layoutSessionId = layout?.sessionId ?? null;
  // A cross-tab cache clear can evict the active session. Pause on confirmed
  // eviction rather than taking back a session that the other tab is using.
  useEffect(() => {
    if (layoutStatus !== 'canceled' || !isPlayingRef.current || !playbackActiveRef.current) return;
    const session = playbackSessionRef.current;
    if (!layoutSessionId || session?.sessionId !== layoutSessionId) return;
    const runId = playbackRunIdRef.current;
    void setWorkerPlaybackActive(true, true).catch((error) => {
      if (!(error instanceof PlaybackSessionGoneError)) return;
      if (runId !== playbackRunIdRef.current || playbackSessionRef.current !== session || !isPlayingRef.current) return;
      cancelPendingSeek();
      onSessionGone();
    });
  }, [cancelPendingSeek, isPlayingRef, layoutSessionId, layoutStatus, onSessionGone, playbackActiveRef,
    playbackRunIdRef, playbackSessionRef, setWorkerPlaybackActive]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible' || !playbackActiveRef.current) return;
      const session = playbackSessionRef.current;
      const audio = unlockedAudioRef.current;
      if (!session || !audio || audio.paused || audio.ended) return;
      void refreshPlaybackTimeline(session.timelineUrl).then(() => {
        if (!playbackActiveRef.current || playbackSessionRef.current !== session || unlockedAudioRef.current !== audio
          || audio.paused || audio.ended) return;
        projectPlaybackTime(documentTimeForAudio(audio));
      }).catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [documentTimeForAudio, playbackActiveRef, playbackSessionRef, projectPlaybackTime, refreshPlaybackTimeline, unlockedAudioRef]);
}
