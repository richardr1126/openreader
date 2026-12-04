'use client';

import { useCallback, type MutableRefObject } from 'react';
import { resumePlaybackMedia } from '@/lib/client/tts/playback-control';
import type { TtsPlaybackPhase } from '@/types/tts';

export function usePlaybackMediaResume(input: {
  isPlayingRef: MutableRefObject<boolean>;
  playbackInFlightRef: MutableRefObject<boolean>;
  playbackRunIdRef: MutableRefObject<number>;
  setIsPlaying: (value: boolean) => void;
  setPlaybackPhase: (phase: TtsPlaybackPhase) => void;
  activatePreparedSession: () => void;
  startPlaybackForegroundSync: (runId: number) => void;
  checkRecovery: () => void;
  onBlocked: () => void;
}) {
  const {
    isPlayingRef, playbackInFlightRef,
    playbackRunIdRef, setIsPlaying, setPlaybackPhase,
    activatePreparedSession, startPlaybackForegroundSync, checkRecovery, onBlocked,
  } = input;
  return useCallback((audio: HTMLAudioElement) => {
    const runId = playbackRunIdRef.current;
    activatePreparedSession();
    startPlaybackForegroundSync(runId);
    playbackInFlightRef.current = true;
    setPlaybackPhase('buffering');
    isPlayingRef.current = true;
    setIsPlaying(true);
    // Recovery also watches play() promises that never settle. Neither path
    // replaces the playback session or discards the generated-cache timeline.
    void resumePlaybackMedia(() => audio.play(), () => (
      runId === playbackRunIdRef.current && isPlayingRef.current
    )).then((result) => {
      if (result.status === 'stale') checkRecovery();
      else if (result.status === 'blocked') onBlocked();
    });
  }, [
    isPlayingRef, playbackInFlightRef,
    playbackRunIdRef, setIsPlaying, setPlaybackPhase,
    activatePreparedSession, startPlaybackForegroundSync, checkRecovery, onBlocked,
  ]);
}
