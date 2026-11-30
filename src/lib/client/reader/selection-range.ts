import { normalizeMappedChars } from '@/lib/client/highlight-char-map';
import type { HighlightSourceText } from '@/types/bookmarks';
import type { SeekCandidate } from './segment-hit';
import type { HighlightRange } from './bookmarks';

export type AnnotationPosition = { node: Text; offset: number };
export type AnnotationCharacter = { char: string; pos: AnnotationPosition | null };
export type AnnotationUnitMap = Map<number, { candidate: SeekCandidate; text: string; characters: (AnnotationPosition | null)[] }>;

/** Build once per rendered unit, retaining the original characters even when
 * speech normalizes a URL, removes a bullet or joins a line-break hyphen. */
export function mapAnnotationUnit(roots: readonly Node[], candidates: readonly SeekCandidate[]): AnnotationUnitMap {
  const raw: AnnotationCharacter[] = [];
  for (const root of roots) {
    const doc = root.ownerDocument!;
    const walker = doc.createTreeWalker(root, 4);
    let node = walker.nextNode() as Text | null;
    while (node) {
      if (!node.parentElement?.closest('script,style')) {
        for (let offset = 0; offset < node.length; offset += 1) raw.push({ char: node.data[offset], pos: { node, offset } });
      }
      node = walker.nextNode() as Text | null;
    }
  }
  return mapAnnotationCharacters(raw, candidates);
}

export function mapAnnotationCharacters(raw: readonly AnnotationCharacter[], candidates: readonly SeekCandidate[]): AnnotationUnitMap {
  const normalized = normalizeMappedChars(raw.map((entry, index) => ({ char: entry.char, pos: index, endPos: index + 1 })))
    .map((entry, coordinate) => ({ ...entry, coordinate })).filter((entry) => !/\s/u.test(entry.char));
  const searchable = normalized.map((entry) => entry.char).join('');
  const mapped: AnnotationUnitMap = new Map();
  let cursor = 0;
  for (const candidate of candidates) {
    const wanted = normalizeMappedChars(Array.from({ length: candidate.text.length }, (_, i) => ({ char: candidate.text[i], pos: i })))
      .map((entry) => entry.char).join('').replace(/\s/gu, '');
    const start = candidate.sourceOffset === undefined ? searchable.indexOf(wanted, cursor)
      : normalized.findIndex((entry) => entry.coordinate === candidate.sourceOffset);
    // A missing preceding sentence makes repeated text ambiguous. Do not
    // jump ahead and save an annotation on another occurrence.
    if (start < 0 || !wanted || searchable.slice(start, start + wanted.length) !== wanted) break;
    cursor = start + wanted.length;
    let a = normalized[start].pos;
    let b = normalized[cursor - 1].endPos!;
    while (a < b && /\s/u.test(raw[a].char)) a += 1;
    while (b > a && /\s/u.test(raw[b - 1].char)) b -= 1;
    const selected = raw.slice(a, b);
    mapped.set(candidate.ordinal, { candidate, text: selected.map((entry) => entry.char).join(''), characters: selected.map((entry) => entry.pos) });
  }
  return mapped;
}

export function rangeForHighlightInUnit(map: AnnotationUnitMap, entry: HighlightRange): Range | null {
  const covered = Array.from(map.values()).filter(({ candidate }) => candidate.ordinal >= entry.start && candidate.ordinal <= entry.end);
  const first = covered[0], last = covered.at(-1);
  if (!first || !last) return null;
  // Source context disambiguates transformed text and guards against a later
  // parser changing the displayed characters while leaving audio unchanged.
  for (const unit of covered) {
    const expected = entry.sourceTexts?.find((source) => source.key === unit.candidate.key && source.ordinal === unit.candidate.ordinal);
    if (expected && expected.text !== unit.text) return null;
  }
  const a = first.candidate.ordinal === entry.start ? entry.startOffset ?? 0 : 0;
  const b = last.candidate.ordinal === entry.end ? entry.endOffset ?? last.text.length : last.text.length;
  const visible = covered.flatMap((unit) => unit.characters.flatMap((position, offset) => position
    && (unit !== first || offset >= a) && (unit !== last || offset < b) ? [position] : []));
  const left = visible[0], right = visible.at(-1);
  if (!left || !right) return null;
  const range = left.node.ownerDocument.createRange();
  range.setStart(left.node, left.offset);
  range.setEnd(right.node, right.offset + 1);
  return range;
}

export function highlightSourceMismatch(map: AnnotationUnitMap, entry: HighlightRange): boolean {
  return Array.from(map.values()).some((unit) => unit.candidate.ordinal >= entry.start && unit.candidate.ordinal <= entry.end
    && unit.characters.some(Boolean) && entry.sourceTexts?.some((source) => source.key === unit.candidate.key
      && source.ordinal === unit.candidate.ordinal && source.text !== unit.text));
}

export function preciseSelectionInMaps(range: Range, maps: Iterable<AnnotationUnitMap>): HighlightRange | null {
  const hits: { ordinal: number; first: number; last: number }[] = [];
  const sourceTexts: HighlightSourceText[] = [];
  const selectionStart = range.cloneRange(); selectionStart.collapse(true);
  const selectionEnd = range.cloneRange(); selectionEnd.collapse(false);
  for (const map of maps) {
    for (const { candidate, characters, text } of map.values()) {
      let first = -1, last = -1;
      for (let offset = 0; offset < characters.length; offset += 1) {
        const point = characters[offset];
        if (!point) continue;
        if (selectionStart.comparePoint(point.node, point.offset + 1) > 0 && selectionEnd.comparePoint(point.node, point.offset) < 0) {
          if (first < 0) first = offset;
          last = offset + 1;
        }
      }
      while (first >= 0 && first < last && /\s/u.test(text[first])) first += 1;
      while (last > first && /\s/u.test(text[last - 1])) last -= 1;
      if (first >= 0 && last > first) {
        hits.push({ ordinal: candidate.ordinal, first, last });
        if (candidate.key) sourceTexts.push({ key: candidate.key, ordinal: candidate.ordinal, text });
      }
    }
  }
  hits.sort((a, b) => a.ordinal - b.ordinal);
  const first = hits[0], last = hits.at(-1);
  return first && last ? { start: first.ordinal, end: last.ordinal, startOffset: first.first, endOffset: last.last, sourceTexts } : null;
}

export function preciseSelectionInUnits<Unit>(range: Range, units: readonly Unit[], rootsFor: (unit: Unit) => readonly Node[], candidatesFor: (unit: Unit) => readonly SeekCandidate[]): HighlightRange | null {
  return preciseSelectionInMaps(range, units.filter((unit) => rootsFor(unit).some((root) => range.intersectsNode(root)))
    .map((unit) => mapAnnotationUnit(rootsFor(unit), candidatesFor(unit))));
}
