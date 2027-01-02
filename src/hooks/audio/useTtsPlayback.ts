'use client';

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import toast from 'react-hot-toast';
import {
  type TTSSentenceAlignment,
  type TtsPlaybackPhase,
} from '@/types/tts';
import {
  createTtsPlaybackSession,
  isPlanLayoutChangedError,
  PlaybackSessionGoneError,
  type TtsPlaybackPlanPayload,
  type TtsPlaybackSeekLayout,
} from '@/lib/client/api/tts';
import type { TTSRequestHeaders } from '@/types/client';
import type { TtsPlaybackPlan } from '@/lib/shared/playback-plan';
import {
  createRetiredGapStopper, isPlaybackAbortError,
  resumePlaybackMedia,
  waitForPlaybackStartBuffer,
} from '@/lib/client/tts/playback-control';
import { playNarrationAudio } from '@/lib/client/tts/playback-audio-sink';
import { usePlaybackAudioElement } from '@/hooks/audio/usePlaybackAudioElement';
import type { PlaybackEqSettings } from '@/lib/client/tts/playback-eq';
import { usePlaybackRunLifecycle } from '@/hooks/audio/usePlaybackRunLifecycle';
import { usePlaybackMediaResume } from '@/hooks/audio/usePlaybackMediaResume';
import { usePlaybackSeek, useRetiredCacheSeekRestart } from '@/hooks/audio/usePlaybackSeek';
import { createPlaybackRecovery, createTtsMediaRecovery } from '@/lib/client/tts/playback-recovery';
import { installPlaybackMediaEvents } from '@/lib/client/tts/playback-media-events';
import { usePlaybackForegroundSync } from '@/hooks/audio/usePlaybackForegroundSync';
import { usePlaybackForegroundLifecycle } from '@/hooks/audio/usePlaybackForegroundLifecycle';
import { restingPlayheadSec } from '@/lib/client/tts/playback-timeline-track';
import {
  createPlaybackProjectionSession,
  usePlaybackProjection,
  type PlaybackSessionState,
} from '@/hooks/audio/usePlaybackProjection';
import type { CanonicalTtsSegment } from '@openreader/tts/segment-plan';
import { OPENAI_SPEECH_RETIRED_MESSAGE } from '@openreader/tts/provider-policy';
import { isPlaybackSlotPlayable } from '@openreader/tts/playback-buffer';
export type TtsPlaybackPlanRequest = {
  payload: TtsPlaybackPlanPayload;
  headers: TTSRequestHeaders;
};
export type TtsPlaybackSessionRequest = TtsPlaybackPlanRequest & {
  selectedOrdinal: number;
};

type PlaybackController = {
  buildPlaybackPlanRequest: () => TtsPlaybackPlanRequest | null;
  buildPlaybackSessionRequest: () => TtsPlaybackSessionRequest | null;
  getPlaybackPlan: () => TtsPlaybackPlan | null;
  applyPlaybackPlan: (plan: TtsPlaybackPlan) => TtsPlaybackPlan;
};

type UseTtsPlaybackInput = {
  audioContext: AudioContext | null;
  audioSpeed: number;
  playbackEq?: PlaybackEqSettings;
  canStartPlayback: boolean;
  isPlaying: boolean;
  isPlayingRef: MutableRefObject<boolean>;
  playbackSegmentsRef: MutableRefObject<CanonicalTtsSegment[]>;
  playbackSeekLayout: TtsPlaybackSeekLayout | null;
  selectedOrdinal: number | null;
  selectedOrdinalRef: MutableRefObject<number | null>;
  playbackRunIdRef: MutableRefObject<number>;
  setIsPlaying: (isPlaying: boolean) => void;
  syncPlaybackLocator?: (locator: import('@/types/client').TTSSegmentLocator | null) => void;
  setSelectedOrdinal: (ordinal: number | null) => void;
  setPlaybackSeekLayout: (layout: TtsPlaybackSeekLayout | null) => void;
  setCurrentSentenceAlignment: (alignment: TTSSentenceAlignment | undefined) => void;
  setCurrentWordIndex: (wordIndex: number | null) => void;
  onAdvance: () => void | Promise<void>;
  /** Re-plans after a PDF layout redo and resumes; false when it cannot. */
  onPlanLayoutChanged: () => boolean;
  controller: PlaybackController;
};

export function useTtsPlayback(input: UseTtsPlaybackInput) {
  const {
    audioContext,
    audioSpeed,
    playbackEq,
    canStartPlayback,
    isPlaying,
    isPlayingRef,
    playbackSegmentsRef,
    playbackSeekLayout,
    selectedOrdinal,
    selectedOrdinalRef,
    playbackRunIdRef,
    setIsPlaying,
    syncPlaybackLocator,
    setSelectedOrdinal,
    setPlaybackSeekLayout,
    setCurrentSentenceAlignment,
    setCurrentWordIndex,
    onAdvance,
    onPlanLayoutChanged,
    controller,
  } = input;
  const playbackEqEnabled = playbackEq?.enabled === true;
  const playbackInFlightRef = useRef(false);
  const playbackStartIntent = useRef(0);
  const readPlaybackStartIntent = useCallback(() => playbackStartIntent.current, []);
  const sessionEqEnabled = useRef(false);
  const playbackSessionRef = useRef<PlaybackSessionState | null>(null);
  const playbackActiveRef = useRef(false);
  const playbackRequestAbortRef = useRef<AbortController | null>(null);
  const playbackRecoveryRef = useRef<ReturnType<typeof createPlaybackRecovery> | null>(null);
  const nativeMediaEvents = useRef<((audio: HTMLAudioElement) => void) | null>(null);
  const nativeFailure = useRef<((error: unknown) => void) | null>(null);
  const latestSeekLayoutRef = useRef(playbackSeekLayout);
  useEffect(() => {
    const activeSessionId = playbackSessionRef.current?.sessionId;
    if (playbackSeekLayout && activeSessionId && playbackSeekLayout.sessionId !== activeSessionId) return;
    latestSeekLayoutRef.current = playbackSeekLayout;
  }, [playbackSeekLayout]);
  const setActivePlaybackSeekLayout = useCallback((layout: TtsPlaybackSeekLayout | null) => {
    const activeSessionId = playbackSessionRef.current?.sessionId;
    if (layout && (!activeSessionId || layout.sessionId !== activeSessionId)) return;
    latestSeekLayoutRef.current = layout;
    setPlaybackSeekLayout(layout);
  }, [setPlaybackSeekLayout]);
  const checkRecovery = useCallback(() => { playbackRecoveryRef.current?.check(); }, []);
  const [playbackPhase, setPlaybackPhase] = useState<TtsPlaybackPhase>('idle');
  const {
    audioRef: unlockedAudioRef,
    clearAudioSource,
    ensureAudio,
    ensureReserve,
    activateAudio,
    prepareProgressiveEffects,
    prepareFragmentEffects, discardFragmentEffects, hasRoutedEffects,
    unlockAudioOnUserGesture,
  } = usePlaybackAudioElement({ audioContext, audioSpeed, playbackEq });
  const onNativeSwap = useCallback((audio: HTMLAudioElement) => {
    activateAudio(audio);
    nativeMediaEvents.current?.(audio);
  }, [activateAudio]);
  const onNativeFailure = useCallback((error: unknown) => nativeFailure.current?.(error), []);

  const {
    playbackCursorOrdinalRef,
    advanceNativeAtEnd, nextNativeOrdinal, getPlaybackStreamStartOrdinal,
    isWaitingForNativeNext,
    pumpNative,
    playbackTimeSec,
    documentTimeForAudio,
    projectPlaybackTime,
    publishPlaybackTimeSec,
    refreshPlaybackTimeline,
    setPlaybackStreamAnchor,
    resetPlaybackProjection,
    seedPlaybackTimeline,
    cancelMediaPosition,
    setAudioDocumentTime,
    startPlaybackProjectionLoop,
    stopPlaybackProjectionLoop,
  } = usePlaybackProjection({
    playbackRunIdRef,
    playbackSessionRef,
    selectedOrdinalRef,
    setCurrentSentenceAlignment,
    setCurrentWordIndex,
    setSelectedOrdinal,
    syncPlaybackLocator,
    ensureReserve,
    onNativeSwap,
    onNativeFailure,
    prepareProgressiveEffects,
    prepareFragmentEffects,
    discardFragmentEffects,
    hasRoutedEffects,
    readPlaybackStartIntent,
    shouldProject: (): boolean => isPlayingRef.current && !hasPendingSeek(),
  });
  useEffect(() => {
    if (isPlaying) return;
    const restingSec = restingPlayheadSec(playbackSeekLayout, selectedOrdinal, playbackTimeSec);
    if (restingSec !== null) publishPlaybackTimeSec(restingSec, { force: true });
  }, [isPlaying, playbackSeekLayout, playbackTimeSec, publishPlaybackTimeSec, selectedOrdinal]);
  const {
    modelDownload,
    setWorkerPlaybackActive,
    renewPlaybackAudio,
    startPlaybackForegroundSync,
    stopPlaybackForegroundSync,
    updateWorkerPlaybackCursor,
    refreshPlaybackOverview,
  } = usePlaybackForegroundSync({
    playbackCursorOrdinalRef,
    playbackRunIdRef,
    playbackSessionRef,
    refreshPlaybackTimeline,
    setPlaybackSeekLayout: setActivePlaybackSeekLayout,
  });
  const activationRef = useRef<Promise<void> | null>(null), retiredCacheSeekRef = useRef<(() => void) | null>(null);
  const expirePendingSeek = useCallback(() => {
    if (!isPlayingRef.current) {
      setPlaybackPhase('ready');
      return;
    }
    isPlayingRef.current = false;
    unlockedAudioRef.current?.pause();
    setWorkerPlaybackActive(false);
    stopPlaybackProjectionLoop();
    stopPlaybackForegroundSync();
    playbackInFlightRef.current = false;
    setIsPlaying(false);
    setPlaybackPhase('failed');
    toast.error('Audio was not ready after waiting. Try Play again.', {
      id: 'tts-playback-error',
      duration: 7000,
    });
  }, [
    isPlayingRef,
    setIsPlaying,
    setWorkerPlaybackActive,
    stopPlaybackForegroundSync,
    stopPlaybackProjectionLoop,
    unlockedAudioRef,
  ]);
  // Media on a session a cache clear removed fails at about the time its
  // activation is refused. The refusal owns that outcome: it restarts playback
  // from the same passage instead of reporting the wait as failed.
  // A deferred expiry applies only while no later seek or run replaced it.
  const onPendingSeekExpired = useCallback((isCurrent: () => boolean) => {
    const activation = activationRef.current;
    if (!activation) {
      expirePendingSeek();
      return;
    }
    void activation.then(() => {
      if (isCurrent()) expirePendingSeek();
    }, (error) => {
      if (!(error instanceof PlaybackSessionGoneError) && isCurrent()) expirePendingSeek();
    });
  }, [expirePendingSeek]);
  // The prepared session and position stay, so Play resumes them.
  const onBlocked = useCallback(() => {
    isPlayingRef.current = false;
    unlockedAudioRef.current?.pause();
    setWorkerPlaybackActive(false);
    stopPlaybackProjectionLoop();
    stopPlaybackForegroundSync();
    playbackInFlightRef.current = false;
    setIsPlaying(false);
    setPlaybackPhase('ready');
    toast.error('Press Play to start audio.', { id: 'tts-playback-error' });
  }, [
    isPlayingRef, setIsPlaying, setWorkerPlaybackActive,
    stopPlaybackForegroundSync, stopPlaybackProjectionLoop, unlockedAudioRef,
  ]);
  const {
    cancelPendingSeek,
    getPendingSeekOrdinal,
    getPendingSeekOffsetSec,
    hasPendingSeek,
    seekPlaybackTo,
    seekPlaybackToOrdinal,
    startPendingSeek,
    syncActivePlaybackToOrdinal,
  } = usePlaybackSeek({
    audioRef: unlockedAudioRef,
    audioSpeed,
    isPlayingRef,
    onPendingSeekExpired, retiredCacheSeekRef,
    onBlocked,
    playbackActiveRef,
    playbackRunIdRef,
    playbackSeekLayout,
    playbackSessionRef,
    cancelMediaPosition,
    projectPlaybackTime,
    publishPlaybackTimeSec,
    setAudioDocumentTime,
    setPlaybackPhase,
    setSelectedOrdinal,
    syncPlaybackLocator,
    updateWorkerPlaybackCursor,
  });

  const stopPlaybackRecovery = useCallback(() => {
    playbackRecoveryRef.current?.stop();
    playbackRecoveryRef.current = null;
  }, []);

  const abortPlaybackRequest = useCallback(() => {
    playbackRequestAbortRef.current?.abort();
    playbackRequestAbortRef.current = null;
  }, []);

  const invalidatePlaybackRun = useCallback(() => {
    playbackRunIdRef.current += 1;
    stopPlaybackRecovery();
    playbackInFlightRef.current = false;
    abortPlaybackRequest();
  }, [abortPlaybackRequest, playbackRunIdRef, stopPlaybackRecovery]);

  const resetPlaybackSession = useCallback((options?: { clearSeekLayout?: boolean; preservePosition?: boolean }) => {
    stopPlaybackRecovery();
    stopPlaybackForegroundSync();
    playbackActiveRef.current = false;
    nativeMediaEvents.current = null;
    nativeFailure.current = null;
    playbackSessionRef.current = null;
    if (options?.clearSeekLayout) {
      latestSeekLayoutRef.current = null;
      setPlaybackSeekLayout(null);
    }
    resetPlaybackProjection({ preservePosition: options?.preservePosition });
    setPlaybackPhase('idle');
  }, [resetPlaybackProjection, setPlaybackSeekLayout, stopPlaybackForegroundSync, stopPlaybackRecovery]);

  const abortAudio = useCallback(() => {
    setWorkerPlaybackActive(false); invalidatePlaybackRun();
    cancelPendingSeek(); resetPlaybackSession();
    clearAudioSource();
    setCurrentWordIndex(null);
  }, [
    cancelPendingSeek,
    clearAudioSource,
    invalidatePlaybackRun,
    resetPlaybackSession,
    setWorkerPlaybackActive,
    setCurrentWordIndex,
  ]);

  const pauseActivePlayback = useCallback(() => {
    playbackStartIntent.current += 1;
    if (!playbackActiveRef.current) invalidatePlaybackRun();
    isPlayingRef.current = false;
    setWorkerPlaybackActive(false);
    const audio = unlockedAudioRef.current;
    if (audio) {
      try {
        audio.pause();
      } catch (error) {
        console.warn('Error pausing TTS audio:', error);
      }
    }
    stopPlaybackProjectionLoop();
    stopPlaybackForegroundSync();
    playbackInFlightRef.current = false;
    setPlaybackPhase('ready');
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'paused';
    }
  }, [
    invalidatePlaybackRun,
    isPlayingRef,
    setPlaybackPhase,
    setWorkerPlaybackActive,
    stopPlaybackForegroundSync,
    stopPlaybackProjectionLoop,
    unlockedAudioRef,
  ]);

  const playWorkerPlaybackStream = useCallback(async () => {
    const runId = playbackRunIdRef.current;
    const startupStartedAt = performance.now();
    const startupTiming = { prepareMs: 0, activateMs: 0, readinessMs: 0 };
    let startupReported = false;
    if (!isPlayingRef.current) {
      playbackInFlightRef.current = false;
      return;
    }
    const request = controller.buildPlaybackPlanRequest();
    if (!request) {
      playbackInFlightRef.current = false;
      return;
    }

    const retainedLayout = latestSeekLayoutRef.current;
    const retainedSlot = retainedLayout?.segments.find((segment) => segment.ordinal === selectedOrdinalRef.current);
    const retainedOffsetSec = retainedSlot?.generated
      ? Math.max(0, Math.min(playbackTimeSec - retainedSlot.startMs / 1000, (retainedSlot.durationMs - 1) / 1000)) : 0;
    const startOffset = () => getPendingSeekOrdinal() !== null ? getPendingSeekOffsetSec() : retainedOffsetSec;
    resetPlaybackSession({ preservePosition: true });
    setPlaybackPhase('planning');
    clearAudioSource();

    try {
      const plan = controller.getPlaybackPlan();
      if (runId !== playbackRunIdRef.current) return;
      if (!plan?.planId || !plan.planSignature) {
        throw new Error('The bootstrap playback plan is not ready');
      }
      const sessionRequest = controller.buildPlaybackSessionRequest();
      const selectedOrdinal = sessionRequest?.selectedOrdinal;
      if (!sessionRequest || !Number.isFinite(Number(selectedOrdinal))) {
        throw new Error('TTS playback requires a selected worker-plan segment');
      }
      const sessionPayload = {
        documentId: sessionRequest.payload.documentId,
        planId: plan.planId,
        planSignature: plan.planSignature,
        ordinal: Math.max(0, Math.floor(Number(selectedOrdinal))),
        audioStorageFormat: sessionRequest.payload.settings.audioStorageFormat,
      };
      const requestController = new AbortController();
      playbackRequestAbortRef.current?.abort();
      playbackRequestAbortRef.current = requestController;
      const session = await (async () => {
        try {
          return await createTtsPlaybackSession(sessionPayload, requestController.signal);
        } finally {
          if (playbackRequestAbortRef.current === requestController) {
            playbackRequestAbortRef.current = null;
          }
        }
      })();
      if (runId !== playbackRunIdRef.current) return;
      if (!session.sessionInstanceId) throw new Error('Prepared TTS playback session was missing its instance identity');
      startupTiming.prepareMs = performance.now() - startupStartedAt;

      const activePlayback = createPlaybackProjectionSession(
        session, plan.planId, sessionPayload.audioStorageFormat, renewPlaybackAudio,
      );
      playbackSessionRef.current = activePlayback;
      latestSeekLayoutRef.current = null;
      setPlaybackPhase('ready');

      controller.applyPlaybackPlan(plan);

      const requestedStartOrdinal = selectedOrdinalRef.current ?? Math.max(0, Math.floor(Number(selectedOrdinal)));
      playbackCursorOrdinalRef.current = requestedStartOrdinal;
      if (retainedLayout) seedPlaybackTimeline(retainedLayout, session.sessionId);
      const activateStartedAt = performance.now();
      await setWorkerPlaybackActive(true, true);
      startupTiming.activateMs = performance.now() - activateStartedAt;
      if (runId !== playbackRunIdRef.current || !isPlayingRef.current) return;
      startPlaybackForegroundSync(runId);
      const readinessStartedAt = performance.now();

      let audio = ensureAudio();
      audio.volume = 1;
      let startOrdinal: number;
      let startOffsetSec: number;
      let initialStartSec: number;
      for (;;) {
        const layout = await waitForPlaybackStartBuffer({
          sessionId: session.sessionId,
          // SSE owns remote reads. Only the latest target can attach media.
          loadLayout: () => Promise.resolve(latestSeekLayoutRef.current),
          isCurrent: () => runId === playbackRunIdRef.current && isPlayingRef.current,
          playbackRate: audioSpeed,
          getStartOrdinal: () => getPendingSeekOrdinal() ?? selectedOrdinalRef.current ?? requestedStartOrdinal,
          getStartOffsetMs: () => startOffset() * 1000,
        });
        if (runId !== playbackRunIdRef.current || !isPlayingRef.current || !layout) return;
        startupTiming.readinessMs = performance.now() - readinessStartedAt;
        setActivePlaybackSeekLayout(layout);
        startOrdinal = getPendingSeekOrdinal() ?? selectedOrdinalRef.current ?? requestedStartOrdinal;
        startOffsetSec = startOffset();
        const slot = layout.segments.find((segment) => segment.ordinal === startOrdinal);
        if (!slot || !playbackSegmentsRef.current.some((segment) => segment.ordinal === startOrdinal)) {
          throw new Error('The playback target is not present in the canonical timeline');
        }
        initialStartSec = Math.max(0, slot.startMs / 1000);
        playbackCursorOrdinalRef.current = startOrdinal;
        const positioned = await setAudioDocumentTime(audio, initialStartSec + startOffsetSec, startOrdinal, initialStartSec, {
          reopenStream: true,
          tryEffects: playbackEqEnabled,
        });
        if (runId !== playbackRunIdRef.current || !isPlayingRef.current) return;
        audio = unlockedAudioRef.current ?? audio;
        if (positioned) break;
      }
      const recover = () => { setPlaybackPhase('buffering'); checkRecovery(); };
      const retiredGap = createRetiredGapStopper({
        getLayout: () => latestSeekLayoutRef.current,
        stop: () => {
          pauseActivePlayback(); resetPlaybackSession({ preservePosition: true }); clearAudioSource();
          setIsPlaying(false); setPlaybackPhase('failed');
          toast.error(OPENAI_SPEECH_RETIRED_MESSAGE, { id: 'tts-playback-error', duration: 7000 });
        },
      });
      const installEvents = (audio: HTMLAudioElement) => {
        const activeSession = playbackSessionRef.current;
        const isCurrent = () => runId === playbackRunIdRef.current && unlockedAudioRef.current === audio;
        installPlaybackMediaEvents({ audio,
          isCurrent,
          isPlaying: () => isPlayingRef.current,
          onIntermediateEnd: () => retiredGap.atOrdinal(nextNativeOrdinal()) || advanceNativeAtEnd(),
          shouldRecoverEnd: () => {
            if (hasPendingSeek()) return true;
            const last = latestSeekLayoutRef.current?.segments.at(-1)?.ordinal;
            return last !== undefined && (playbackCursorOrdinalRef.current ?? 0) < last;
          },
          reachedEnd: () => {
            if (!isPlayingRef.current || hasPendingSeek()) return false;
            const last = latestSeekLayoutRef.current?.segments.at(-1);
            if (!last || !isPlaybackSlotPlayable(last)) return false;
            return documentTimeForAudio(audio) * 1000 >= last.endMs;
          },
          onPause: () => {
            stopPlaybackProjectionLoop();
            playbackInFlightRef.current = isPlayingRef.current;
            setPlaybackPhase(isPlayingRef.current ? 'buffering' : 'ready');
          },
          onBuffering: recover, onRecover: recover,
          onEnded: () => {
            setWorkerPlaybackActive(false); stopPlaybackProjectionLoop();
            playbackInFlightRef.current = false; resetPlaybackSession();
            setPlaybackPhase('ended');
            if (isPlayingRef.current) void onAdvance();
          },
          onTime: () => {
            if (!isPlayingRef.current || hasPendingSeek()) return;
            const documentTimeSec = documentTimeForAudio(audio);
            if (retiredGap.atTime(documentTimeSec, getPlaybackStreamStartOrdinal())) return;
            publishPlaybackTimeSec(documentTimeSec, { force: true });
            projectPlaybackTime(documentTimeSec);
          },
          onPlaying: () => {
            if (hasPendingSeek()) return;
            pumpNative();
            if (!startupReported) {
              startupReported = true;
              const totalMs = performance.now() - startupStartedAt;
              console.info('tts.playback.startup', JSON.stringify({
                ...startupTiming, totalMs,
                mediaMs: Math.max(0, totalMs - startupTiming.prepareMs
                  - startupTiming.activateMs - startupTiming.readinessMs),
                fromOrdinal: startOrdinal,
              }));
            }
            refreshPlaybackOverview();
            setPlaybackPhase('playing'); startPlaybackProjectionLoop(audio, runId);
          },
        });

        playbackRecoveryRef.current?.stop();
        playbackRecoveryRef.current = createTtsMediaRecovery({
          audio,
          sessionUrl: session.audioUrl,
          readPlaybackStartIntent,
          isCurrent: () => isCurrent() && isPlayingRef.current
            && playbackActiveRef.current && playbackSessionRef.current === activeSession
            && !hasPendingSeek(),
          getDocumentTime: () => documentTimeForAudio(audio),
          getOrdinal: () => playbackCursorOrdinalRef.current,
          getLayout: () => latestSeekLayoutRef.current,
          setStreamBase: (seconds) => {
            const ordinal = playbackCursorOrdinalRef.current;
            if (ordinal !== null) setPlaybackStreamAnchor(ordinal, seconds);
          },
          ...(activePlayback.fragmentAudioFormat ? {
            reposition: (ordinal: number, documentTime: number, start: number) =>
              setAudioDocumentTime(audio, documentTime, ordinal, start, { reopenStream: true }),
          } : {}),
          onBuffering: () => {
            setPlaybackPhase('buffering');
          },
          onBlocked,
          onExhausted: () => {
            pauseActivePlayback(); resetPlaybackSession({ preservePosition: true }); clearAudioSource();
            setIsPlaying(false); setPlaybackPhase('failed');
            toast.error('Playback stopped making progress. Try Play again.', { id: 'tts-playback-error' });
          },
          onTerminalFailure: () => {
            const retired = latestSeekLayoutRef.current?.stopReason === 'provider_retired';
            pauseActivePlayback(); resetPlaybackSession({ preservePosition: retired }); clearAudioSource();
            setIsPlaying(false); setPlaybackPhase('failed');
            toast.error(retired ? OPENAI_SPEECH_RETIRED_MESSAGE : 'TTS generation stopped before more audio became available. Try Play again.', {
              id: 'tts-playback-error',
              duration: 7000,
            });
          },
        });
      };
      sessionEqEnabled.current = playbackEqEnabled;
      nativeMediaEvents.current = installEvents;
      nativeFailure.current = (error) => {
        if (runId !== playbackRunIdRef.current || !isPlayingRef.current) return;
        if ((error as { name?: unknown })?.name === 'NotAllowedError') onBlocked();
        else recover();
      };
      playbackActiveRef.current = true;
      cancelPendingSeek();
      installEvents(audio);
      publishPlaybackTimeSec(initialStartSec + startOffsetSec, { force: true });
      projectPlaybackTime(initialStartSec + startOffsetSec);
      const intent = playbackStartIntent.current;
      const isCurrent = () => runId === playbackRunIdRef.current
        && playbackStartIntent.current === intent && isPlayingRef.current;
      const started = await resumePlaybackMedia(() => playNarrationAudio(audio, isCurrent), isCurrent);
      if (started.status === 'stale') checkRecovery();
      else if (started.status === 'blocked') onBlocked();
      if (isCurrent() && !audio.paused && !audio.ended) {
        startPlaybackProjectionLoop(audio, runId);
      }
    } catch (error) {
      if (runId !== playbackRunIdRef.current || isPlaybackAbortError(error)) return;
      if (isPlanLayoutChangedError(error)) {
        playbackInFlightRef.current = false;
        cancelPendingSeek();
        resetPlaybackSession({ preservePosition: true });
        if (onPlanLayoutChanged()) return;
      }
      console.error('Error playing TTS playback:', error);
      setWorkerPlaybackActive(false); stopPlaybackProjectionLoop();
      playbackInFlightRef.current = false; cancelPendingSeek();
      resetPlaybackSession({ preservePosition: true });
      setIsPlaying(false); setPlaybackPhase('failed');
      toast.error(error instanceof Error && error.message === OPENAI_SPEECH_RETIRED_MESSAGE ? error.message : 'TTS playback failed. Paused playback.', {
        id: 'tts-playback-error',
        duration: 7000,
      });
    }
  }, [
    audioSpeed,
    advanceNativeAtEnd, nextNativeOrdinal, getPlaybackStreamStartOrdinal,
    clearAudioSource,
    controller,
    checkRecovery,
    cancelPendingSeek,
    documentTimeForAudio,
    ensureAudio,
    hasPendingSeek,
    getPendingSeekOrdinal,
    getPendingSeekOffsetSec,
    isPlayingRef,
    onAdvance,
    onBlocked,
    onPlanLayoutChanged,
    pauseActivePlayback,
    playbackEqEnabled,
    playbackCursorOrdinalRef,
    playbackRunIdRef,
    playbackSegmentsRef,
    playbackTimeSec,
    projectPlaybackTime,
    pumpNative,
    publishPlaybackTimeSec,
    renewPlaybackAudio,
    refreshPlaybackOverview, readPlaybackStartIntent,
    resetPlaybackSession,
    seedPlaybackTimeline,
    setIsPlaying,
    setPlaybackPhase,
    setActivePlaybackSeekLayout,
    setAudioDocumentTime,
    selectedOrdinalRef,
    setPlaybackStreamAnchor,
    setWorkerPlaybackActive,
    startPlaybackForegroundSync,
    startPlaybackProjectionLoop,
    stopPlaybackProjectionLoop,
    unlockedAudioRef,
  ]);

  useRetiredCacheSeekRestart({ ref: retiredCacheSeekRef, isPlayingRef, playbackInFlightRef, setWorkerPlaybackActive, invalidatePlaybackRun,
    resetPlaybackSession, clearAudioSource, playWorkerPlaybackStream });
  const activatePreparedSession = useCallback(() => {
    const runId = playbackRunIdRef.current;
    const session = playbackSessionRef.current;
    const activation = setWorkerPlaybackActive(true, true);
    activationRef.current = activation;
    const settled = () => {
      if (activationRef.current === activation) activationRef.current = null;
    };
    activation.then(settled, settled);
    void activation.catch((error) => {
      if (!(error instanceof PlaybackSessionGoneError)) return;
      if (runId !== playbackRunIdRef.current || playbackSessionRef.current !== session || !isPlayingRef.current) return;
      unlockedAudioRef.current?.pause();
      invalidatePlaybackRun();
      cancelPendingSeek();
      resetPlaybackSession({ preservePosition: true });
      clearAudioSource();
      playbackInFlightRef.current = true;
      void playWorkerPlaybackStream();
    });
  }, [
    cancelPendingSeek,
    clearAudioSource,
    invalidatePlaybackRun,
    isPlayingRef,
    playbackRunIdRef,
    playWorkerPlaybackStream,
    resetPlaybackSession,
    setWorkerPlaybackActive,
    unlockedAudioRef,
  ]);
  const onSessionGone = useCallback(() => { pauseActivePlayback(); setIsPlaying(false); }, [pauseActivePlayback, setIsPlaying]);
  usePlaybackForegroundLifecycle({ layout: playbackSeekLayout, playbackSessionRef, playbackRunIdRef,
    playbackActiveRef, isPlayingRef, unlockedAudioRef, setWorkerPlaybackActive, cancelPendingSeek, onSessionGone,
    refreshPlaybackTimeline, projectPlaybackTime, documentTimeForAudio });

  const resumeActivePlayback = usePlaybackMediaResume({
    isPlayingRef,
    playbackInFlightRef,
    playbackRunIdRef,
    readPlaybackStartIntent,
    checkRecovery,
    onBlocked,
    setIsPlaying,
    setPlaybackPhase,
    activatePreparedSession,
    startPlaybackForegroundSync,
  });

  const togglePlay = useCallback(() => {
    playbackStartIntent.current += 1;
    if (isPlayingRef.current) {
      cancelPendingSeek();
      pauseActivePlayback();
      setIsPlaying(false);
      return;
    }

    const pendingSeekOrdinal = getPendingSeekOrdinal();
    const format = controller.buildPlaybackSessionRequest()?.payload.settings.audioStorageFormat;
    const needsReserve = format === 'wav' || format === 'opus';
    if (playbackActiveRef.current && sessionEqEnabled.current !== playbackEqEnabled) {
      // The opt-in changes which media element owns audio. Restart the existing
      // canonical session at the retained playhead, not a parallel stream.
      unlockAudioOnUserGesture(true, needsReserve);
      invalidatePlaybackRun();
      resetPlaybackSession({ preservePosition: true });
      isPlayingRef.current = true;
      setIsPlaying(true);
      return;
    }
    const audio = unlockedAudioRef.current;
    const ordinal = pendingSeekOrdinal ?? selectedOrdinalRef.current;
    const needsPosition = audio && (playbackPhase === 'failed'
      || Math.abs(documentTimeForAudio(audio) - playbackTimeSec) > 0.5);
    if (ordinal !== null && playbackActiveRef.current && playbackSessionRef.current
      && (pendingSeekOrdinal !== null || needsPosition)) {
      unlockAudioOnUserGesture(playbackActiveRef.current, needsReserve);
      setPlaybackPhase('buffering');
      isPlayingRef.current = true;
      setIsPlaying(true);
      const slot = latestSeekLayoutRef.current?.segments.find((segment) => segment.ordinal === ordinal);
      const offsetSec = pendingSeekOrdinal !== null
        ? getPendingSeekOffsetSec() : Math.max(0, playbackTimeSec - (slot?.startMs ?? playbackTimeSec * 1000) / 1000);
      if (!startPendingSeek(ordinal, offsetSec)) return;
      activatePreparedSession();
      startPlaybackForegroundSync(playbackRunIdRef.current);
      return;
    }

    if (pendingSeekOrdinal !== null) cancelPendingSeek();
    unlockAudioOnUserGesture(playbackActiveRef.current, needsReserve);

    if (playbackActiveRef.current && isWaitingForNativeNext()) {
      isPlayingRef.current = true;
      setIsPlaying(true);
      setPlaybackPhase('buffering');
      activatePreparedSession();
      startPlaybackForegroundSync(playbackRunIdRef.current);
      pumpNative();
      return;
    }

    if (audio && playbackActiveRef.current && audio.src) {
      resumeActivePlayback(audio);
      return;
    }

    isPlayingRef.current = true;
    setIsPlaying(true);
  }, [activatePreparedSession, controller, cancelPendingSeek, getPendingSeekOrdinal, getPendingSeekOffsetSec,
    documentTimeForAudio, invalidatePlaybackRun, isPlayingRef, isWaitingForNativeNext, pauseActivePlayback,
    playbackEqEnabled, playbackRunIdRef, playbackPhase, playbackTimeSec, pumpNative, selectedOrdinalRef,
    resumeActivePlayback, resetPlaybackSession, setIsPlaying, setPlaybackPhase, startPendingSeek,
    startPlaybackForegroundSync, unlockAudioOnUserGesture, unlockedAudioRef]);

  const onEqInterrupted = useCallback(() => {
    if (!isPlayingRef.current) return;
    cancelPendingSeek();
    pauseActivePlayback();
    setIsPlaying(false);
  }, [cancelPendingSeek, isPlayingRef, pauseActivePlayback, setIsPlaying]);

  usePlaybackRunLifecycle({ eqContext: audioContext, hasRoutedEffects, onEqInterrupted, isPlaying, canStartPlayback, playbackActiveRef, playbackInFlightRef,
    playWorkerPlaybackStream, invalidatePlaybackRun, stopPlaybackForegroundSync });
  return {
    playbackActiveRef,
    playbackPhase,
    playbackTimeSec,
    modelDownload,
    abortAudio,
    cancelPendingSeek,
    invalidatePlaybackRun,
    pauseActivePlayback,
    seekPlaybackTo,
    seekPlaybackToOrdinal,
    syncActivePlaybackToOrdinal,
    togglePlay,
  };
}
