'use client';

import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import type { TtsPlaybackPlan } from '@/lib/shared/playback-plan';

/**
 * A tab opened before a PDF layout redo holds a plan the worker refuses. This
 * re-plans through the cache-clear path and, once the new plan is adopted,
 * resumes playback if it was playing. A re-plan that returns the refused plan
 * again cannot help, so each plan is recovered from at most once.
 */
export function usePlanLayoutRecovery(input: {
  recoveryRef: MutableRefObject<() => boolean>;
  isPlayingRef: MutableRefObject<boolean>;
  playbackPlanRef: MutableRefObject<TtsPlaybackPlan | null>;
  playbackPlanKey: string | null;
  restartSeqRef: MutableRefObject<number>;
  pauseEpochRef: MutableRefObject<number>;
  clearSegmentCaches: () => void;
  setIsPlaying: (isPlaying: boolean) => void;
  togglePlay: () => void;
}) {
  const {
    recoveryRef, isPlayingRef, playbackPlanRef, playbackPlanKey, restartSeqRef, pauseEpochRef,
    clearSegmentCaches, setIsPlaying, togglePlay,
  } = input;
  const recoveredPlanKeyRef = useRef<string | null>(null);
  const resumeRef = useRef<{ refusedPlanKey: string; restartSeq: number; pauseEpoch: number } | null>(null);

  const recover = useCallback(() => {
    const refusedPlanKey = playbackPlanRef.current?.planObjectKey ?? null;
    if (!refusedPlanKey || refusedPlanKey === recoveredPlanKeyRef.current) return false;
    recoveredPlanKeyRef.current = refusedPlanKey;
    const resume = isPlayingRef.current;
    clearSegmentCaches();
    resumeRef.current = resume ? { refusedPlanKey, restartSeq: restartSeqRef.current, pauseEpoch: pauseEpochRef.current } : null;
    return true;
  }, [clearSegmentCaches, isPlayingRef, pauseEpochRef, playbackPlanRef, restartSeqRef]);
  useEffect(() => {
    recoveryRef.current = recover;
  }, [recover, recoveryRef]);

  // Adoption replaces the plan and stops playback; a newer restart (another
  // setting change), the Play/Pause toggle or any Pause cancels the resume.
  useEffect(() => {
    const resume = resumeRef.current;
    if (!resume || !playbackPlanKey || playbackPlanKey === resume.refusedPlanKey) return;
    resumeRef.current = null;
    if (resume.restartSeq !== restartSeqRef.current || resume.pauseEpoch !== pauseEpochRef.current) return;
    isPlayingRef.current = true;
    setIsPlaying(true);
  }, [isPlayingRef, pauseEpochRef, playbackPlanKey, restartSeqRef, setIsPlaying]);

  return useCallback(() => {
    resumeRef.current = null;
    togglePlay();
  }, [togglePlay]);
}
