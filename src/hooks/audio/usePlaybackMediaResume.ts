'use client';

import { useCallback, type MutableRefObject } from 'react';
import { playNarrationAudio } from '@/lib/client/tts/playback-audio-sink';
import { resumePlaybackMedia } from '@/lib/client/tts/playback-control';
import type { TtsPlaybackPhase } from '@/types/tts';

export function usePlaybackMediaResume(input: {
  isPlayingRef: MutableRefObject<boolean>;
  playbackInFlightRef: MutableRefObject<boolean>;
  playbackRunIdRef: MutableRefObject<number>;
  playbackStartIntent: MutableRefObject<number>;
  setIsPlaying: (value: boolean) => void;
  setPlaybackPhase: (phase: TtsPlaybackPhase) => void;
  activatePreparedSession: () => void;
  startPlaybackForegroundSync: (runId: number) => void;
  checkRecovery: () => void;
  onBlocked: () => void;
}) {
  const {
    isPlayingRef, playbackInFlightRef,
    playbackRunIdRef, playbackStartIntent, setIsPlaying, setPlaybackPhase,
    activatePreparedSession, startPlaybackForegroundSync, checkRecovery, onBlocked,
  } = input;
  return useCallback((audio: HTMLAudioElement) => {
    const runId = playbackRunIdRef.current;
    const intent = playbackStartIntent.current;
    activatePreparedSession();
    startPlaybackForegroundSync(runId);
    playbackInFlightRef.current = true;
    setPlaybackPhase('buffering');
    isPlayingRef.current = true;
    setIsPlaying(true);
    // Recovery also watches play() promises that never settle. Neither path
    // replaces the playback session or discards the generated-cache timeline.
    const isCurrent = () => runId === playbackRunIdRef.current
      && playbackStartIntent.current === intent && isPlayingRef.current;
    void resumePlaybackMedia(() => playNarrationAudio(audio, isCurrent), isCurrent).then((result) => {
      if (result.status === 'stale') checkRecovery();
      else if (result.status === 'blocked') onBlocked();
    });
  }, [
    isPlayingRef, playbackInFlightRef,
    playbackRunIdRef, playbackStartIntent, setIsPlaying, setPlaybackPhase,
    activatePreparedSession, startPlaybackForegroundSync, checkRecovery, onBlocked,
  ]);
}
