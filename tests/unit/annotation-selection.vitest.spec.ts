import { expect, test } from 'vitest';
import { mapAnnotationCharacters, rangeForHighlightInUnit, preciseSelectionInMaps, highlightSourceMismatch, type AnnotationCharacter } from '@/lib/client/reader/selection-range';
import { pdfFragmentCharacters, indexPdfAnnotationFragments, pdfAnnotationMaps } from '@/lib/client/pdf/annotation-maps';
import type { ParsedPdfDocument } from '@/types/parsed-pdf';

function textSurface(text: string) {
  const node = { data: text } as Text;
  function range(a = 0, b = text.length): Range {
    return { setStart: (_: Text, offset: number) => { a = offset; }, setEnd: (_: Text, offset: number) => { b = offset; },
      cloneRange: () => range(a, b), collapse: (start: boolean) => { if (start) b = a; else a = b; },
      comparePoint: (_: Text, offset: number) => offset < a ? -1 : offset > b ? 1 : 0,
      toString: () => text.slice(a, b) } as unknown as Range;
  }
  Object.assign(node, { ownerDocument: { createRange: () => range() } });
  const raw: AnnotationCharacter[] = Array.from({ length: text.length }, (_, offset) => ({ char: text[offset], pos: { node, offset } }));
  return { raw, range };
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
  expect(rangeForHighlightInUnit(map, { start: 4, end: 4 })?.toString()).toBe('Go north.');
  expect(map.get(4)?.characters[0]?.offset).toBe(10);
});

test('PDF missing text-node whitespace retains parsed display offsets and exact selected words', () => {
  const surface = textSurface('AlphaBeta.');
  const map = mapAnnotationCharacters(pdfFragmentCharacters('Alpha Beta.', surface.raw), [{ key: 'a', ordinal: 0, text: 'Alpha Beta.' }]);
  const selected = preciseSelectionInMaps(surface.range(5, 9), [map]);
  expect(selected).toMatchObject({ startOffset: 6, endOffset: 10 });
  expect(rangeForHighlightInUnit(map, selected!)?.toString()).toBe('Beta');
});

test('a visible continuation maps into the full passage without requiring the preceding page DOM', () => {
  const surface = textSurface('runs north.');
  const raw = [...pdfFragmentCharacters('The river '), ...pdfFragmentCharacters('runs north.', surface.raw)];
  const map = mapAnnotationCharacters(raw, [{ key: 'river', ordinal: 3, text: 'The river runs north.' }]);
  const selected = preciseSelectionInMaps(surface.range(), [map]);
  expect(selected).toMatchObject({ start: 3, end: 3, startOffset: 10, endOffset: 21 });
  expect(rangeForHighlightInUnit(map, { start: 3, end: 3 })?.toString()).toBe('runs north.');
  expect(highlightSourceMismatch(map, { start: 3, end: 3, sourceTexts: [{ key: 'river', ordinal: 3, text: 'The river  runs north.' }] })).toBe(true);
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
