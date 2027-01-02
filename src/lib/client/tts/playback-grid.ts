import type { TTSSegmentLocator } from '@/types/client';
import type { TTSSentenceAlignment } from '@/types/tts';
import { normalizeLocator } from '@openreader/tts/locator';
import { isTtsStandaloneAudioFormat, type TtsStandaloneAudioFormat } from '@openreader/tts/types';

/** Highlight slightly ahead of the audio clock so a word lights as it is heard. */
export const WORD_HIGHLIGHT_LEAD_SEC = 0.12;

export type TtsPlaybackGridSegment = {
  ordinal: number;
  segmentKey: string | null;
  startMs: number;
  endMs: number;
  durationMs: number;
  audioFormat?: TtsStandaloneAudioFormat;
  audioState: 'pending' | 'ready' | 'generating' | 'error' | 'silent-gap' | 'missing-prefix';
  durationSource: 'estimated' | 'exact';
  generated: boolean;
  estimated: boolean;
  locator: TTSSegmentLocator | null;
  alignment: TTSSentenceAlignment | null;
  alignmentSource: 'exact' | null;
};

export type TtsPlaybackGrid = {
  sessionId: string;
  documentId: string;
  status: string;
  stopReason?: 'provider_retired';
  startOrdinal: number;
  generationStartOrdinal: number;
  durationMs: number;
  segments: TtsPlaybackGridSegment[];
  /** `rowsOnly`: the response carries just the window rows, to merge onto the held grid. */
  readWindow?: { minOrdinal: number; limit: number; rowsOnly?: boolean };
  sessionUpdatedAt?: number;
};


export type TtsPlaybackTimeProjection = {
  segment: TtsPlaybackGridSegment | null;
  gridIndex: number;
  localTimeSec: number;
  wordIndex: number | null;
};

export function mediaTimeToDocumentTime(mediaTimeSec: number, streamBaseSec: number): number {
  const media = Number.isFinite(mediaTimeSec) ? Math.max(0, mediaTimeSec) : 0;
  const base = Number.isFinite(streamBaseSec) ? Math.max(0, streamBaseSec) : 0;
  return base + media;
}

export function documentTimeToMediaTime(documentTimeSec: number, streamBaseSec: number): number {
  const documentTime = Number.isFinite(documentTimeSec) ? Math.max(0, documentTimeSec) : 0;
  const base = Number.isFinite(streamBaseSec) ? Math.max(0, streamBaseSec) : 0;
  return Math.max(0, documentTime - base);
}

export function normalizePlaybackGrid(value: unknown): TtsPlaybackGrid {
  if (!value || typeof value !== 'object') {
    return {
      sessionId: '',
      documentId: '',
      status: 'unknown',
      startOrdinal: 0,
      generationStartOrdinal: 0,
      durationMs: 0,
      segments: [],
    };
  }
  const rec = value as Record<string, unknown>;
  const rawSegments = Array.isArray(rec.segments) ? rec.segments : [];
  const segments = rawSegments
    .map((item): TtsPlaybackGridSegment | null => {
      if (!item || typeof item !== 'object') return null;
      const row = item as Record<string, unknown>;
      const ordinal = Number(row.ordinal);
      const startMs = Number(row.startMs);
      const endMs = Number(row.endMs);
      const durationMs = Number(row.durationMs);
      if (!Number.isFinite(ordinal) || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
      if (endMs <= startMs) return null;
      return {
        ordinal: Math.floor(ordinal),
        segmentKey: typeof row.segmentKey === 'string' ? row.segmentKey : null,
        startMs: Math.max(0, Math.floor(startMs)),
        endMs: Math.max(0, Math.floor(endMs)),
        durationMs: Number.isFinite(durationMs) && durationMs > 0
          ? Math.floor(durationMs)
          : Math.max(1, Math.floor(endMs - startMs)),
        audioState: row.audioState === 'ready'
          || row.audioState === 'generating'
          || row.audioState === 'error'
          || row.audioState === 'silent-gap'
          || row.audioState === 'missing-prefix'
          ? row.audioState
          : row.generated === true ? 'ready' : 'pending',
        durationSource: row.durationSource === 'exact' || row.durationSource === 'estimated'
          ? row.durationSource
          : row.generated === true ? 'exact' : 'estimated',
        generated: row.generated === true || row.audioState === 'ready',
        estimated: row.estimated === true || row.durationSource === 'estimated',
        ...(isTtsStandaloneAudioFormat(row.audioFormat) ? { audioFormat: row.audioFormat } : {}),
        locator: row.locator && typeof row.locator === 'object'
          ? normalizeLocator(row.locator as TTSSegmentLocator)
          : null,
        alignment: row.alignment && typeof row.alignment === 'object' ? row.alignment as TTSSentenceAlignment : null,
    alignmentSource: row.alignmentSource === 'exact'
      ? row.alignmentSource
      : null,
      };
    })
    .filter((item): item is TtsPlaybackGridSegment => Boolean(item))
    .sort((a, b) => a.startMs - b.startMs || a.ordinal - b.ordinal);

  return {
    sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : '',
    documentId: typeof rec.documentId === 'string' ? rec.documentId : '',
    status: typeof rec.status === 'string' ? rec.status : 'unknown',
    ...(rec.stopReason === 'provider_retired' ? { stopReason: 'provider_retired' as const } : {}),
    startOrdinal: Number.isFinite(Number(rec.startOrdinal)) ? Math.max(0, Math.floor(Number(rec.startOrdinal))) : 0,
    generationStartOrdinal: Number.isFinite(Number(rec.generationStartOrdinal))
      ? Math.max(0, Math.floor(Number(rec.generationStartOrdinal)))
      : Number.isFinite(Number(rec.startOrdinal)) ? Math.max(0, Math.floor(Number(rec.startOrdinal))) : 0,
    durationMs: Number.isFinite(Number(rec.durationMs)) ? Math.max(0, Math.floor(Number(rec.durationMs))) : 0,
    segments,
    sessionUpdatedAt: Number(rec.sessionUpdatedAt) || 0,
    ...(rec.readWindow && typeof rec.readWindow === 'object'
      && Number.isSafeInteger((rec.readWindow as { minOrdinal?: unknown }).minOrdinal)
      && Number.isSafeInteger((rec.readWindow as { limit?: unknown }).limit)
      ? {
        readWindow: {
          minOrdinal: (rec.readWindow as { minOrdinal: number }).minOrdinal,
          limit: (rec.readWindow as { limit: number }).limit,
          ...((rec.readWindow as { rowsOnly?: unknown }).rowsOnly === true ? { rowsOnly: true } : {}),
        },
      } : {}),
  };
}

/** One canonical grid combines priority cursor reads with the complete overview.
 * Completed audio and exact alignment are monotonic within a playback run/cache
 * epoch. A late overview must not erase newer ready audio or exact timing.
 */
export function mergePlaybackGrid(
  previous: TtsPlaybackGrid | null,
  incoming: TtsPlaybackGrid,
): TtsPlaybackGrid {
  if (!previous || previous.sessionId !== incoming.sessionId) return incoming;
  // A canceled snapshot (for example after clearing audio) is authoritative.
  const authoritative = incoming.status === 'canceled';
  const older = (incoming.sessionUpdatedAt ?? 0) < (previous.sessionUpdatedAt ?? 0);
  if (authoritative && !incoming.readWindow?.rowsOnly) return incoming;
  const old = new Map(previous.segments.map((segment) => [segment.ordinal, segment]));
  // A window-only read updates its rows in place of the held grid's.
  const windowRows = incoming.readWindow?.rowsOnly
    ? new Map(incoming.segments.map((segment) => [segment.ordinal, segment]))
    : null;
  const rows = windowRows
    ? previous.segments.map((segment) => windowRows.get(segment.ordinal) ?? segment)
    : incoming.segments;
  let cursorMs = 0;
  const segments = rows.map((segment) => {
    const cached = old.get(segment.ordinal);
    // Retirement reclassifies historical errors as unavailable or intentional
    // silence. A delayed pre-retirement read must not overwrite that decision;
    // actual discovered audio still supersedes either non-generated state.
    const keepRetiredClassification = older && previous.stopReason === 'provider_retired'
      && incoming.stopReason !== 'provider_retired' && !cached?.generated && !segment.generated;
    const ready = !authoritative && cached && ((cached.generated && (!segment.generated || (cached.alignment && !segment.alignment)))
      || keepRetiredClassification) ? cached : segment;
    const merged = { ...ready, startMs: cursorMs, endMs: cursorMs + ready.durationMs };
    cursorMs = merged.endMs;
    return merged;
  });
  // A queued snapshot that started before a running/terminal response cannot
  // return the current run to its preparation state.
  const status = older || (incoming.status === 'queued' && previous.status !== 'queued')
    ? previous.status : incoming.status;
  const { readWindow, ...snapshot } = incoming;
  return { ...snapshot, ...(windowRows || !readWindow ? {} : { readWindow }), status,
    ...(older && previous.stopReason ? { stopReason: previous.stopReason } : {}),
    sessionUpdatedAt: Math.max(incoming.sessionUpdatedAt ?? 0, previous.sessionUpdatedAt ?? 0),
    durationMs: cursorMs, segments };
}

export function findPlaybackGridSegmentAtMs(
  segments: TtsPlaybackGridSegment[],
  timeMs: number,
): { segment: TtsPlaybackGridSegment; index: number } | null {
  if (segments.length === 0 || !Number.isFinite(timeMs)) return null;
  const clampedTimeMs = Math.max(0, timeMs);
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const segment = segments[mid];
    if (clampedTimeMs < segment.startMs) {
      high = mid - 1;
    } else if (clampedTimeMs >= segment.endMs) {
      low = mid + 1;
    } else {
      return { segment, index: mid };
    }
  }

  const last = segments[segments.length - 1];
  if (clampedTimeMs >= last.endMs) {
    return { segment: last, index: segments.length - 1 };
  }
  return null;
}

export function resolveWordIndexAtTime(
  alignment: TTSSentenceAlignment | null | undefined,
  localTimeSec: number,
): number | null {
  if (!alignment || !Array.isArray(alignment.words) || alignment.words.length === 0) return null;
  if (!Number.isFinite(localTimeSec)) return null;
  // Follow word starts in reading order. An older overlapping span must
  // not pull the highlight backwards after a later word has started.
  for (let i = alignment.words.length - 1; i >= 0; i -= 1) {
    if (localTimeSec >= alignment.words[i].startSec) return i;
  }
  return null;
}

export function projectPlaybackGridAtTime(
  timeline: TtsPlaybackGrid,
  currentTimeSec: number,
  options?: { wordLeadSec?: number },
): TtsPlaybackTimeProjection {
  const currentTimeMs = Number.isFinite(currentTimeSec) ? currentTimeSec * 1000 : 0;
  const match = findPlaybackGridSegmentAtMs(timeline.segments, currentTimeMs);
  if (!match) {
    return {
      segment: null,
      gridIndex: -1,
      localTimeSec: 0,
      wordIndex: null,
    };
  }

  const localTimeSec = Math.max(0, (currentTimeMs - match.segment.startMs) / 1000);
  const alignment = match.segment.alignment;
  const leadSec = Math.max(0, options?.wordLeadSec ?? 0);
  const currentWordIndex = resolveWordIndexAtTime(alignment, localTimeSec);
  let wordIndex = currentWordIndex;
  if (leadSec > 0 && alignment?.words?.length) {
    const nextIndex = (currentWordIndex ?? -1) + 1;
    const next = alignment.words[nextIndex];
    const current = currentWordIndex === null ? null : alignment.words[currentWordIndex];
    // A fixed lead can jump over an entire short word. Advance only one
    // word and never before halfway through the current audible span.
    const earliestAdvance = current && next
      ? current.startSec + Math.max(0, Math.min(current.endSec, next.startSec) - current.startSec) / 2
      : 0;
    if (next && localTimeSec >= earliestAdvance && localTimeSec + leadSec >= next.startSec) {
      wordIndex = nextIndex;
    }
  }
  return { segment: match.segment, gridIndex: match.index, localTimeSec, wordIndex };
}
