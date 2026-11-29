import { describe, expect, test } from 'vitest';
import type { CanonicalTtsSegment } from '@openreader/tts/segment-plan';
import type { TTSSegmentLocator } from '@openreader/tts/types';
import {
  bookmarkInputForSegment,
  findBookmarkForSegment,
  formatBookmarkAge,
  highlightInputForSegments,
  highlightsToMarkdown,
  highlightText,
  mergeHighlightRange,
  resolveHighlights,
  editHighlightRanges,
  highlightCoverage,
  truncateBookmarkSnippet,
} from '@/lib/client/reader/bookmarks';
import type { DocumentBookmark } from '@/types/bookmarks';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

function segment(ordinal: number, locator: TTSSegmentLocator | null, text = `Sentence ${ordinal}.`): CanonicalTtsSegment {
  return {
    key: `key-${ordinal}`,
    ordinal,
    text,
    ownerSourceKey: `source-${ordinal}`,
    ownerLocator: locator,
    startAnchor: { sourceKey: `source-${ordinal}`, offset: 0 },
    endAnchor: { sourceKey: `source-${ordinal}`, offset: text.length },
    spansSourceBoundary: false,
  };
}

function bookmark(overrides: Partial<DocumentBookmark>): DocumentBookmark {
  return {
    id: ID,
    documentId: 'doc',
    label: null,
    snippet: 'snippet',
    segmentKey: 'key-0',
    segmentOrdinal: 0,
    endSegmentKey: null,
    endSegmentOrdinal: null,
    createdAtMs: 0,
    updatedAtMs: 0,
    ...overrides,
  };
}

const pdfPlan = [
  segment(0, { readerType: 'pdf', page: 1 }),
  segment(1, { readerType: 'pdf', page: 1 }),
  segment(2, { readerType: 'pdf', page: 2 }),
  segment(3, { readerType: 'pdf', page: 3 }),
];

describe('bookmarkInputForSegment', () => {
  test('positions a sentence by its plan key and ordinal for every reader type', () => {
    expect(bookmarkInputForSegment({ segment: pdfPlan[2], id: ID })).toEqual({
      id: ID,
      segmentKey: 'key-2',
      segmentOrdinal: 2,
      snippet: 'Sentence 2.',
    });
    // No page, block or spine locator is needed: those are derived views.
    expect(bookmarkInputForSegment({ segment: segment(9, null), id: ID }))
      .toMatchObject({ segmentKey: 'key-9', segmentOrdinal: 9 });
  });

  test('collapses and truncates a long sentence for the snippet', () => {
    const long = `${'word '.repeat(80)}end`;
    const snippet = truncateBookmarkSnippet(long, 20);
    expect(snippet).toHaveLength(20);
    expect(snippet.endsWith('…')).toBe(true);
    expect(truncateBookmarkSnippet('  a \n b  ')).toBe('a b');
  });
});

describe('findBookmarkForSegment', () => {
  test('matches by content key, not by a reused ordinal', () => {
    const marked = bookmark({ id: 'k', segmentKey: 'key-1', segmentOrdinal: 7 });
    expect(findBookmarkForSegment([marked], pdfPlan[1])?.id).toBe('k');
    expect(findBookmarkForSegment([marked], segment(7, null))).toBeNull();
    expect(findBookmarkForSegment([marked], null)).toBeNull();
  });
});

describe('formatBookmarkAge', () => {
  const now = Date.UTC(2026, 9, 7, 12);
  test('describes recent and older bookmarks', () => {
    expect(formatBookmarkAge(now - 10_000, now, 'en')).toBe('just now');
    expect(formatBookmarkAge(now - 5 * 60_000, now, 'en')).toBe('5 minutes ago');
    expect(formatBookmarkAge(now - 86_400_000, now, 'en')).toBe('yesterday');
    expect(formatBookmarkAge(now - 15 * 86_400_000, now, 'en')).toBe('2 weeks ago');
    expect(formatBookmarkAge(now + 60_000, now, 'en')).toBe('just now');
  });
});

describe('highlights', () => {
  const plan = [0, 1, 2, 3, 4].map((ordinal) => segment(ordinal, null, `Sentence  ${ordinal}.`));
  const highlight = (id: string, start: number, end: number, extra: Partial<DocumentBookmark> = {}) => bookmark({
    id,
    segmentKey: `key-${start}`,
    segmentOrdinal: start,
    endSegmentKey: `key-${end}`,
    endSegmentOrdinal: end,
    ...extra,
  });

  test('removing the middle of a passage retains both sides and their metadata', () => {
    const original = highlight('a', 0, 2, { label: 'Keep me', createdAtMs: 123 });
    const edit = editHighlightRanges(plan, [original], { start: 1, end: 1, startOffset: 3, endOffset: 7 }, 'remove')!;
    expect(edit.expected).toEqual([original]);
    expect(edit.replacements).toHaveLength(2);
    expect(edit.replacements.map((row) => [row.segmentOrdinal, row.startOffset, row.endSegmentOrdinal, row.endOffset])).toEqual([
      [0, 0, 1, 3], [1, 7, 2, plan[2].text.length],
    ]);
    expect(edit.replacements.every((row) => row.sourceId === 'a' && row.label === 'Keep me')).toBe(true);
  });

  test('trims only the selected edge and leaves unrelated marks unchanged', () => {
    const original = highlight('a', 0, 0);
    const other = highlight('b', 3, 3);
    const edit = editHighlightRanges(plan, [original, other], { start: 0, end: 0, startOffset: 0, endOffset: 4 }, 'remove')!;
    expect(edit.replacements).toHaveLength(2);
    expect(edit.replacements.find((row) => row.sourceId === 'a')?.startOffset).toBe(4);
    expect(edit.replacements.find((row) => row.id === 'b')?.endSegmentOrdinal).toBe(3);
  });

  test('merges only overlapping text and copies the exact saved substring', () => {
    const rows = [highlight('a', 0, 0, { startOffset: 0, endOffset: 4 })];
    const edit = editHighlightRanges(plan, rows, { start: 0, end: 0, startOffset: 3, endOffset: 8 }, 'add')!;
    expect(edit.replacements).toHaveLength(1);
    expect(edit.replacements[0]).toMatchObject({ startOffset: 0, endOffset: 8 });
    expect(highlightText(plan, { start: 0, end: 0, startOffset: 0, endOffset: 8 })).toBe('Sentence');
    expect(highlightCoverage(plan, resolveHighlights(plan, rows), { start: 0, end: 0 })).toEqual({ covered: false, overlaps: true });
  });

  test('builds an ordered create body from either selection direction', () => {
    expect(highlightInputForSegments({ start: plan[3], end: plan[1], id: ID })).toEqual({
      id: ID,
      segmentKey: 'key-1',
      segmentOrdinal: 1,
      endSegmentKey: 'key-3',
      endSegmentOrdinal: 3,
      snippet: 'Sentence 1.',
    });
  });

  test('resolves highlights by key in reading order and skips bookmarks', () => {
    const moved = highlight('b', 3, 4, { segmentOrdinal: 0, endSegmentOrdinal: 1 });
    const resolved = resolveHighlights(plan, [moved, bookmark({ id: 'mark' }), highlight('a', 0, 1)]);
    expect(resolved.map(({ highlight: row, start, end }) => [row.id, start, end])).toEqual([['a', 0, 1], ['b', 3, 4]]);
    expect(findBookmarkForSegment([highlight('a', 0, 1)], plan[0])).toBeNull();
  });

  test('merges through chained overlaps and keeps their labels', () => {
    const resolved = resolveHighlights(plan, [
      highlight('a', 1, 2, { label: 'First' }),
      highlight('b', 2, 3, { label: 'Second' }),
      highlight('c', 4, 4),
    ]);
    const merged = mergeHighlightRange(resolved, 0, 1);
    expect([merged.start, merged.end, merged.label]).toEqual([0, 3, 'First\nSecond']);
    expect(merged.absorbed.map(({ highlight: row }) => row.id)).toEqual(['a', 'b']);
    expect(mergeHighlightRange(resolved, 4, 4).label).toBeNull();
  });

  test('joins the full text and exports Markdown quotes', () => {
    const resolved = resolveHighlights(plan, [highlight('a', 1, 2, { label: 'Note' }), highlight('b', 4, 4)]);
    expect(highlightText(plan, resolved[0])).toBe('Sentence 1. Sentence 2.');
    expect(highlightsToMarkdown('Book', plan, resolved)).toBe(
      '# Book\n\n> Sentence 1. Sentence 2.\n\nNote\n\n> Sentence 4.\n',
    );
  });
});
