'use client';

import { useCallback, useEffect, useRef } from 'react';
import { pageAudio } from '@/lib/client/tts/page-audio';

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
};

export function usePlaybackAudioElement(input: UsePlaybackAudioElementInput) {
  const { audioContext, audioSpeed } = input;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const reserveRef = useRef<HTMLAudioElement | null>(null);
  const audioSpeedRef = useRef(audioSpeed);
  const unlockAttemptRef = useRef(0);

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
    for (const audio of new Set([audioRef.current, reserveRef.current])) {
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
  }, []);

  const ensureReserve = useCallback(() => {
    const primary = pageAudio();
    const other = audioRef.current === primary ? pageAudio('reserve') : primary;
    reserveRef.current = other;
    applyPlaybackRate(other, audioSpeedRef.current);
    return other;
  }, []);

  const activateAudio = useCallback((audio: HTMLAudioElement) => {
    if (audioRef.current !== audio) reserveRef.current = audioRef.current;
    audioRef.current = audio;
  }, []);

  const unlockAudioOnUserGesture = useCallback((preserveCurrentSource: boolean, needsReserve = false) => {
    unlockAttemptRef.current += 1;
    const attempt = unlockAttemptRef.current;

    try {
      void audioContext?.resume();
    } catch {
      // AudioContext unlocking is best-effort.
    }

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
    unlockAudioOnUserGesture,
  };
}
