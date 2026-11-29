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
  playbackIntentRef: MutableRefObject<number>;
  clearSegmentCaches: () => void;
  setIsPlaying: (isPlaying: boolean) => void;
}) {
  const {
    recoveryRef, isPlayingRef, playbackPlanRef, playbackPlanKey, playbackIntentRef, clearSegmentCaches, setIsPlaying,
  } = input;
  const recoveredPlanKeyRef = useRef<string | null>(null);
  const resumeRef = useRef<{ refusedPlanKey: string; intent: number } | null>(null);

  const recover = useCallback(() => {
    const refusedPlanKey = playbackPlanRef.current?.planObjectKey ?? null;
    if (!refusedPlanKey || refusedPlanKey === recoveredPlanKeyRef.current) return false;
    recoveredPlanKeyRef.current = refusedPlanKey;
    const resume = isPlayingRef.current;
    clearSegmentCaches();
    resumeRef.current = resume ? { refusedPlanKey, intent: playbackIntentRef.current } : null;
    return true;
  }, [clearSegmentCaches, isPlayingRef, playbackIntentRef, playbackPlanRef]);
  useEffect(() => {
    recoveryRef.current = recover;
  }, [recover, recoveryRef]);

  // Adoption replaces the plan and stops playback; any Play, Pause or restart
  // since the re-plan began cancels the resume.
  useEffect(() => {
    const resume = resumeRef.current;
    if (!resume || !playbackPlanKey || playbackPlanKey === resume.refusedPlanKey) return;
    resumeRef.current = null;
    if (resume.intent !== playbackIntentRef.current) return;
    isPlayingRef.current = true;
    setIsPlaying(true);
  }, [isPlayingRef, playbackIntentRef, playbackPlanKey, setIsPlaying]);
}
