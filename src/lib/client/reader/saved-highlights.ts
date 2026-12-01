'use client';

import { paintRangeHighlights } from '@/lib/client/highlight-range-painter';
import { type SeekCandidate } from '@/lib/client/reader/segment-hit';
import { rangesForHighlightInUnit, mapAnnotationUnit, highlightUnavailableInUnit, type AnnotationUnitMap } from '@/lib/client/reader/selection-range';
import type { ResolvedHighlight } from '@/lib/client/reader/bookmarks';

/** The highlight name every reader paints saved highlights under. */
export const SAVED_HIGHLIGHT = 'openreader-saved-highlight';

/** A rendered unit (an HTML block, a PDF block's spans, an EPUB sentence) and its plan sentences. */
export type HighlightUnit = {
  roots: readonly Node[];
  candidates: readonly SeekCandidate[];
};

/** A failed visible fragment makes the entire saved mark unavailable in this
 * document, including any earlier fragment that mapped successfully. */
export function savedHighlightRanges(maps: Iterable<AnnotationUnitMap>, highlights: readonly ResolvedHighlight[]) {
  const units = Array.from(maps);
  const ranges: Range[] = [];
  const unavailable = new Set<string>();
  for (const entry of highlights) {
    if (units.some((map) => highlightUnavailableInUnit(map, entry))) {
      unavailable.add(entry.highlight.id);
      continue;
    }
    for (const map of units) ranges.push(...rangesForHighlightInUnit(map, { ...entry,
      startOffset: entry.highlight.startOffset ?? undefined, endOffset: entry.highlight.endOffset ?? undefined }));
  }
  return { ranges, unavailable };
}

/**
 * Paint saved highlights in `doc` across the given rendered units, below the
 * narration layers, replacing what was painted there before.
 */
export function paintSavedHighlights(
  doc: Document,
  units: Iterable<HighlightUnit>,
  highlights: readonly ResolvedHighlight[],
  declarations: string,
  language?: string,
): Set<string> {
  void language;
  const maps: AnnotationUnitMap[] = [];
  if (highlights.length > 0) {
    for (const unit of units) {
      const { candidates } = unit;
      if (candidates.length === 0 || unit.roots.length === 0) continue;
      const first = candidates[0].ordinal;
      const last = candidates[candidates.length - 1].ordinal;
      const overlapping = highlights.filter((entry) => entry.start <= last && entry.end >= first);
      if (!overlapping.length) continue;
      maps.push(mapAnnotationUnit(unit.roots, candidates));
    }
  }
  const { ranges, unavailable } = savedHighlightRanges(maps, highlights);
  paintRangeHighlights(doc, SAVED_HIGHLIGHT, ranges, declarations, 1);
  return unavailable;
}
