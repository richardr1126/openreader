'use client';

import { useEffect, type MutableRefObject } from 'react';

export function usePlaybackRunLifecycle(input: {
  isPlaying: boolean;
  canStartPlayback: boolean;
  playbackActiveRef: MutableRefObject<boolean>;
  playbackInFlightRef: MutableRefObject<boolean>;
  playWorkerPlaybackStream: () => Promise<void>;
  invalidatePlaybackRun: () => void;
  stopPlaybackForegroundSync: () => void;
}) {
  const { isPlaying, canStartPlayback, playbackActiveRef, playbackInFlightRef,
    playWorkerPlaybackStream, invalidatePlaybackRun, stopPlaybackForegroundSync } = input;
  useEffect(() => {
    if (!isPlaying) {
      playbackInFlightRef.current = false;
      return;
    }
    if (!canStartPlayback) return;
    if (playbackActiveRef.current) return;
    if (playbackInFlightRef.current) return;
    playbackInFlightRef.current = true;
    void playWorkerPlaybackStream();
  }, [canStartPlayback, isPlaying, playbackActiveRef, playbackInFlightRef, playWorkerPlaybackStream]);

  // A start still in flight must not reach the audio element the next reader uses.
  useEffect(() => () => {
    invalidatePlaybackRun();
    stopPlaybackForegroundSync();
  }, [invalidatePlaybackRun, stopPlaybackForegroundSync]);
}
