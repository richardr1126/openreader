'use client';

import { useCallback, useEffect, useRef } from 'react';
import { unlockNarrationAudioContext } from '@/lib/client/tts/playback-audio-sink';
import { pageAudio } from '@/lib/client/tts/page-audio';
import { DEFAULT_PLAYBACK_EQ, tryPrepareFragmentEq, tryPrepareProgressiveEq, type PlaybackEqSettings, type RoutedPlaybackAudio } from '@/lib/client/tts/playback-eq';

// Tiny silent WAV used to unlock HTML5 audio on iOS/Safari.
const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YSADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';

function applyPlaybackRate(audio: HTMLAudioElement, speed: number) {
  audio.defaultPlaybackRate = speed;
  audio.playbackRate = speed;
}

type UsePlaybackAudioElementInput = {
  audioContext: AudioContext | null;
  audioSpeed: number;
  playbackEq?: PlaybackEqSettings;
};

export function usePlaybackAudioElement(input: UsePlaybackAudioElementInput) {
  const { audioContext, audioSpeed, playbackEq = DEFAULT_PLAYBACK_EQ } = input;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const reserveRef = useRef<HTMLAudioElement | null>(null);
  const audioSpeedRef = useRef(audioSpeed);
  const unlockAttemptRef = useRef(0);
  const effectsRef = useRef<RoutedPlaybackAudio[]>([]);
  const committedEq = useRef(playbackEq);
  const hasRoutedEffects = useCallback(() => effectsRef.current.some(item => item.audio === audioRef.current), []);

  const ensureAudio = useCallback(() => {
    let audio = audioRef.current;
    if (audio) return audio;

    audio = pageAudio();
    applyPlaybackRate(audio, audioSpeedRef.current);
    audioRef.current = audio;
    return audio;
  }, []);

  const clearAudioSource = useCallback(() => {
    unlockAttemptRef.current += 1;
    const routed = effectsRef.current;
    effectsRef.current = [];
    for (const audio of new Set([audioRef.current, reserveRef.current])) {
      if (routed.some(item => item.audio === audio)) continue;
      if (!audio) continue;
      try {
        audio.onplay = audio.onpause = audio.onended = audio.onerror = null;
        audio.ontimeupdate = audio.onwaiting = audio.onstalled = audio.onplaying = null;
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {
        // Ignore teardown errors from partially initialized browser media.
      }
    }
    if (routed.length > 0) {
      if (routed.some(item => item.audio === audioRef.current)) {
        const primary = pageAudio();
        applyPlaybackRate(primary, audioSpeedRef.current);
        audioRef.current = primary;
      }
      routed.forEach(item => item.dispose());
      reserveRef.current = null;
    }
  }, []);

  const ensureReserve = useCallback(() => {
    const primary = pageAudio();
    const other = effectsRef.current.length > 1
      ? effectsRef.current.find(item => item.audio !== audioRef.current)!.audio
      : audioRef.current === primary ? pageAudio('reserve') : primary;
    reserveRef.current = other;
    applyPlaybackRate(other, audioSpeedRef.current);
    return other;
  }, []);

  const activateAudio = useCallback((audio: HTMLAudioElement) => {
    if (audioRef.current !== audio) reserveRef.current = audioRef.current;
    audioRef.current = audio;
  }, []);

  const prepareProgressiveEffects = useCallback(async (
    native: HTMLAudioElement,
    url: string,
    seconds: number,
    signal: AbortSignal,
  ) => {
    const routed = await tryPrepareProgressiveEq({ context: audioContext, native, settings: committedEq.current, url, seconds, signal });
    if (!routed) return false;
    if (signal.aborted || !committedEq.current.enabled || audioRef.current !== native || effectsRef.current.length > 0) {
      routed.dispose();
      return false;
    }
    // A control may have changed while CORS/positioning was pending.
    routed.setEq(committedEq.current);
    effectsRef.current = [routed];
    applyPlaybackRate(routed.audio, audioSpeedRef.current);
    activateAudio(routed.audio);
    return true;
  }, [activateAudio, audioContext]);

  const prepareFragmentEffects = useCallback((native: HTMLAudioElement, needsReserve: boolean) => {
    if (audioRef.current !== native || effectsRef.current.length > 0) return native;
    const routed = tryPrepareFragmentEq({ context: audioContext, settings: committedEq.current, native, needsReserve });
    if (!routed.length) return native;
    effectsRef.current = routed;
    const selected = routed[0]!.audio;
    activateAudio(selected);
    return selected;
  }, [activateAudio, audioContext]);

  const discardFragmentEffects = useCallback(() => {
    clearAudioSource();
    return ensureAudio();
  }, [clearAudioSource, ensureAudio]);

  useEffect(() => {
    committedEq.current = playbackEq;
    effectsRef.current.forEach(item => item.setEq(playbackEq));
  }, [playbackEq]);

  const unlockAudioOnUserGesture = useCallback((preserveCurrentSource: boolean, needsReserve = false) => {
    unlockAttemptRef.current += 1;
    const attempt = unlockAttemptRef.current;

    if (audioContext) void unlockNarrationAudioContext(audioContext);

    const primary = ensureAudio();
    for (const audio of needsReserve ? [primary, ensureReserve()] : [primary]) try {
      if (preserveCurrentSource && audio.src && audio.src !== SILENT_WAV_DATA_URI) continue;
      audio.src = SILENT_WAV_DATA_URI;
      audio.volume = 0;

      const playResult = audio.play();
      if (playResult && typeof playResult.then === 'function') {
        void playResult
          .then(() => {
            if (unlockAttemptRef.current !== attempt) return;
            try {
              audio.pause();
              audio.currentTime = 0;
              audio.volume = 1;
            } catch {
              // The gesture already unlocked playback; resetting is best-effort.
            }
          })
          .catch(() => undefined);
      }
    } catch {
      // Browsers that reject the silent playback attempt can retry on Play.
    }
  }, [audioContext, ensureAudio, ensureReserve]);

  // The single owner of the element's rate. Every src change or load() resets
  // playbackRate to defaultPlaybackRate, so both are kept in sync; seeks and
  // stream reopens then preserve the chosen speed without reapplying it.
  useEffect(() => {
    audioSpeedRef.current = audioSpeed;
    if (audioRef.current) applyPlaybackRate(audioRef.current, audioSpeed);
    if (reserveRef.current && reserveRef.current !== audioRef.current) applyPlaybackRate(reserveRef.current, audioSpeed);
  }, [audioSpeed]);

  useEffect(() => clearAudioSource, [clearAudioSource]);

  return {
    audioRef,
    clearAudioSource,
    ensureAudio,
    ensureReserve,
    activateAudio,
    prepareProgressiveEffects,
    prepareFragmentEffects,
    discardFragmentEffects,
    hasRoutedEffects,
    unlockAudioOnUserGesture,
  };
}
