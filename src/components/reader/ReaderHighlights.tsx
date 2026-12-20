'use client';

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTTS } from '@/contexts/TTSContext';
import { useReaderAppearance } from '@/contexts/ReaderAppearanceContext';
import { useConfig } from '@/contexts/ConfigContext';
import { useDocumentBookmarks } from '@/hooks/useDocumentBookmarks';
import { useHighlightKeyboardControl } from '@/hooks/audio/usePlaybackKeyboardControls';
import { highlightCoverage, type ResolvedHighlight, type HighlightRange } from '@/lib/client/reader/bookmarks';
import { highlightBackground } from '@/lib/shared/reader-appearance';
import { Button } from '@/components/ui';
import { HighlighterIcon } from '@/components/icons/Icons';

/** A precise text selection resolved against the document plan. */
export type ReaderSelection = HighlightRange & {
  plan?: object;
  /** The selection's bounds in the top-level viewport. */
  rect: { left: number; top: number; right: number; bottom: number };
  /** Re-resolve the selection in the same reader surface at activation. */
  readLive: () => ReaderSelection | null;
  clear: () => void;
};

/** Where a reader sends its selection. */
export type SelectionSink = {
  /** The settled selection, which places the Highlight button. */
  report: (selection: ReaderSelection | null) => void;
  /** Adds a reader of the live selection, for a key pressed before it settles. Returns the removal. */
  addSource: (read: () => ReaderSelection | null) => () => void;
};

type ReaderHighlightsValue = {
  /** Highlights placed in the current plan, in reading order. */
  highlights: readonly ResolvedHighlight[];
  /** CSS declarations for the saved highlight paint. */
  declarations: string;
  selectionSink: SelectionSink;
  toggleCurrentSentence: () => void;
  currentHighlighted: boolean;
  canHighlightCurrent: boolean;
  unavailableIds: ReadonlySet<string>;
  reportUnavailable: (source: object, ids: Iterable<string>) => void;
};

const NO_HIGHLIGHTS: ReaderHighlightsValue = {
  highlights: [],
  declarations: '',
  selectionSink: { report: () => {}, addSource: () => () => {} },
  toggleCurrentSentence: () => {}, currentHighlighted: false, canHighlightCurrent: false,
  unavailableIds: new Set(), reportUnavailable: () => {},
};

const ReaderHighlightsContext = createContext<ReaderHighlightsValue>(NO_HIGHLIGHTS);

export function useReaderHighlights(): ReaderHighlightsValue {
  return useContext(ReaderHighlightsContext);
}

/**
 * Saved highlights for one open document. Readers paint `highlights` and
 * report the text a selection covers; this owns the Highlight button
 * over a selection and the H shortcut, which highlights the selection or, with
 * none, toggles the passage being read.
 */
export function ReaderHighlightsProvider({
  documentId,
  enabled,
  children,
}: {
  documentId: string;
  enabled: boolean;
  children: ReactNode;
}) {
  const { highlights, highlightRange, unhighlightRange } = useDocumentBookmarks(documentId);
  const { currentSentenceOrdinal, playbackSegments } = useTTS();
  const appearance = useReaderAppearance().highlights;
  const declarations = `background-color: ${highlightBackground(appearance, 'mark')};`;
  const [selection, setSelection] = useState<ReaderSelection | null>(null);
  const unavailableSources = useRef(new Map<object, string[]>());
  const [unavailableIds, setUnavailableIds] = useState<ReadonlySet<string>>(new Set());
  const reportUnavailable = useCallback((source: object, ids: Iterable<string>) => {
    const next = Array.from(ids).sort();
    if ((unavailableSources.current.get(source) ?? []).join('\n') === next.join('\n')) return;
    if (next.length) unavailableSources.current.set(source, next);
    else unavailableSources.current.delete(source);
    setUnavailableIds(new Set(Array.from(unavailableSources.current.values()).flat()));
  }, []);
  const { playbackShortcuts } = useConfig();

  const sourcesRef = useRef(new Set<() => ReaderSelection | null>());
  const selectionSink = useMemo<SelectionSink>(() => ({
    report: (next) => setSelection(next ? { ...next, plan: playbackSegments } : null),
    addSource: (read) => {
      sourcesRef.current.add(read);
      return () => sourcesRef.current.delete(read);
    },
  }), [playbackSegments]);
  // Fully covered selections offer removal; mixed selections offer both edits.
  const coveringOf = useCallback((target: HighlightRange) => highlightCoverage(playbackSegments, highlights, target), [playbackSegments, highlights]);
  const coverage = useMemo(() => selection ? coveringOf(selection) : { covered: false, overlaps: false }, [selection, coveringOf]);

  // A selection that can't be taken yet (a save in flight, or saved
  // highlights still loading) stays selected to try again.
  const apply = useCallback((target: ReaderSelection, remove: boolean) => {
    if (target.plan && target.plan !== playbackSegments) return;
    const accepted = (remove ? unhighlightRange : highlightRange)(target.start, target.end, target.startOffset, target.endOffset, target.sourceTexts);
    if (!accepted) return;
    target.clear();
    setSelection(null);
  }, [highlightRange, unhighlightRange, playbackSegments]);

  const onSelectionAction = useCallback((preview: ReaderSelection, remove: boolean) => {
    if (preview.plan !== playbackSegments || !sourcesRef.current.has(preview.readLive)) return;
    // The debounced preview positions the button, but can lag behind a drag.
    const live = preview.readLive();
    if (!live) {
      setSelection(null);
      return;
    }
    const liveCoverage = coveringOf(live);
    if (remove ? !liveCoverage.overlaps : liveCoverage.covered) return;
    apply(live, remove);
  }, [apply, coveringOf, playbackSegments]);

  const toggleCurrentSentence = useCallback(() => {
    if (currentSentenceOrdinal === null) return;
    if (coveringOf({ start: currentSentenceOrdinal, end: currentSentenceOrdinal }).covered) {
      unhighlightRange(currentSentenceOrdinal, currentSentenceOrdinal);
    } else {
      highlightRange(currentSentenceOrdinal, currentSentenceOrdinal);
    }
  }, [currentSentenceOrdinal, highlightRange, coveringOf, unhighlightRange]);

  // The live selection, not the settled one: H can come before it settles.
  const onHighlightKey = useCallback(() => {
    for (const read of sourcesRef.current) {
      const live = read();
      if (live) return apply(live, coveringOf(live).covered);
    }
    toggleCurrentSentence();
  }, [apply, coveringOf, toggleCurrentSentence]);

  useHighlightKeyboardControl({
    enabled: enabled && playbackShortcuts,
    onHighlight: onHighlightKey,
  });

  const currentHighlighted = useMemo(() => currentSentenceOrdinal !== null && coveringOf({ start: currentSentenceOrdinal, end: currentSentenceOrdinal }).covered,
    [currentSentenceOrdinal, coveringOf]);
  const value = useMemo(
    () => (enabled ? { highlights, declarations, selectionSink, toggleCurrentSentence, currentHighlighted, canHighlightCurrent: currentSentenceOrdinal !== null, unavailableIds, reportUnavailable } : NO_HIGHLIGHTS),
    [declarations, enabled, highlights, selectionSink, toggleCurrentSentence, currentHighlighted, currentSentenceOrdinal, unavailableIds, reportUnavailable],
  );

  return (
    <ReaderHighlightsContext.Provider value={value}>
      {children}
      {enabled && selection?.plan === playbackSegments ? (
        <SelectionAction selection={selection} coverage={coverage} onActivate={(remove) => onSelectionAction(selection, remove)} />
      ) : null}
    </ReaderHighlightsContext.Provider>
  );
}

function SelectionAction({
  selection,
  coverage,
  onActivate,
}: {
  selection: ReaderSelection;
  coverage: { covered: boolean; overlaps: boolean };
  onActivate: (remove: boolean) => void;
}) {
  const { rect } = selection;
  // Above the selection, or below it when it reaches the top of the viewport.
  const above = rect.top > 48;
  const left = Math.min(Math.max((rect.left + rect.right) / 2, 72), window.innerWidth - 72);
  return (
    <div
      className="fixed z-40"
      style={{ left, top: above ? rect.top - 8 : rect.bottom + 8, transform: `translate(-50%, ${above ? '-100%' : '0'})` }}
    >
      {!coverage.covered ? <Button
        size="sm"
        variant="secondary"
        className="gap-1.5 shadow-md"
        // Keep the selection: a press here must not collapse it first.
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => onActivate(false)}
      >
        <HighlighterIcon aria-hidden="true" className="h-3.5 w-3.5" />
        Highlight
      </Button> : null}
      {coverage.overlaps ? <Button size="sm" variant="secondary" className="gap-1.5 shadow-md" onPointerDown={(event) => event.preventDefault()} onClick={() => onActivate(true)}>
        <HighlighterIcon aria-hidden="true" className="h-3.5 w-3.5" />Remove highlighting
      </Button> : null}
    </div>
  );
}

/**
 * Report the selection in `doc` to `sink` through `resolve`, which maps it to
 * precise plan ranges or null. `offset` moves a frame document's rects into the
 * top viewport. Returns the unbind.
 */
export function bindSelectionReporting(
  doc: Document,
  resolve: (range: Range) => HighlightRange | null,
  sink: SelectionSink,
  offset?: () => { x: number; y: number },
): () => void {
  const view = doc.defaultView;
  if (!view) return () => {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  let reported = false;
  const read = (): ReaderSelection | null => {
    const selection = doc.getSelection();
    const range = selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.toString().trim()
      ? selection.getRangeAt(0)
      : null;
    const ordinals = range ? resolve(range) : null;
    if (!range || !ordinals) return null;
    const bounds = range.getBoundingClientRect();
    const { x, y } = offset?.() ?? { x: 0, y: 0 };
    return {
      ...ordinals,
      rect: { left: bounds.left + x, top: bounds.top + y, right: bounds.right + x, bottom: bounds.bottom + y },
      readLive: read,
      clear: () => selection?.removeAllRanges(),
    };
  };
  const report = sink.report;
  const update = () => {
    timer = null;
    const next = read();
    if (next || reported) report(next);
    reported = next !== null;
  };
  const removeSource = sink.addSource(read);
  // Settle while a selection is dragged or scrolled rather than chase it.
  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(update, 120);
  };
  doc.addEventListener('selectionchange', schedule);
  doc.addEventListener('pointerup', schedule);
  doc.addEventListener('scroll', schedule, true);
  view.addEventListener('resize', schedule);
  // The ready reader replaces its disabled selection sink after paint. A
  // selection made during that handoff must still offer its action even if
  // its selectionchange event preceded this binding.
  schedule();
  return () => {
    if (timer !== null) clearTimeout(timer);
    removeSource();
    doc.removeEventListener('selectionchange', schedule);
    doc.removeEventListener('pointerup', schedule);
    doc.removeEventListener('scroll', schedule, true);
    view.removeEventListener('resize', schedule);
    if (reported) report(null);
  };
}
