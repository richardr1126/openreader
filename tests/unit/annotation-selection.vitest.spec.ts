import { expect, test } from 'vitest';
import { mapAnnotationCharacters, rangesForHighlightInUnit, preciseSelectionInMaps, highlightUnavailableInUnit, type AnnotationCharacter } from '@/lib/client/reader/selection-range';
import { pdfFragmentCharacters, indexPdfAnnotationFragments, pdfAnnotationMaps } from '@/lib/client/pdf/annotation-maps';
import type { ParsedPdfDocument } from '@/types/parsed-pdf';
import { savedHighlightRanges } from '@/lib/client/reader/saved-highlights';
import { resolveHighlights } from '@/lib/client/reader/bookmarks';
import type { DocumentBookmark } from '@/types/bookmarks';

function textSurface(parts: string | string[]) {
  const strings = typeof parts === 'string' ? [parts] : parts;
  const text = strings.join('');
  const nodes = strings.map((data) => ({ data }) as Text);
  const index = (node: Text, offset: number) => strings.slice(0, nodes.indexOf(node)).join('').length + offset;
  function range(a = 0, b = text.length): Range {
    return { setStart: (node: Text, offset: number) => { a = index(node, offset); }, setEnd: (node: Text, offset: number) => { b = index(node, offset); },
      cloneRange: () => range(a, b), collapse: (start: boolean) => { if (start) b = a; else a = b; },
      comparePoint: (node: Text, offset: number) => index(node, offset) < a ? -1 : index(node, offset) > b ? 1 : 0,
      toString: () => text.slice(a, b) } as unknown as Range;
  }
  const doc = { createRange: () => range() };
  for (const node of nodes) Object.assign(node, { ownerDocument: doc });
  const raw: AnnotationCharacter[] = nodes.flatMap((node) => Array.from({ length: node.data.length }, (_, offset) => ({ char: node.data[offset], pos: { node, offset } })));
  return { raw, range, nodes };
}

test('the source extent excludes trailing decorations and retains a complete rewritten URL', () => {
  const a = textSurface('Alpha. ★');
  expect(mapAnnotationCharacters(a.raw, [{ key: 'a', ordinal: 0, text: 'Alpha.' }]).get(0)?.text).toBe('Alpha.');
  const b = textSurface('https://example.org/path');
  const map = mapAnnotationCharacters(b.raw, [{ key: 'url', ordinal: 1, text: '- (link to example.org) -' }]);
  expect(map.get(1)?.text).toBe('https://example.org/path');
});

test('an EPUB source offset disambiguates an omitted identical earlier passage', () => {
  const surface = textSurface('Go north. Go north.');
  const map = mapAnnotationCharacters(surface.raw, [{ key: 'later', ordinal: 4, text: 'Go north.', sourceOffset: 10 }]);
  expect(rangesForHighlightInUnit(map, { start: 4, end: 4 }).map(String)).toEqual(['Go north.']);
  expect(map.get(4)?.characters[0]?.offset).toBe(10);
});

test('a failed EPUB passage leaves a later independently anchored passage selectable', () => {
  const surface = textSurface('Alpha. Changed. Beta.');
  const map = mapAnnotationCharacters(surface.raw, [
    { key: 'a', ordinal: 0, text: 'Alpha.', sourceOffset: 0 },
    { key: 'missing', ordinal: 1, text: 'Missing.', sourceOffset: 7 },
    { key: 'b', ordinal: 2, text: 'Beta.', sourceOffset: 16 },
  ]);
  expect(highlightUnavailableInUnit(map, { start: 1, end: 1 })).toBe(true);
  expect(highlightUnavailableInUnit(map, { start: 2, end: 2 })).toBe(false);
  expect(rangesForHighlightInUnit(map, { start: 2, end: 2 }).map(String)).toEqual(['Beta.']);
  expect(preciseSelectionInMaps(surface.range(16, 21), [map])).toMatchObject({ start: 2, end: 2, startOffset: 0, endOffset: 5 });
});

test('PDF missing text-node whitespace retains parsed display offsets and exact selected words', () => {
  const surface = textSurface('AlphaBeta.');
  const map = mapAnnotationCharacters(pdfFragmentCharacters('Alpha Beta.', surface.raw), [{ key: 'a', ordinal: 0, text: 'Alpha Beta.' }]);
  const selected = preciseSelectionInMaps(surface.range(5, 9), [map]);
  expect(selected).toMatchObject({ startOffset: 6, endOffset: 10 });
  expect(rangesForHighlightInUnit(map, selected!).map(String)).toEqual(['Beta']);
});

test('a visible continuation maps into the full passage without requiring the preceding page DOM', () => {
  const surface = textSurface('runs north.');
  const raw = [...pdfFragmentCharacters('The river '), ...pdfFragmentCharacters('runs north.', surface.raw)];
  const map = mapAnnotationCharacters(raw, [{ key: 'river', ordinal: 3, text: 'The river runs north.' }]);
  const selected = preciseSelectionInMaps(surface.range(), [map]);
  expect(selected).toMatchObject({ start: 3, end: 3, startOffset: 10, endOffset: 21 });
  expect(rangesForHighlightInUnit(map, { start: 3, end: 3 }).map(String)).toEqual(['runs north.']);
  expect(highlightUnavailableInUnit(map, { start: 3, end: 3 })).toBe(false);
  expect(highlightUnavailableInUnit(map, { start: 3, end: 3, sourceTexts: [{ key: 'river', ordinal: 3, text: 'The river  runs north.' }] })).toBe(true);
});

test('saved PDF paint excludes unrelated nodes between separately owned runs', () => {
  const surface = textSurface(['Alpha', 'Sidebar', 'Beta.']);
  const owned = surface.raw.filter((entry) => entry.pos!.node !== surface.nodes[1]);
  const map = mapAnnotationCharacters(owned, [{ key: 'a', ordinal: 0, text: 'AlphaBeta.' }]);
  expect(rangesForHighlightInUnit(map, { start: 0, end: 0 }).map(String)).toEqual(['Alpha', 'Beta.']);
});

test('adjacent PDF spans remain one saved range', () => {
  const surface = textSurface(['Alpha', 'Beta.']);
  const map = mapAnnotationCharacters(surface.raw, [{ key: 'a', ordinal: 0, text: 'AlphaBeta.' }]);
  expect(rangesForHighlightInUnit(map, { start: 0, end: 0 }).map(String)).toEqual(['AlphaBeta.']);
});

test('a failed visible PDF mapping is unavailable while an unmounted fragment is not', () => {
  const surface = textSurface('Changed.');
  const candidate = { key: 'a', ordinal: 0, text: 'Original.' };
  const failed = mapAnnotationCharacters(pdfFragmentCharacters(candidate.text, surface.raw), [candidate]);
  const hidden = mapAnnotationCharacters(pdfFragmentCharacters(candidate.text), [candidate]);
  expect(highlightUnavailableInUnit(failed, { start: 0, end: 0 })).toBe(true);
  expect(highlightUnavailableInUnit(hidden, { start: 0, end: 0 })).toBe(false);
  expect(rangesForHighlightInUnit(failed, { start: 0, end: 0 })).toEqual([]);
});

test('a missing candidate and every ambiguous later candidate make overlapping highlights unavailable', () => {
  const surface = textSurface('Alpha. Beta.');
  const candidates = [{ key: 'a', ordinal: 0, text: 'Alpha.' }, { key: 'missing', ordinal: 1, text: 'Missing.' }, { key: 'b', ordinal: 2, text: 'Beta.' }];
  const map = mapAnnotationCharacters(surface.raw, candidates);
  const mark: DocumentBookmark = { id: 'saved', documentId: 'doc', segmentKey: 'a', segmentOrdinal: 0,
    endSegmentKey: 'b', endSegmentOrdinal: 2, label: null, snippet: 'Alpha. Missing. Beta.', createdAtMs: 1, updatedAtMs: 1 };
  const highlights = resolveHighlights(candidates, [mark]);
  expect(highlightUnavailableInUnit(map, { start: 2, end: 2 })).toBe(true);
  expect(savedHighlightRanges([map], highlights)).toEqual({ ranges: [], unavailable: new Set(['saved']) });
  const first = mapAnnotationCharacters(surface.raw, candidates.slice(0, 1));
  expect(savedHighlightRanges([first, map], highlights)).toEqual({ ranges: [], unavailable: new Set(['saved']) });
});

test('a PDF span belonging to one block retains characters whose font boxes extend outside its bounds', () => {
  const surface = textSurface('AlphaBeta.');
  const node = surface.raw[0].pos!.node;
  const rect = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom, width: right - left, height: bottom - top });
  Object.assign(node, { length: 10, parentElement: { getBoundingClientRect: () => rect(10, 10, 90, 20) } });
  const document = { createTreeWalker: () => { let read = false; return { nextNode: () => { if (read) return null; read = true; return node; } }; },
    createRange: () => ({ setStart() {}, setEnd() {}, getBoundingClientRect: () => rect(10, 30, 20, 40) }) };
  const page = { dataset: { pageNumber: '1' }, getBoundingClientRect: () => rect(0, 0, 200, 200) };
  const layer = { ownerDocument: document, closest: () => page };
  const container = { querySelectorAll: () => [layer] } as unknown as HTMLElement;
  const parsed = { pages: [{ pageNumber: 1, width: 200, height: 200, blocks: [{ id: 'one', text: 'Alpha Beta.',
    fragments: [{ page: 1, bbox: [0, 0, 100, 25], text: 'Alpha Beta.', readingOrder: 0 }] }] }] } as ParsedPdfDocument;
  const maps = pdfAnnotationMaps(container, indexPdfAnnotationFragments(parsed), new Map([['pdf:1:one', [{ key: 'a', ordinal: 0, text: 'Alpha Beta.' }]]]));
  expect(maps[0].get(0)?.characters.filter(Boolean)).toHaveLength(10);
});
