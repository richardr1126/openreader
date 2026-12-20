import type { TtsPlaybackGrid, TtsPlaybackGridSegment } from './playback-grid';
import { withPlaybackFragmentDeadline } from './playback-fragment-deadline';

export const FLAC_FRAGMENT_MIME = 'audio/mp4; codecs="fLaC"';
function flacMediaSource() {
  const managed = (globalThis as typeof globalThis & { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
  const standard = typeof MediaSource !== 'undefined' ? MediaSource : undefined;
  return { Media: [standard, managed].find(candidate => candidate?.isTypeSupported(FLAC_FRAGMENT_MIME)), managed };
}

export function supportsFlacPlayback(): boolean {
  return Boolean(flacMediaSource().Media);
}

const LOOK_AHEAD_SECONDS = 12;
const KEEP_BEHIND_SECONDS = 30;

function awaitMediaEvent(
  target: EventTarget, name: string, signal: AbortSignal, start: () => void,
): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Playback replaced', 'AbortError'));
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown) => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', canceled);
      target.removeEventListener(name, ready);
      target.removeEventListener('error', failed);
      if (error) reject(error); else resolve();
    };
    const ready = () => finish();
    const canceled = () => finish(signal.reason ?? new DOMException('Playback replaced', 'AbortError'));
    const failed = () => finish(new Error(`FLAC playback failed while waiting for ${name}`));
    const timeout = setTimeout(failed, 8000);
    signal.addEventListener('abort', canceled, { once: true });
    target.addEventListener(name, ready, { once: true });
    target.addEventListener('error', failed, { once: true });
    try { start(); } catch (error) { finish(error); }
  });
}

function nearestReadyFlac(grid: TtsPlaybackGrid | null, target: number) {
  return grid?.segments.reduce<TtsPlaybackGridSegment | undefined>((nearest, item) => {
    if (item.audioState !== 'ready' || item.audioFormat !== 'flac') return nearest;
    return !nearest || Math.abs(item.ordinal - target) < Math.abs(nearest.ordinal - target) ? item : nearest;
  }, undefined);
}

async function waitForFlacReference(
  readGrid: () => TtsPlaybackGrid | null, target: number, signal: AbortSignal,
) {
  for (;;) {
    signal.throwIfAborted();
    const grid = readGrid();
    const reference = nearestReadyFlac(grid, target);
    if (reference || grid?.status === 'succeeded' || grid?.status === 'failed' || grid?.status === 'canceled') return reference;
    // Read the grid that existing foreground events update; never request a
    // separate window or start a second status poll.
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        signal.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(finish, 100);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }
}

/** A failed slot is silence encoded like a nearby ready slot in this plan. */
export async function requireFlacSilenceAnchor(
  readGrid: () => TtsPlaybackGrid | null, target: number, signal: AbortSignal,
): Promise<number> {
  const reference = await waitForFlacReference(readGrid, target, signal);
  if (!reference) throw new Error('No ready FLAC segment is available to fill the failed playback segment.');
  return reference.ordinal;
}

/**
 * Bounded FLAC playback transport. The server repackages the existing audio
 * packets; neither this controller nor the worker writes a second rendition.
 * An out-of-window seek replaces the media source at the selected ordinal.
 */
export async function openFlacPlayback(input: {
  audio: HTMLAudioElement;
  audioUrl: string;
  getAudioUrl?: () => Promise<string>;
  ordinal: number;
  signal: AbortSignal;
  readGrid: () => TtsPlaybackGrid | null;
}) {
  const { audio, audioUrl, ordinal, signal, readGrid } = input;
  const { Media, managed } = flacMediaSource();
  if (!Media) throw new Error('This browser cannot play the generated FLAC stream.');

  const life = new AbortController();
  const source = new Media();
  const url = URL.createObjectURL(source);
  const cancel = () => life.abort();
  const signalForOpen = AbortSignal.any([signal, life.signal]);
  let buffer: SourceBuffer | null = null;
  let pending: Promise<void> | null = null;
  let nextOrdinal = ordinal;
  const originalRemotePlayback = audio.disableRemotePlayback;

  function dispose() {
    life.abort();
    audio.removeEventListener('timeupdate', pump);
    audio.removeEventListener('waiting', pump);
    URL.revokeObjectURL(url);
    if (audio.src === url) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      audio.disableRemotePlayback = originalRemotePlayback;
    }
  }

  async function appendNext(operationSignal: AbortSignal, required: boolean) {
    if (operationSignal.aborted || !buffer || source.readyState !== 'open') return;
    const grid = readGrid();
    const anchor = grid?.segments.find((item) => item.ordinal === ordinal);
    const row = grid?.segments.find((item) => item.ordinal === nextOrdinal);
    const failedSlot = row?.audioState === 'error';
    if (!grid || !anchor || !row || (!failedSlot && (row.audioFormat !== 'flac' || row.audioState !== 'ready'))) {
      if (required) throw new Error('The requested FLAC segment is not ready.');
      return;
    }
    const start = Math.max(0, (row.startMs - anchor.startMs) / 1000);
    if (!required && start > audio.currentTime + LOOK_AHEAD_SECONDS) return;
    const extent = Math.max(start + row.durationMs / 1000, (grid.durationMs - anchor.startMs) / 1000);
    const releaseBefore = audio.currentTime - KEEP_BEHIND_SECONDS;
    if (releaseBefore > 0 && buffer.buffered.length && buffer.buffered.start(0) < releaseBefore - 1) {
      await awaitMediaEvent(buffer, 'updateend', operationSignal, () => buffer!.remove(0, releaseBefore));
    }

    const silencingReference = failedSlot
      ? required ? await requireFlacSilenceAnchor(readGrid, row.ordinal, operationSignal) : nearestReadyFlac(grid, row.ordinal)?.ordinal
      : undefined;
    if (failedSlot && silencingReference === undefined) return;
    const endpoint = new URL(await (input.getAudioUrl?.() ?? audioUrl), window.location.href);
    operationSignal.throwIfAborted();
    endpoint.searchParams.delete('fromOrdinal');
    endpoint.searchParams.set('fragmentOrdinal', String(row.ordinal));
    if (silencingReference !== undefined) endpoint.searchParams.set('flacAnchorOrdinal', String(silencingReference));
    const response = await fetch(endpoint, { cache: 'no-store', credentials: 'omit', signal: operationSignal });
    if (!response.ok) throw new Error(`Could not load FLAC playback fragment (${response.status})`);
    const bytes = await response.arrayBuffer();
    if (operationSignal.aborted) throw operationSignal.reason;
    if (!Number.isFinite(source.duration) || source.duration < extent) source.duration = extent;
    buffer.timestampOffset = start;
    await awaitMediaEvent(buffer, 'updateend', operationSignal, () => buffer!.appendBuffer(bytes));
    nextOrdinal += 1;
    const currentGrid = readGrid();
    // An open MediaSource waits for more audio even at the end of its last
    // buffered range. Close only after appending the canonical final row, not
    // at the end of a partial window or while the next row is pending.
    if (source.readyState === 'open' && currentGrid?.segments.at(-1)?.ordinal === row.ordinal
      && currentGrid.segments.at(-1)?.endMs === currentGrid.durationMs) {
      source.endOfStream();
    }
  }

  function pump() {
    if (pending || life.signal.aborted) return;
    pending = withPlaybackFragmentDeadline(life.signal, deadlineSignal => appendNext(deadlineSignal, false)).catch((error: unknown) => {
      if (!life.signal.aborted) console.warn('Could not buffer the next FLAC fragment', error);
    }).finally(() => { pending = null; });
  }

  try {
    signal.addEventListener('abort', cancel, { once: true });
    if (Media === managed) audio.disableRemotePlayback = true;
    await withPlaybackFragmentDeadline(signalForOpen, async deadlineSignal => {
      await awaitMediaEvent(source, 'sourceopen', deadlineSignal, () => { audio.src = url; });
      buffer = source.addSourceBuffer(FLAC_FRAGMENT_MIME);
      await appendNext(deadlineSignal, true);
    });
    audio.addEventListener('timeupdate', pump);
    audio.addEventListener('waiting', pump);
    pump();
    return { dispose, pump };
  } catch (error) {
    dispose();
    throw error;
  } finally {
    // Only opening belongs to the seek; later seeks can reuse this buffer.
    signal.removeEventListener('abort', cancel);
  }
}
