import { normalizeMappedChars } from '@/lib/client/highlight-char-map';
import { type SeekCandidate } from './segment-hit';
import type { HighlightRange } from './bookmarks';

type Position = { node: Text; offset: number };

/** Match characters, never proportions: saved annotations must not drift onto nearby text. */
export function sentenceCharacters(roots: readonly Node[], candidate: SeekCandidate, candidates: readonly SeekCandidate[], language?: string): Position[] | null {
  void language;
  const raw: { char: string; pos: Position }[] = [];
  for (const root of roots) {
    const doc = root.ownerDocument!;
    const walker = doc.createTreeWalker(root, 4);
    let node = walker.nextNode() as Text | null;
    while (node) {
      for (let offset = 0; offset < node.length; offset += 1) raw.push({ char: node.data[offset], pos: { node, offset } });
      node = walker.nextNode() as Text | null;
    }
  }
  const dense = (chars: typeof raw) => chars.filter((entry) => !/\s/u.test(entry.char));
  let mapped: typeof raw | null = null;
  for (const source of [dense(raw), dense(normalizeMappedChars(raw))]) {
    const text = source.map((entry) => entry.char).join('');
    let cursor = 0;
    for (const segment of candidates) {
      const wanted = segment.text.replace(/\s/gu, '');
      const start = text.indexOf(wanted, cursor);
      if (start < 0) break;
      cursor = start + wanted.length;
      if (segment.ordinal === candidate.ordinal) { mapped = source.slice(start, cursor); break; }
    }
    if (mapped) break;
  }
  if (!mapped || mapped.length === 0) return null;
  let index = 0;
  return Array.from({ length: candidate.text.length }, (_, offset) => {
    if (/\s/u.test(candidate.text[offset])) return mapped[Math.min(index, mapped.length - 1)].pos;
    return mapped[index++].pos;
  });
}

export function rangeForHighlightInUnit(roots: readonly Node[], candidates: readonly SeekCandidate[], entry: HighlightRange, language?: string): Range | null {
  const covered = candidates.filter((candidate) => candidate.ordinal >= entry.start && candidate.ordinal <= entry.end);
  const first = covered[0], last = covered.at(-1);
  if (!first || !last) return null;
  const start = sentenceCharacters(roots, first, candidates, language);
  const end = first === last ? start : sentenceCharacters(roots, last, candidates, language);
  const a = first.ordinal === entry.start ? entry.startOffset ?? 0 : 0;
  const b = last.ordinal === entry.end ? entry.endOffset ?? last.text.length : last.text.length;
  const left = start?.[a], right = end?.[b - 1];
  if (!left || !right) return null;
  const range = left.node.ownerDocument.createRange();
  range.setStart(left.node, left.offset);
  range.setEnd(right.node, right.offset + 1);
  return range;
}

export function preciseSelectionInUnits<Unit>(range: Range, units: readonly Unit[], rootsFor: (unit: Unit) => readonly Node[], candidatesFor: (unit: Unit) => readonly SeekCandidate[], language?: string): HighlightRange | null {
  const hits: { ordinal: number; first: number; last: number }[] = [];
  const selectionStart = range.cloneRange(); selectionStart.collapse(true);
  const selectionEnd = range.cloneRange(); selectionEnd.collapse(false);
  for (const unit of units) {
    const roots = rootsFor(unit);
    if (!roots.some((root) => range.intersectsNode(root))) continue;
    const candidates = candidatesFor(unit);
    for (const candidate of candidates) {
      const characters = sentenceCharacters(roots, candidate, candidates, language);
      if (!characters) continue;
      let first = -1, last = -1;
      for (let offset = 0; offset < characters.length; offset += 1) {
        const point = characters[offset];
        if (selectionStart.comparePoint(point.node, point.offset + 1) > 0 && selectionEnd.comparePoint(point.node, point.offset) < 0) {
          if (first < 0) first = offset;
          last = offset + 1;
        }
      }
      while (first >= 0 && first < last && /\s/u.test(candidate.text[first])) first += 1;
      while (last > first && /\s/u.test(candidate.text[last - 1])) last -= 1;
      if (first >= 0 && last > first) hits.push({ ordinal: candidate.ordinal, first, last });
    }
  }
  hits.sort((a, b) => a.ordinal - b.ordinal);
  const first = hits[0], last = hits.at(-1);
  return first && last ? { start: first.ordinal, end: last.ordinal, startOffset: first.first, endOffset: last.last } : null;
}
