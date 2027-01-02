import type { TtsPlaybackSeekLayout } from '@/lib/client/api/tts';
import { playNarrationAudio } from './playback-audio-sink';
import { isPlaybackStartBufferReady, resumePlaybackMedia } from '@/lib/client/tts/playback-control';
import { isPlaybackSlotPlayable, PLAYBACK_RECOVERY_BUFFER_WALL_MS } from '@openreader/tts/playback-buffer';

/** Watch the local media clock; readiness comes from the existing SSE read model. */
export function createPlaybackRecovery<T>(input: {
  isCurrent: () => boolean;
  currentTime: () => number;
  readyTarget: () => T | null;
  hasTerminalFailure?: () => boolean;
  reconnect: (target: T) => void;
  onExhausted: () => void;
  onTerminalFailure?: () => void;
  now?: () => number;
  noProgressTimeoutMs?: number;
}) {
  const now = input.now ?? Date.now;
  let lastTime = input.currentTime();
  let lastAdvance = now();
  let attempts = 0;
  let stopped = false;
  const check = () => {
    if (stopped) return;
    const time = input.currentTime();
    if (!input.isCurrent() || Math.abs(time - lastTime) > 0.05) {
      lastTime = time;
      lastAdvance = now();
      attempts = 0;
      return;
    }
    if (input.hasTerminalFailure?.()) {
      stopped = true;
      clearInterval(timer);
      (input.onTerminalFailure ?? input.onExhausted)();
      return;
    }
    if (now() - lastAdvance < 5_000) return;
    const target = input.readyTarget();
    if (target === null) {
      // Missing/stale readiness cannot leave the player waiting forever. A
      // reconnect still requires proven cached audio; exhaustion exposes Retry.
      if (now() - lastAdvance >= (input.noProgressTimeoutMs ?? 60_000)) {
        lastAdvance = now();
        attempts = 0;
        input.onExhausted();
      }
      return;
    }
    lastAdvance = now();
    if (attempts >= 2) {
      attempts = 0;
      input.onExhausted();
      return;
    }
    attempts++;
    input.reconnect(target);
    lastTime = input.currentTime(); // A media reload is not audible progress.
  };
  const timer = setInterval(check, 1_000);
  return { check, stop: () => { stopped = true; clearInterval(timer); } };
}

/** Reopen a dead media connection without replacing its canonical session. */
export function createTtsMediaRecovery(input: {
  audio: HTMLAudioElement;
  sessionUrl: string;
  readPlaybackStartIntent?: () => number;
  isCurrent: () => boolean;
  getDocumentTime: () => number;
  getOrdinal: () => number | null;
  getLayout: () => TtsPlaybackSeekLayout | null;
  setStreamBase: (seconds: number) => void;
  reposition?: (ordinal: number, documentTime: number, startSeconds: number) => Promise<boolean>;
  onBuffering: () => void;
  onBlocked: () => void;
  onExhausted: () => void;
  onTerminalFailure: () => void;
}) {
  return createPlaybackRecovery({
    isCurrent: input.isCurrent,
    currentTime: () => input.audio.currentTime,
    hasTerminalFailure: () => {
      const layout = input.getLayout();
      if (layout?.status === 'failed') return true;
      if (layout?.stopReason !== 'provider_retired') return false;
      const ordinal = input.getOrdinal();
      const slot = layout.segments.find(segment => segment.ordinal === ordinal);
      if (!slot || !isPlaybackSlotPlayable(slot)) return true;
      // Encoded sample counts can end just before a rounded millisecond
      // boundary. Don't reconnect a stalled retired stream to the same island.
      const next = layout.segments.find(segment => segment.ordinal === slot.ordinal + 1);
      return Boolean(next && !isPlaybackSlotPlayable(next)
        && input.getDocumentTime() * 1000 >= next.startMs - 1);
    },
    readyTarget: () => {
      const layout = input.getLayout();
      const ordinal = input.getOrdinal();
      const slot = layout?.segments.find((segment) => segment.ordinal === ordinal);
      if (!layout || !slot || !isPlaybackSlotPlayable(slot)) return null;
      const documentTime = input.getDocumentTime();
      return isPlaybackStartBufferReady({
        segments: layout.segments, startOrdinal: slot.ordinal, playbackRate: input.audio.playbackRate,
        minimumWallMs: PLAYBACK_RECOVERY_BUFFER_WALL_MS, stopReason: layout.stopReason,
        offsetWithinStartSegmentMs: Math.max(0, documentTime * 1000 - slot.startMs),
      }) ? { slot, documentTime } : null;
    },
    reconnect: ({ slot, documentTime }) => {
      const intent = input.readPlaybackStartIntent?.();
      const isCurrent = () => input.isCurrent() && input.readPlaybackStartIntent?.() === intent;
      if (input.reposition) {
        input.onBuffering();
        void input.reposition(slot.ordinal, documentTime, slot.startMs / 1000)
          .then(ok => ok && isCurrent() ? resumePlaybackMedia(() => playNarrationAudio(input.audio, isCurrent), isCurrent) : undefined)
          .then(result => { if (result?.status === 'blocked') input.onBlocked(); }).catch(() => undefined);
        return;
      }
      const url = new URL(input.sessionUrl, window.location.href);
      url.searchParams.set('fromOrdinal', String(slot.ordinal));
      input.setStreamBase(slot.startMs / 1000);
      input.audio.src = url.toString();
      input.audio.load();
      input.audio.currentTime = Math.max(0, documentTime - slot.startMs / 1000);
      input.onBuffering();
      void resumePlaybackMedia(() => playNarrationAudio(input.audio, isCurrent), isCurrent)
        .then((result) => { if (result.status === 'blocked') input.onBlocked(); });
    },
    onExhausted: input.onExhausted,
    onTerminalFailure: input.onTerminalFailure,
  });
}
