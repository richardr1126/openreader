'use client';

import { useEffect, type MutableRefObject } from 'react';

export function usePlaybackRunLifecycle(input: {
  isPlaying: boolean;
  eqContext: AudioContext | null;
  hasRoutedEffects: () => boolean;
  onEqInterrupted: () => void;
  canStartPlayback: boolean;
  playbackActiveRef: MutableRefObject<boolean>;
  playbackInFlightRef: MutableRefObject<boolean>;
  playWorkerPlaybackStream: () => Promise<void>;
  invalidatePlaybackRun: () => void;
  stopPlaybackForegroundSync: () => void;
}) {
  const { eqContext, hasRoutedEffects, onEqInterrupted } = input;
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

  useEffect(() => {
    if (!eqContext || !isPlaying) return;
    const pauseIfSilent = () => {
      // A routed media element may keep advancing during an audio interruption.
      // Pause at the retained position; the next Play gesture can unlock audio.
      if (eqContext.state !== 'running' && hasRoutedEffects()) onEqInterrupted();
    };
    eqContext.addEventListener('statechange', pauseIfSilent);
    return () => eqContext.removeEventListener('statechange', pauseIfSilent);
  }, [eqContext, hasRoutedEffects, isPlaying, onEqInterrupted]);
}
