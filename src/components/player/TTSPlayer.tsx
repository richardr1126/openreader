'use client';

import { ReaderFollowControls } from '@/components/reader/ReaderNavigator';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useParams } from 'next/navigation';
import { useTTS, useTTSPlaybackProgress } from '@/contexts/TTSContext';
import scrubberStyles from './playback-scrubber.module.css';
import {
  PlayIcon,
  PauseIcon,
  SkipForwardIcon,
  SkipBackwardIcon,
} from '@openreader/ui/icons';
import { ProgressPopup } from '@/components/ProgressPopup';
import { VoicesControl } from '@/components/player/VoicesControl';
import { MAX_SPEED, MIN_SPEED, SpeedControl } from '@/components/player/SpeedControl';
import { IconButton, Tooltip, cn, focusRing, motionColors } from '@openreader/ui';
import { formatPlaybackTime } from '@/lib/client/format-playback-time';
import { resolvePlaybackControlPresentation } from '@/lib/client/tts/playback-control';
import {
  isTimelineEstimated,
  measureTimelineAhead,
  readyTimelineBands,
  scrubUndoTargetSec,
  timelineBandsGradient,
  timelineFraction,
} from '@/lib/client/tts/playback-timeline-track';
import { useDocumentArtworkUrl, useMediaSession } from '@/hooks/audio/useMediaSession';
import { releasePointerClickFocus, usePlaybackKeyboardControls } from '@/hooks/audio/usePlaybackKeyboardControls';
import { useConfig } from '@/contexts/ConfigContext';

/** How long the Undo chip stays after a committed scrub. */
const SCRUB_UNDO_MS = 10_000;
const SCRUB_READY_COLOR = 'color-mix(in srgb, var(--accent) 34%, transparent)';
const RING_RADIUS = 15;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * Activity, not a percentage: cached readiness does not measure browser loading.
 */
function PlaybackLoadingRing() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 36 36"
      className="pointer-events-none absolute inset-0 h-full w-full motion-safe:animate-spin"
    >
      {/* The 12 o'clock start lives in the geometry: a CSS rotate here would
          fight animate-spin's transform and snap back 90° every turn. */}
      <circle cx="18" cy="18" r={RING_RADIUS} fill="none" strokeWidth="2" className="stroke-[color-mix(in_srgb,var(--foreground)_14%,transparent)]" />
      <circle
        cx="18"
        cy="18"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="2"
        strokeLinecap="round"
        className="stroke-accent"
        transform="rotate(-90 18 18)"
        strokeDasharray={`${0.25 * RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`}
      />
    </svg>
  );
}

export default function TTSPlayer({ isPlaybackReady: rendererPlaybackReady = true, hasReadableContent = true, documentTitle, onOpenVoicePanel, navigator }: {
  /** Opens the reader's voice panel; the reader page owns which sidebar is open. */
  onOpenVoicePanel: () => void;
  /** Page or section navigation, placed in the dock beside the time. */
  navigator?: ReactNode;
  /** Shown by the OS media controls (lock screen, hardware keys). */
  documentTitle?: string;
  isPlaybackReady?: boolean;
  hasReadableContent?: boolean;
}) {
  const {
    isPlaying,
    playbackPhase,
    audioSpeed,
    togglePlay,
    skipForward,
    skipBackward,
    isProcessing,
    canSkip: canSkipNow,
    setAudioPlayerSpeedAndRestart,
    seekPlaybackTo,
    playbackPlanReady,
    activeReaderType,
  } = useTTS();
  // A re-plan (voice, speed, language) keeps the reader mounted; playback waits
  // until the replacement plan is adopted.
  const playbackReady = rendererPlaybackReady && playbackPlanReady;
  const { playbackShortcuts } = useConfig();
  const changeSpeed = useCallback((direction: number) => {
    const next = Math.min(MAX_SPEED, Math.max(MIN_SPEED, Math.round((audioSpeed + direction * 0.1) * 10) / 10));
    // At a bound the speed is unchanged; do not restart playback for nothing.
    if (next !== audioSpeed) setAudioPlayerSpeedAndRestart(next);
  }, [audioSpeed, setAudioPlayerSpeedAndRestart]);
  const canSkip = canSkipNow && playbackReady && hasReadableContent;
  usePlaybackKeyboardControls({
    enabled: playbackShortcuts, togglePlay, skipForward, skipBackward, changeSpeed,
    canToggle: isPlaying || (playbackReady && hasReadableContent),
    canSkip,
    canChangeSpeed: !isProcessing,
  });
  const {
    playbackTimeSec,
    playbackDurationSec,
    playbackSeekLayout,
    modelDownload,
  } = useTTSPlaybackProgress();
  // Keep the last download on screen while the popup animates out.
  const [lastModelDownload, setLastModelDownload] = useState(modelDownload);
  if (modelDownload && modelDownload !== lastModelDownload) setLastModelDownload(modelDownload);
  const shownModelDownload = modelDownload ?? lastModelDownload;
  const [previewSec, setPreviewSec] = useState<number | null>(null);
  const shownSec = previewSec ?? playbackTimeSec;
  const canSeek = playbackDurationSec > 0 && Boolean(playbackSeekLayout);
  const playbackControl = resolvePlaybackControlPresentation(isPlaying, playbackPhase);
  const aheadBuffer = useMemo(
    () => measureTimelineAhead(playbackSeekLayout, playbackTimeSec, audioSpeed),
    [audioSpeed, playbackSeekLayout, playbackTimeSec],
  );
  // Ready bands come only from the SSE-refreshed seek layout, so they grow as
  // generation lands and reappear from the cache after a seek or reload.
  const readyBandBackground = useMemo(
    () => timelineBandsGradient(readyTimelineBands(playbackSeekLayout), SCRUB_READY_COLOR),
    [playbackSeekLayout],
  );
  const heardPercent = timelineFraction(shownSec, playbackDurationSec) * 100;
  // Until every sentence has audio, part of the length is a text estimate.
  const durationLabel = `${isTimelineEstimated(playbackSeekLayout) ? '~' : ''}${formatPlaybackTime(playbackDurationSec)}`;
  const showLoadingRing = hasReadableContent && (playbackControl.isPending || (!isPlaying && !playbackReady));

  // Undo after scrub: the origin is the playhead when the scrub began, so
  // playback advancing under a held thumb does not move it.
  const scrubOriginSecRef = useRef<number | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  // The bar lies over the reader, which scrolls under it: publish how much of
  // the reader's bottom it covers, so the reader's text can still end above it.
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    // On <body>: the EPUB theme watches <html>'s style.
    const root = document.body;
    const publish = () => root.style.setProperty('--reader-player-inset', `${Math.ceil(bar.getBoundingClientRect().height)}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(bar);
    window.addEventListener('resize', publish);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', publish);
      root.style.removeProperty('--reader-player-inset');
    };
  }, []);
  const [scrubUndo, setScrubUndo] = useState<{ targetSec: number; id: number } | null>(null);
  useEffect(() => {
    if (!scrubUndo) return undefined;
    const timeout = setTimeout(() => {
      setScrubUndo((current) => (current?.id === scrubUndo.id ? null : current));
    }, SCRUB_UNDO_MS);
    return () => clearTimeout(timeout);
  }, [scrubUndo]);
  const beginScrub = useCallback(() => {
    scrubOriginSecRef.current ??= playbackTimeSec;
  }, [playbackTimeSec]);
  const commitScrub = useCallback((target: number) => {
    const origin = scrubOriginSecRef.current ?? playbackTimeSec;
    scrubOriginSecRef.current = null;
    setPreviewSec(null);
    const undoTargetSec = scrubUndoTargetSec(playbackSeekLayout, origin, target);
    seekPlaybackTo(target);
    setScrubUndo(undoTargetSec === null ? null : { targetSec: undoTargetSec, id: Date.now() });
  }, [playbackSeekLayout, playbackTimeSec, seekPlaybackTo]);
  const undoScrub = useCallback(() => {
    if (!scrubUndo) return;
    setScrubUndo(null);
    seekPlaybackTo(scrubUndo.targetSec);
  }, [scrubUndo, seekPlaybackTo]);

  const { id: routeDocumentId } = useParams<{ id?: string | string[] }>();
  const documentId = Array.isArray(routeDocumentId) ? routeDocumentId[0] ?? null : routeDocumentId ?? null;
  const artworkUrl = useDocumentArtworkUrl(documentId, activeReaderType, isPlaying);
  useMediaSession({
    title: documentTitle ?? null,
    artworkUrl,
    isPlaying,
    positionSec: playbackTimeSec,
    durationSec: playbackDurationSec,
    playbackRate: audioSpeed,
    togglePlay: () => { if (isPlaying || (playbackReady && hasReadableContent)) togglePlay(); },
    skipForward,
    skipBackward,
    seekTo: seekPlaybackTo,
  });

  return (
    <>
    <ProgressPopup
      isOpen={Boolean(modelDownload)}
      progress={shownModelDownload?.progress ?? null}
      operationLabel={shownModelDownload?.label}
      statusMessage={shownModelDownload?.statusMessage}
    />
    {/* The bar lies over the reader's bottom edge, positioned against the reader.
        Floating or docked sets its shape (phones are always flush); the Glass
        setting decides whether the page shows through. */}
    <div ref={barRef} className="absolute inset-x-0 bottom-0 z-30 sm:px-2 sm:pb-2 sm:docked-player:p-0" data-app-ttsbar>
    <section aria-label="Playback controls" className="relative w-full border-t border-line-soft glass-bar glass-dense sm:glass-pane sm:rounded-lg sm:border-t-0 sm:docked-player:glass-bar sm:docked-player:rounded-none sm:docked-player:border-t">
      {/* Top Edge Scrubber bar */}
      <div className="group/scrubber absolute -top-2.5 left-0 right-0 z-40 sm:left-4 sm:right-4 sm:docked-player:left-0 sm:docked-player:right-0 h-5 hover:[--playback-rail-height:4px] active:[--playback-rail-height:4px] sm:top-[-5px] sm:h-2.5">
        {/* Rail: the whole document. Foreground-mixed so it stays visible in dark themes. */}
        <div className={cn(scrubberStyles.rail, "transition-[height] duration-fast")} />

        {/* Ready bands: ranges with generated or cached audio. */}
        {readyBandBackground && (
          <div
            aria-hidden
            data-testid="scrubber-ready-bands"
            className={cn(scrubberStyles.ready, "transition-[height] duration-fast")}
            style={{ background: readyBandBackground }}
          />
        )}

        {/* Fill: what has been heard (or the scrub preview under the thumb). */}
        <div
          aria-hidden
          className={cn(scrubberStyles.heard, "transition-[height] duration-fast")}
          style={{ width: `${heardPercent}%` }}
        />
        {/* Hidden active range slider overlay */}
        <input
          aria-label="Playback position"
          aria-valuetext={`${formatPlaybackTime(shownSec)} of ${isTimelineEstimated(playbackSeekLayout) ? 'about ' : ''}${formatPlaybackTime(playbackDurationSec)}`}
          type="range"
          min={0}
          max={Math.max(0, Math.round(playbackDurationSec))}
          step={0.25}
          value={Math.min(Math.max(0, shownSec), Math.max(0, playbackDurationSec))}
          disabled={!canSeek}
          onPointerDown={beginScrub}
          onChange={(event) => {
            // React also routes the native change after pointer-up here. A
            // seek can snap the value to a sentence start before it arrives,
            // and treating it as input reopened the committed scrub.
            if (event.nativeEvent.type !== 'input') return;
            beginScrub();
            setPreviewSec(Number(event.currentTarget.value));
          }}
          onPointerUp={(event) => {
            commitScrub(Number((event.currentTarget as HTMLInputElement).value));
          }}
          onKeyUp={(event) => {
            // Arrow/Home/End/Page keys begin a scrub through onChange; commit it once.
            if (scrubOriginSecRef.current === null) return;
            if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', ' '].includes(event.key)) return;
            commitScrub(Number((event.currentTarget as HTMLInputElement).value));
          }}
          onBlur={(event) => {
            if (scrubOriginSecRef.current !== null) commitScrub(Number(event.currentTarget.value));
          }}
          onPointerCancel={() => {
            scrubOriginSecRef.current = null;
            setPreviewSec(null);
          }}
          className="absolute inset-0 h-full w-full cursor-pointer appearance-none bg-transparent disabled:cursor-not-allowed disabled:opacity-40
            [&::-webkit-slider-runnable-track]:h-[2px] [&::-webkit-slider-runnable-track]:bg-transparent
            [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-1 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-accent [&::-webkit-slider-thumb]:mt-[-7px] [&::-webkit-slider-thumb]:transition-transform [&::-webkit-slider-thumb]:duration-fast
            [&::-webkit-slider-thumb]:shadow-[0_0_0_1px_color-mix(in_srgb,var(--background)_70%,transparent),0_1px_6px_color-mix(in_srgb,var(--accent)_55%,transparent)]
            [&::-webkit-slider-thumb]:group-hover/scrubber:scale-y-125 [&::-webkit-slider-thumb]:group-active/scrubber:scale-y-150
            sm:[&::-webkit-slider-thumb]:h-3 sm:[&::-webkit-slider-thumb]:w-[3px] sm:[&::-webkit-slider-thumb]:mt-[-5px]
            
            [&::-moz-range-track]:h-[3px] [&::-moz-range-track]:bg-transparent sm:[&::-moz-range-track]:h-[2px]
            [&::-moz-range-thumb]:h-4 [&::-moz-range-thumb]:w-1 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-accent [&::-moz-range-thumb]:transition-transform [&::-moz-range-thumb]:duration-fast
            [&::-moz-range-thumb]:shadow-[0_0_0_1px_color-mix(in_srgb,var(--background)_70%,transparent),0_1px_6px_color-mix(in_srgb,var(--accent)_55%,transparent)]
            [&::-moz-range-thumb]:group-hover/scrubber:scale-y-125 [&::-moz-range-thumb]:group-active/scrubber:scale-y-150
            sm:[&::-moz-range-thumb]:h-3 sm:[&::-moz-range-thumb]:w-[3px]"
        />
        {/* Tooltip Popup */}
        {previewSec !== null && playbackDurationSec > 0 && (
          <div
            className="absolute bottom-full mb-2.5 -translate-x-1/2 rounded bg-surface-solid border border-line-soft px-2 py-0.5 text-[10px] font-semibold text-foreground shadow-elev-2 pointer-events-none whitespace-nowrap"
            style={{
              left: `${Math.min(95, Math.max(5, (shownSec / playbackDurationSec) * 100))}%`
            }}
          >
            {formatPlaybackTime(shownSec)}
          </div>
        )}
        {scrubUndo && previewSec === null && (
          <Tooltip label="Return to where you were before scrubbing" side="top">
          <button
            type="button"
            onClick={undoScrub}
            aria-label="Undo scrub"
            className={cn(
              'absolute bottom-full right-3 mb-2 inline-flex items-center gap-1 rounded-full border border-line-soft bg-surface-solid px-2.5 py-0.5 text-[11px] font-medium text-foreground shadow-elev-2 hover:border-accent-line hover:text-accent',
              // The chip floats over the page, so its hover wash is mixed into the surface;
              // the translucent accent-wash would let a light page show through.
              'hover:bg-[color-mix(in_srgb,var(--accent)_12%,var(--surface-solid))]',
              focusRing,
              motionColors,
            )}
          >
            <svg aria-hidden viewBox="0 0 16 16" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <path d="M6 4 3 7l3 3" />
              <path d="M3 7h6.5a3.5 3.5 0 0 1 0 7H8" />
            </svg>
            Undo
          </button>
          </Tooltip>
        )}
      </div>

      <div className="mx-auto grid max-w-5xl grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] grid-rows-[auto_auto] items-center gap-x-2 gap-y-1 px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:flex sm:justify-between sm:gap-4 sm:py-1.5 sm:pb-[max(0.375rem,env(safe-area-inset-bottom))]">
        {/* Left side: Speed control & Voice control */}
        <div className="contents sm:flex sm:min-w-0 sm:flex-1 sm:items-center sm:justify-start sm:gap-1">
          <div className="col-start-1 row-start-2 justify-self-start">
            <SpeedControl
              disabled={isProcessing}
              setAudioPlayerSpeedAndRestart={setAudioPlayerSpeedAndRestart}
            />
          </div>
          <div className="col-start-3 row-start-2 justify-self-end">
            <VoicesControl onOpen={onOpenVoicePanel} />
          </div>
        </div>

        {/* Center: Primary playback controls */}
        <div className="col-start-2 row-start-2 flex items-center gap-2 sm:gap-1.5">
          <Tooltip label="Skip backward" shortcut={playbackShortcuts ? '←' : undefined} side="top">
            <IconButton
              onClickCapture={playbackShortcuts ? releasePointerClickFocus : undefined}
              onClick={skipBackward}
              aria-label="Skip backward"
              aria-keyshortcuts={playbackShortcuts ? 'ArrowLeft' : undefined}
              disabled={!canSkip}
              className="relative h-9 w-9 rounded-full sm:h-8 sm:w-8 sm:rounded-md"
            >
              <SkipBackwardIcon className="w-5 h-5" />
            </IconButton>
          </Tooltip>

          {/* Loading is cancelable through this same control. Keep it focusable
              when cancellation flips intent back to Play, even if an older async
              render has not cleared its processing flag yet. */}
          <Tooltip label={playbackControl.ariaLabel} shortcut={playbackShortcuts ? 'Space' : undefined} side="top">
          <IconButton
            onClick={togglePlay}
            aria-label={playbackControl.ariaLabel}
            aria-keyshortcuts={playbackShortcuts ? 'Space' : undefined}
            aria-busy={playbackControl.isPending}
            disabled={!isPlaying && (!playbackReady || !hasReadableContent)}
            className="relative h-11 w-11 rounded-full bg-transparent text-soft hover:bg-accent-wash hover:text-accent sm:h-8 sm:w-8 sm:rounded-md"
          >
            {showLoadingRing && <PlaybackLoadingRing />}
            {isPlaying
              ? <PauseIcon className={showLoadingRing ? 'w-3.5 h-3.5' : 'w-5 h-5'} />
              : <PlayIcon className={showLoadingRing ? 'w-3.5 h-3.5' : 'w-5 h-5'} />}
          </IconButton>
          </Tooltip>

          <Tooltip label="Skip forward" shortcut={playbackShortcuts ? '→' : undefined} side="top">
            <IconButton
              onClickCapture={playbackShortcuts ? releasePointerClickFocus : undefined}
              onClick={skipForward}
              aria-label="Skip forward"
              aria-keyshortcuts={playbackShortcuts ? 'ArrowRight' : undefined}
              disabled={!canSkip}
              className="relative h-9 w-9 rounded-full sm:h-8 sm:w-8 sm:rounded-md"
            >
              <SkipForwardIcon className="w-5 h-5" />
            </IconButton>
          </Tooltip>
        </div>

        {/* Right side: reading position, timer and buffer display. On narrow
            screens this is the whole first row, timer first, laid out as one
            flex row so a long timer pushes the position aside instead of
            covering it. The row has no room for a chip beside both, so there a
            pending status takes the timer's place and the buffer chip is left out. */}
        <div className="col-span-3 row-start-1 flex min-w-0 items-center gap-2 sm:flex-1 sm:justify-end sm:gap-3">
          {navigator ? (
            <div
              role="group"
              aria-label="Reading position"
              className="mx-auto flex h-6 shrink-0 items-center text-xs text-soft sm:mx-0"
            >
              {navigator}
              <ReaderFollowControls />
            </div>
          ) : null}
          {/* Announces state changes made from shortcuts; the visible line owns the detail. */}
          <span role="status" className="sr-only">
            {hasReadableContent ? (playbackControl.isPending ? 'Loading' : playbackPhase === 'playing' && isPlaying ? 'Playing' : 'Paused') : null}
          </span>
          <div className={cn('-order-1 min-w-0 truncate font-mono sm:order-none sm:shrink-0 text-[11px] tabular-nums text-soft select-none', hasReadableContent && playbackControl.statusText && 'hidden sm:block')}>
            {hasReadableContent
              ? `${formatPlaybackTime(shownSec)} / ${durationLabel}`
              : 'No readable text'}
          </div>
          {hasReadableContent && playbackControl.statusText ? (
            <div className="-order-1 shrink-0 whitespace-nowrap rounded-full bg-accent-wash px-1.5 py-0.5 text-[10px] font-medium text-accent sm:order-none">
              {playbackControl.statusText}
            </div>
          ) : aheadBuffer && isPlaying && (
            <div
              className="hidden shrink-0 whitespace-nowrap rounded-full bg-accent-wash px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-accent sm:block"
              aria-label={`${Math.floor(aheadBuffer.wallMs / 1000)} seconds ready ahead`}
            >
              {`${Math.floor(aheadBuffer.wallMs / 1000)}s ahead`}
            </div>
          )}
        </div>
      </div>
    </section>
    </div>
    </>
  );
}
