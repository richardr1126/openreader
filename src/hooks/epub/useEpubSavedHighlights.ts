'use client';

import { useEffect, useMemo, type RefObject } from 'react';
import { useTTS } from '@/contexts/TTSContext';
import { useLatestRef } from '@/hooks/useLatestRef';
import { paintRangeHighlights } from '@/lib/client/highlight-range-painter';
import type { EpubRenderedTextMap } from '@/lib/client/epub/epub-rendered-text-maps';
import { indexEpubSegmentSpans } from '@/lib/client/epub/epub-segment-hit';
import { SAVED_HIGHLIGHT } from '@/lib/client/reader/saved-highlights';
import { mapAnnotationUnit, preciseSelectionInMaps, rangeForHighlightInUnit, highlightSourceMismatch, type AnnotationUnitMap } from '@/lib/client/reader/selection-range';
import { bindSelectionReporting, useReaderHighlights } from '@/components/reader/ReaderHighlights';

/** Reuse the committed section documents and plan ownership. Annotation maps
 * retain source characters that the narration maps intentionally normalize. */
export function useEpubSavedHighlights({
  renderedTextMapsRef, renderedTextRevision,
}: { renderedTextMapsRef: RefObject<EpubRenderedTextMap[]>; renderedTextRevision: number }) {
  const { playbackSegments } = useTTS();
  const { highlights, declarations, selectionSink, reportUnavailable } = useReaderHighlights();
  const spansBySpine = useMemo(() => indexEpubSegmentSpans(playbackSegments), [playbackSegments]);
  const state = useLatestRef({ spansBySpine, segments: new Map(playbackSegments.map((segment) => [segment.ordinal, segment])) });
  const mapsFor = (doc: Document): AnnotationUnitMap[] => (renderedTextMapsRef.current ?? [])
    .filter((map) => map.content.document === doc && doc.body)
    .map((map) => mapAnnotationUnit([doc.body], (state.current.spansBySpine.get(map.spineIndex) ?? [])
      .flatMap((span) => {
        const segment = state.current.segments.get(span.ordinal);
        return segment ? [{ key: segment.key, ordinal: segment.ordinal, text: segment.text, sourceOffset: span.start }] : [];
      })));
  const mapsForRef = useLatestRef(mapsFor);

  useEffect(() => {
    const documents = new Set((renderedTextMapsRef.current ?? []).map((map) => map.content.document));
    for (const doc of documents) {
      const ranges: Range[] = [];
      const unavailable = new Set<string>();
      for (const map of mapsForRef.current(doc)) {
        for (const entry of highlights) {
          if (highlightSourceMismatch(map, entry)) unavailable.add(entry.highlight.id);
          const range = rangeForHighlightInUnit(map, { ...entry,
            startOffset: entry.highlight.startOffset ?? undefined, endOffset: entry.highlight.endOffset ?? undefined });
          if (range) ranges.push(range);
        }
      }
      paintRangeHighlights(doc, SAVED_HIGHLIGHT, ranges, declarations, 1);
      reportUnavailable(doc, unavailable);
    }
    return () => { for (const doc of documents) reportUnavailable(doc, []); };
  }, [declarations, highlights, mapsForRef, renderedTextMapsRef, renderedTextRevision, spansBySpine, reportUnavailable]);

  useEffect(() => {
    const documents = new Set((renderedTextMapsRef.current ?? []).map((map) => map.content.document));
    const unbinders = Array.from(documents, (doc) => bindSelectionReporting(doc,
      (range) => preciseSelectionInMaps(range, mapsForRef.current(doc)), selectionSink,
      () => {
        const frame = doc.defaultView?.frameElement?.getBoundingClientRect();
        return { x: frame?.left ?? 0, y: frame?.top ?? 0 };
      }));
    return () => unbinders.forEach((unbind) => unbind());
  }, [mapsForRef, renderedTextMapsRef, renderedTextRevision, selectionSink]);
}
