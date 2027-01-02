'use client';

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';

import {
  documentTimeToMediaTime,
  mediaTimeToDocumentTime,
  mergePlaybackGrid,
  normalizePlaybackGrid,
  projectPlaybackGridAtTime,
  type TtsPlaybackGrid,
  WORD_HIGHLIGHT_LEAD_SEC,
} from '@/lib/client/tts/playback-grid';
import { type TTSSegmentLocator } from '@/types/client';
import type { TTSSentenceAlignment } from '@/types/tts';
import { createPlaybackTimelineLoader } from '@/lib/client/tts/playback-refresh';
import type { TtsPlaybackSeekLayout } from '@/lib/client/api/tts';
import { positionPlaybackMedia } from '@/lib/client/tts/playback-control';
import { openFlacPlayback } from '@/lib/client/tts/flac-playback';
import { createNativeNarrationQueue, supportsStandaloneFlac, type NativeNarrationFormat } from '@/lib/client/tts/standalone-playback';
import { createPlaybackAudioUrl } from '@/lib/client/tts/playback-audio-url';
import { measurePlaybackBuffer } from '@openreader/tts/playback-buffer';

export type PlaybackSessionState = {
  sessionId: string;
  sessionInstanceId: string;
  planId: string;
  audioUrl: string;
  timelineUrl: string;
  eventTicketUrl: string;
  cursorUrl: string;
  fragmentAudioFormat?: NativeNarrationFormat | 'flac';
  getAudioUrl?: () => Promise<string>;
};

export function createPlaybackProjectionSession(
  session: Omit<PlaybackSessionState, 'planId'> & { nativeAudioFormat?: NativeNarrationFormat; expiresAt: number },
  planId: string,
  requestedFormat: string | undefined,
  renew: (session: PlaybackSessionState) => Promise<{ audioUrl?: string; expiresAt?: number } | null>,
): PlaybackSessionState {
  const active: PlaybackSessionState = {
    ...session, planId,
    fragmentAudioFormat: session.nativeAudioFormat ?? (requestedFormat === 'flac' ? 'flac' : undefined),
  };
  if (active.fragmentAudioFormat) active.getAudioUrl = createPlaybackAudioUrl(session, () => renew(active));
  return active;
}

function locatorProjectionKey(locator: TTSSegmentLocator | null): string {
  if (!locator) return '';
  return [
    locator.readerType,
    locator.page ?? '',
    locator.spineIndex ?? '',
    locator.spineHref ?? '',
    locator.charOffset ?? '',
    locator.location ?? '',
  ].join('|');
}

export function shouldSyncPlaybackLocator(
  previousLocatorKey: string | null | undefined,
  nextLocatorKey: string,
): boolean {
  return nextLocatorKey.length > 0 && previousLocatorKey !== nextLocatorKey;
}

type UsePlaybackProjectionInput = {
  playbackRunIdRef: MutableRefObject<number>;
  playbackSessionRef: MutableRefObject<PlaybackSessionState | null>;
  selectedOrdinalRef: MutableRefObject<number | null>;
  setCurrentSentenceAlignment: (alignment: TTSSentenceAlignment | undefined) => void;
  setCurrentWordIndex: (wordIndex: number | null) => void;
  setSelectedOrdinal: (ordinal: number | null) => void;
  syncPlaybackLocator?: (locator: TTSSegmentLocator | null) => void;
  shouldProject?: () => boolean;
  ensureReserve: () => HTMLAudioElement;
  onNativeSwap: (audio: HTMLAudioElement) => void;
  onNativeFailure: (error: unknown) => void;
  prepareFragmentEffects?: (native: HTMLAudioElement, needsReserve: boolean) => HTMLAudioElement;
  discardFragmentEffects: () => HTMLAudioElement;
  hasRoutedEffects: () => boolean;
  readPlaybackStartIntent: () => number;
  prepareProgressiveEffects?: (native: HTMLAudioElement, url: string, seconds: number, signal: AbortSignal) => Promise<boolean>;
};

export function usePlaybackProjection(input: UsePlaybackProjectionInput) {
  const {
    playbackRunIdRef,
    playbackSessionRef,
    selectedOrdinalRef,
    setCurrentSentenceAlignment,
    setCurrentWordIndex,
    setSelectedOrdinal,
    syncPlaybackLocator,
    shouldProject,
    ensureReserve,
    onNativeSwap,
    onNativeFailure,
    prepareProgressiveEffects,
    prepareFragmentEffects, discardFragmentEffects, hasRoutedEffects, readPlaybackStartIntent,
  } = input;
  const playbackProjectionRafRef = useRef<number | null>(null);
  const mediaPositionAbortRef = useRef<AbortController | null>(null);
  const flacTransportRef = useRef<Awaited<ReturnType<typeof openFlacPlayback>> | null>(null);
  const nativeQueue = useRef<ReturnType<typeof createNativeNarrationQueue> | null>(null);
  const nativeEnded = useRef(false);
  const nativePending = useRef<Promise<boolean> | null>(null);
  const disposeFlacTransport = useCallback(() => {
    flacTransportRef.current?.dispose();
    flacTransportRef.current = null;
  }, []);
  const cancelMediaPosition = useCallback(() => {
    mediaPositionAbortRef.current?.abort();
    mediaPositionAbortRef.current = null;
  }, []);
  const playbackStreamBaseSecRef = useRef(0);
  const playbackStreamStartOrdinalRef = useRef<number | null>(null);
  // Only reuse bytes known to be real audio when this source was opened.
  // A later snapshot can mark audio ready after an old response padded a gap.
  const playbackStreamReadyDurationSecRef = useRef(0);
  const playbackTimelineRef = useRef<TtsPlaybackGrid | null>(null);
  const nextNative = useCallback(() => {
    const rows = playbackTimelineRef.current?.segments;
    const index = rows?.findIndex(row => row.ordinal === playbackStreamStartOrdinalRef.current) ?? -1;
    return index >= 0 ? rows?.[index + 1] : undefined;
  }, []);
  const pumpNative = useCallback(function pumpNativeWhenReady() {
    const queue = nativeQueue.current;
    const next = nextNative();
    if (!queue || !next || (next.audioState !== 'ready' && next.audioState !== 'error')) return;
    queue.preload(next);
    if (!nativeEnded.current || nativePending.current || shouldProject?.() === false) return;
    const intent = readPlaybackStartIntent();
    const move = queue.advance(next);
    nativePending.current = move;
    void move.catch(error => { if (nativePending.current === move) onNativeFailure(error); }).finally(() => {
      if (nativePending.current !== move) return;
      nativePending.current = null;
      if (nativeEnded.current && readPlaybackStartIntent() !== intent) {
        pumpNativeWhenReady();
      } else if (!nativeEnded.current) {
        const following = nextNative();
        if (following?.audioState === 'ready' || following?.audioState === 'error') queue.preload(following);
      }
    });
  }, [nextNative, onNativeFailure, readPlaybackStartIntent, shouldProject]);
  const advanceNativeAtEnd = useCallback(() => {
    if (!nativeQueue.current || !nextNative()) return false;
    nativeEnded.current = true;
    pumpNative();
    return true;
  }, [nextNative, pumpNative]);
  const nextNativeOrdinal = useCallback(() => nativeQueue.current ? nextNative()?.ordinal : undefined, [nextNative]);
  const getPlaybackStreamStartOrdinal = useCallback(() => playbackStreamStartOrdinalRef.current ?? undefined, []);
  const isWaitingForNativeNext = useCallback(() => nativeEnded.current, []);
  const playbackCursorOrdinalRef = useRef<number | null>(null);
  const [playbackTimeSec, setPlaybackTimeSec] = useState(0);
  const playbackTimeSecRef = useRef(0);
  const lastPlaybackTimePublishedAtRef = useRef(0);
  const lastProjectionRef = useRef<{
    ordinal: number;
    wordIndex: number | null;
    alignment: TTSSentenceAlignment | null | undefined;
    locatorKey: string;
  } | null>(null);
  const timelineLoaderRef = useRef<ReturnType<typeof createPlaybackTimelineLoader<TtsPlaybackGrid>> | null>(null);
  const timelineLoader = useCallback(() => {
    timelineLoaderRef.current ??= createPlaybackTimelineLoader({
      getRunId: () => playbackRunIdRef.current,
      getSession: () => playbackSessionRef.current,
      apply: (timeline) => {
        // Window rows alone cannot stand in for a grid this tab no longer holds.
        if (timeline.readWindow?.rowsOnly && playbackTimelineRef.current?.sessionId !== timeline.sessionId) return;
        playbackTimelineRef.current = mergePlaybackGrid(playbackTimelineRef.current, timeline);
        const anchor = playbackTimelineRef.current.segments.find((segment) => (
          segment.ordinal === playbackStreamStartOrdinalRef.current
        ));
        // Loading earlier cached chapters changes document coordinates, never
        // the media clock or its source ordinal. Rebase to keep highlighting
        // attached to the same audible segment as the overview arrives.
        if (anchor) playbackStreamBaseSecRef.current = anchor.startMs / 1000;
        flacTransportRef.current?.pump();
        pumpNative();
      },
      load: async (url, signal) => {
        const response = await fetch(url, { cache: 'no-store', signal });
        if (!response.ok) throw new Error(`Failed to load TTS playback timeline: ${response.status}`);
        return normalizePlaybackGrid(await response.json());
      },
    });
    return timelineLoaderRef.current;
  }, [playbackRunIdRef, playbackSessionRef, pumpNative]);

  const publishPlaybackTimeSec = useCallback((value: number, options?: { force?: boolean }) => {
    const next = Math.max(0, Number.isFinite(value) ? value : 0);
    playbackTimeSecRef.current = next;
    const now = Date.now();
    if (!options?.force && now - lastPlaybackTimePublishedAtRef.current < 250) return;
    lastPlaybackTimePublishedAtRef.current = now;
    setPlaybackTimeSec(next);
  }, []);

  const documentTimeForAudio = useCallback((audio: HTMLAudioElement): number => {
    const seconds = mediaTimeToDocumentTime(audio.currentTime, playbackStreamBaseSecRef.current);
    if (!nativeQueue.current) return seconds;
    const slot = playbackTimelineRef.current?.segments.find(row => row.ordinal === playbackStreamStartOrdinalRef.current);
    return slot ? Math.min(seconds, slot.endMs / 1000) : seconds;
  }, []);

  const setAudioDocumentTime = useCallback(async (
    audio: HTMLAudioElement,
    documentTimeSec: number,
    targetOrdinal: number,
    targetStartSec: number,
    options?: { reopenStream?: boolean; tryEffects?: boolean },
  ) => {
    const startedAt = performance.now();
    cancelMediaPosition();
    const controller = new AbortController();
    mediaPositionAbortRef.current = controller;
    const target = Math.max(0, documentTimeSec);
    let base = playbackStreamBaseSecRef.current;
    const mediaTarget = target - base;
    const canReuseBuffer = !audio.error && Boolean(audio.src)
      && mediaTarget >= 0 && mediaTarget < playbackStreamReadyDurationSecRef.current
      && Array.from({ length: audio.buffered?.length ?? 0 }, (_, index) => index)
        .some((index) => mediaTarget >= audio.buffered.start(index) && mediaTarget < audio.buffered.end(index));
    // A nonempty later range proves the earlier bytes are no longer resident.
    // An empty range can simply mean this source is still loading metadata.
    const targetBeforeBuffer = (audio.buffered?.length ?? 0) > 0
      && mediaTarget >= 0 && mediaTarget + 0.25 < audio.buffered.start(0);
    const reopen = Boolean(options?.reopenStream || target + 0.001 < base
      || targetBeforeBuffer
      || (targetOrdinal !== playbackStreamStartOrdinalRef.current && !canReuseBuffer));
    try {
      const session = playbackSessionRef.current;
      const format = session?.fragmentAudioFormat;
      // WebKit advances the MSE FLAC playhead but provides silence to Web Audio.
      // Use the same signed fragments as standalone blobs only for the EQ path.
      let media = options?.tryEffects && format && (format !== 'flac' || supportsStandaloneFlac(audio))
        ? prepareFragmentEffects?.(audio, true) ?? audio
        : audio;
      let deadline = format ? AbortSignal.timeout(30_000) : undefined;
      let signal = deadline ? AbortSignal.any([controller.signal, deadline]) : controller.signal;
      if (session && format && (format !== 'flac' || nativeQueue.current || hasRoutedEffects())) {
        if (!nativeQueue.current) nativeQueue.current = createNativeNarrationQueue({
          ...(format === 'flac' ? { format, readGrid: () => playbackTimelineRef.current } : { format }),
          audioUrl: session.audioUrl,
          getAudioUrl: session.getAudioUrl,
          elements: [media, ensureReserve()],
          isPlaying: () => shouldProject?.() !== false,
          readPlaybackStartIntent,
          onActive: (activeAudio, clip) => {
            nativeEnded.current = false;
            playbackStreamBaseSecRef.current = clip.startMs / 1000;
            playbackStreamStartOrdinalRef.current = clip.ordinal;
            playbackCursorOrdinalRef.current = clip.ordinal;
            onNativeSwap(activeAudio);
          },
        });
        const slot = playbackTimelineRef.current?.segments.find(row => row.ordinal === targetOrdinal);
        if (!slot) return false;
        nativeEnded.current = false;
        playbackStreamBaseSecRef.current = slot.startMs / 1000;
        playbackStreamStartOrdinalRef.current = slot.ordinal;
        try {
          const positioned = await nativeQueue.current.position(media, slot, target - slot.startMs / 1000, signal);
          if (!controller.signal.aborted) deadline?.throwIfAborted();
          if (positioned) pumpNative();
          return positioned;
        } catch (error) {
          // A browser may advertise the codec but reject the fragment during
          // startup. Recover on the untouched native element before it plays.
          if (format !== 'flac' || !options?.tryEffects || controller.signal.aborted) throw error;
          nativeQueue.current.dispose();
          nativeQueue.current = null;
          media = discardFragmentEffects();
          deadline = AbortSignal.timeout(30_000);
          signal = AbortSignal.any([controller.signal, deadline]);
        }
      }
      if (reopen || media !== audio) {
        if (session) {
          disposeFlacTransport();
          base = Math.max(0, targetStartSec);
          playbackStreamBaseSecRef.current = base;
          playbackStreamStartOrdinalRef.current = targetOrdinal;
          playbackStreamReadyDurationSecRef.current = measurePlaybackBuffer({
            segments: playbackTimelineRef.current?.segments ?? [], startOrdinal: targetOrdinal,
          }).durationMs / 1000;
          if (format === 'flac') {
            const transport = await openFlacPlayback({
              audio: media, audioUrl: session.audioUrl, getAudioUrl: session.getAudioUrl, ordinal: targetOrdinal, signal,
              readGrid: () => playbackTimelineRef.current,
            });
            if (controller.signal.aborted) {
              transport.dispose();
              return false;
            }
            flacTransportRef.current = transport;
          } else {
            const url = new URL(session.audioUrl, window.location.href);
            url.searchParams.set('fromOrdinal', String(Math.max(0, Math.floor(targetOrdinal))));
            if (options?.tryEffects && prepareProgressiveEffects && await prepareProgressiveEffects(
              audio, url.toString(), documentTimeToMediaTime(target, base), signal,
            )) return true;
            if (signal.aborted) return false;
            audio.src = url.toString();
            audio.load();
          }
        }
      }
      const positioned = await positionPlaybackMedia(media, documentTimeToMediaTime(target, base), signal);
      if (!controller.signal.aborted) deadline?.throwIfAborted();
      if (positioned) console.info('tts.playback.position', JSON.stringify({
        fromOrdinal: targetOrdinal, transport: reopen ? 'reopened' : 'reused',
        durationMs: performance.now() - startedAt,
      }));
      return positioned;
    } finally {
      if (mediaPositionAbortRef.current === controller) mediaPositionAbortRef.current = null;
    }
  }, [cancelMediaPosition, discardFragmentEffects, disposeFlacTransport, ensureReserve, hasRoutedEffects, onNativeSwap, playbackSessionRef, readPlaybackStartIntent, prepareFragmentEffects, prepareProgressiveEffects, pumpNative, shouldProject]);

  const refreshPlaybackTimeline = useCallback(async (
    timelineUrl: string, signal?: AbortSignal,
    readWindow?: { minOrdinal: number; limit: number },
  ): Promise<TtsPlaybackGrid> => {
    // Holding this session's grid, only the window rows are needed; the merge
    // keeps every other row as it is.
    const rowsOnly = Boolean(playbackTimelineRef.current?.sessionId)
      && playbackTimelineRef.current?.sessionId === playbackSessionRef.current?.sessionId;
    const query = readWindow
      ? `?minOrdinal=${readWindow.minOrdinal}&limit=${readWindow.limit}${rowsOnly ? '&rows=window' : ''}`
      : '';
    await timelineLoader().refresh(timelineUrl + query, signal);
    if (signal?.aborted || !playbackTimelineRef.current) throw new DOMException('Playback timeline replaced', 'AbortError');
    return playbackTimelineRef.current;
  }, [playbackSessionRef, timelineLoader]);

  const setPlaybackStreamAnchor = useCallback((ordinal: number, seconds: number) => {
    playbackStreamStartOrdinalRef.current = ordinal;
    playbackStreamBaseSecRef.current = Math.max(0, seconds);
    playbackStreamReadyDurationSecRef.current = measurePlaybackBuffer({
      segments: playbackTimelineRef.current?.segments ?? [], startOrdinal: ordinal,
    }).durationMs / 1000;
  }, []);

  const projectPlaybackTime = useCallback((currentTimeSec: number) => {
    const timeline = playbackTimelineRef.current;
    if (!timeline) return;
    const projection = projectPlaybackGridAtTime(timeline, currentTimeSec, {
      wordLeadSec: WORD_HIGHLIGHT_LEAD_SEC,
    });
    if (!projection.segment) return;

    const targetOrdinal = projection.segment.ordinal;
    playbackCursorOrdinalRef.current = targetOrdinal;
    if (selectedOrdinalRef.current !== targetOrdinal) {
      setSelectedOrdinal(targetOrdinal);
    }
    const locator = projection.segment.locator;
    const locatorKey = locatorProjectionKey(locator);
    const previous = lastProjectionRef.current;
    const shouldSyncLocator = shouldSyncPlaybackLocator(previous?.locatorKey, locatorKey);
    const alignment = projection.segment.alignment ?? undefined;
    if (
      previous
      && previous.ordinal === targetOrdinal
      && previous.wordIndex === projection.wordIndex
      && previous.alignment === alignment
      && previous.locatorKey === locatorKey
    ) {
      return;
    }
    lastProjectionRef.current = {
      ordinal: targetOrdinal,
      wordIndex: projection.wordIndex,
      alignment,
      locatorKey,
    };
    setCurrentSentenceAlignment(alignment);
    setCurrentWordIndex(projection.wordIndex);

    if (locator && shouldSyncLocator) syncPlaybackLocator?.(locator);
  }, [
    selectedOrdinalRef,
    setCurrentSentenceAlignment,
    setCurrentWordIndex,
    setSelectedOrdinal,
    syncPlaybackLocator,
  ]);

  const stopPlaybackProjectionLoop = useCallback(() => {
    if (playbackProjectionRafRef.current !== null) {
      cancelAnimationFrame(playbackProjectionRafRef.current);
      playbackProjectionRafRef.current = null;
    }
  }, []);

  const startPlaybackProjectionLoop = useCallback((audio: HTMLAudioElement, runId: number) => {
    stopPlaybackProjectionLoop();
    const tick = () => {
      if (runId !== playbackRunIdRef.current || audio.paused || audio.ended || shouldProject?.() === false) {
        playbackProjectionRafRef.current = null;
        return;
      }
      const documentTimeSec = documentTimeForAudio(audio);
      publishPlaybackTimeSec(documentTimeSec);
      projectPlaybackTime(documentTimeSec);
      playbackProjectionRafRef.current = requestAnimationFrame(tick);
    };

    const documentTimeSec = documentTimeForAudio(audio);
    publishPlaybackTimeSec(documentTimeSec, { force: true });
    projectPlaybackTime(documentTimeSec);
    playbackProjectionRafRef.current = requestAnimationFrame(tick);
  }, [
    documentTimeForAudio,
    playbackRunIdRef,
    projectPlaybackTime,
    publishPlaybackTimeSec,
    stopPlaybackProjectionLoop,
    shouldProject,
  ]);

  const seedPlaybackTimeline = useCallback((layout: TtsPlaybackSeekLayout, sessionId: string) => {
    playbackTimelineRef.current = normalizePlaybackGrid({ ...layout, sessionId, status: 'queued', stopReason: undefined });
  }, []);

  const resetPlaybackProjection = useCallback((options?: { preservePosition?: boolean }) => {
    cancelMediaPosition();
    disposeFlacTransport();
    nativeQueue.current?.dispose();
    nativeQueue.current = null;
    nativeEnded.current = false;
    nativePending.current = null;
    stopPlaybackProjectionLoop();
    timelineLoaderRef.current?.reset();
    playbackTimelineRef.current = null;
    playbackStreamBaseSecRef.current = 0;
    playbackStreamStartOrdinalRef.current = null;
    playbackStreamReadyDurationSecRef.current = 0;
    lastProjectionRef.current = null;
    playbackCursorOrdinalRef.current = null;
    if (!options?.preservePosition) publishPlaybackTimeSec(0, { force: true });
  }, [cancelMediaPosition, disposeFlacTransport, publishPlaybackTimeSec, stopPlaybackProjectionLoop]);

  useEffect(() => () => {
    cancelMediaPosition();
    disposeFlacTransport();
    nativeQueue.current?.dispose();
  }, [cancelMediaPosition, disposeFlacTransport]);

  return {
    playbackCursorOrdinalRef,
    advanceNativeAtEnd,
    nextNativeOrdinal, getPlaybackStreamStartOrdinal,
    isWaitingForNativeNext,
    pumpNative,
    playbackTimeSec,
    documentTimeForAudio,
    projectPlaybackTime,
    publishPlaybackTimeSec,
    refreshPlaybackTimeline,
    resetPlaybackProjection,
    seedPlaybackTimeline,
    cancelMediaPosition,
    setAudioDocumentTime,
    setPlaybackStreamAnchor,
    startPlaybackProjectionLoop,
    stopPlaybackProjectionLoop,
  };
}
