import { formatPlaybackTime } from '../../../src/lib/client/format-playback-time';
import {
  isTimelineEstimated, measureTimelineAhead, readyTimelineBands,
  timelineBandsGradient, timelineFraction,
} from '../../../src/lib/client/tts/playback-timeline-track';
import { findPlaybackGridSegmentAtMs } from '../../../src/lib/client/tts/playback-grid';
import tracks from '../../../src/components/player/playback-scrubber.module.css';

const READY = 'color-mix(in srgb, var(--accent) 34%, transparent)';
const commitKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', ' ']);

// Limit the visible rail to article prose, not a title or provenance footer
// that may be part of the saved document but isn't mapped to this page.
export function articleTimeline(grid, mapping) {
  if (!grid || !mapping) return null;
  const segments = grid.segments.filter(row => row.ordinal >= mapping.firstOrdinal && row.ordinal <= mapping.lastOrdinal);
  if (!segments.length) return null;
  const baseMs = segments[0].startMs;
  return {
    baseMs, durationMs: segments.at(-1).endMs - baseMs,
    segments: segments.map(row => ({ ...row, startMs: row.startMs - baseMs, endMs: row.endMs - baseMs })),
  };
}

export function articleSeekTarget(layout, seconds) {
  if (!layout || !Number.isFinite(seconds) || layout.durationMs <= 0) return null;
  const targetMs = Math.max(0, Math.min(seconds * 1000, layout.durationMs - 1));
  const segment = findPlaybackGridSegmentAtMs(layout.segments, targetMs)?.segment;
  if (!segment) return null;
  // Generated audio can seek within a sentence. A pending row starts at its
  // beginning and allows the existing worker pipeline to produce its audio.
  return { ordinal: segment.ordinal, offset: segment.generated ? (targetMs - segment.startMs) / 1000 : 0 };
}

function setText(element, text) { if (element.textContent !== text) element.textContent = text; }

export function bindArticleTimeline(document, seek) {
  const input = document.querySelector('#article-scrubber');
  if (!input?.classList) return null;
  const rail = document.querySelector('#article-rail');
  const heard = document.querySelector('#article-heard');
  const ready = document.querySelector('#article-ready');
  const time = document.querySelector('#article-time');
  const pill = document.querySelector('#article-ahead');
  const aheadDetails = document.querySelector('#article-ahead-details');
  const undo = document.querySelector('#article-undo-scrub');
  rail.classList.add(tracks.rail);
  heard.classList.add(tracks.heard);
  ready.classList.add(tracks.ready);
  let gridRef, mappingRef, layout, positionSec = 0, rate = 1, playing = false;
  let originOrdinal = null, preview = null, undoOrdinal = null, timer, estimate = false;
  let nextReadoutAt = 0;
  function paint(force = false) {
    if (!layout) return;
    const now = performance.now();
    if (!force && now < nextReadoutAt) return;
    nextReadoutAt = now + 250;
    const duration = layout.durationMs / 1000;
    const shown = preview ?? positionSec;
    const display = Math.min(duration, shown);
    heard.style.width = timelineFraction(display, duration) * 100 + '%';
    if (preview === null) input.value = String(display);
    const elapsed = formatPlaybackTime(display);
    const total = formatPlaybackTime(duration);
    setText(time, elapsed + ' / ' + (estimate ? '~' : '') + total);
    input.setAttribute('aria-valuetext', elapsed + ' of ' + (estimate ? 'about ' : '') + total);
    const ahead = measureTimelineAhead(layout, positionSec, rate);
    const seconds = Math.floor((ahead?.wallMs ?? 0) / 1000);
    pill.hidden = !playing || !ahead;
    pill.setAttribute('aria-label', seconds + ' seconds ready ahead');
    setText(pill.querySelector('strong'), seconds + 's');
    setText(aheadDetails, seconds ? seconds + 's ready ahead at this speed' : 'No audio ready ahead yet');
  }
  function update(grid, mapping, documentSec, speed, audible, force = false) {
    if (gridRef !== grid || mappingRef !== mapping) {
      if (!grid || grid.sessionId !== gridRef?.sessionId) {
        originOrdinal = preview = undoOrdinal = null;
        clearTimeout(timer);
        undo.hidden = true;
      }
      gridRef = grid;
      mappingRef = mapping;
      layout = articleTimeline(grid, mapping);
      input.disabled = !layout || layout.durationMs <= 0;
      if (!layout) {
        ready.style.background = '';
        heard.style.width = '0%';
        pill.hidden = true;
        setText(time, '0:00 / —');
        return;
      }
      input.max = String(layout.durationMs / 1000);
      ready.style.background = timelineBandsGradient(readyTimelineBands(layout), READY) ?? '';
      estimate = isTimelineEstimated(layout);
      force = true;
    }
    if (!layout) return;
    positionSec = Math.max(0, documentSec - layout.baseMs / 1000);
    rate = speed;
    playing = audible;
    paint(force);
  }
  function cancel() { originOrdinal = preview = null; paint(true); }
  function commit() {
    if (preview === null) return;
    const target = articleSeekTarget(layout, preview);
    const back = target && target.ordinal !== originOrdinal ? originOrdinal : null;
    originOrdinal = preview = null;
    if (!target) { paint(true); return; }
    seek(target);
    undoOrdinal = back;
    clearTimeout(timer);
    undo.hidden = back === null;
    if (back !== null) timer = setTimeout(() => { undoOrdinal = null; undo.hidden = true; }, 10_000);
  }
  input.addEventListener('input', () => {
    originOrdinal ??= articleSeekTarget(layout, positionSec)?.ordinal ?? null;
    preview = input.valueAsNumber;
    paint(true);
  });
  input.addEventListener('pointerup', commit);
  input.addEventListener('keyup', event => { if (commitKeys.has(event.key)) commit(); });
  input.addEventListener('blur', commit);
  input.addEventListener('pointercancel', cancel);
  undo.addEventListener('click', () => {
    const ordinal = undoOrdinal;
    clearTimeout(timer);
    undoOrdinal = null;
    undo.hidden = true;
    if (layout?.segments.some(row => row.ordinal === ordinal)) seek({ ordinal, offset: 0 });
    input.focus();
  });
  return { update, dispose: () => clearTimeout(timer) };
}
