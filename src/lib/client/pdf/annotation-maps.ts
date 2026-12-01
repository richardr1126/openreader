import type { ParsedPdfDocument, ParsedPdfBlock } from '@/types/parsed-pdf';
import type { SeekCandidate } from '@/lib/client/reader/segment-hit';
import { mapAnnotationCharacters, type AnnotationCharacter, type AnnotationUnitMap } from '@/lib/client/reader/selection-range';

type Fragment = { key: string; block: ParsedPdfBlock; index: number; pageWidth: number; pageHeight: number };

/** Include continuation pages, whose block is owned by its first page. */
export function indexPdfAnnotationFragments(parsed: ParsedPdfDocument) {
  const pages = new Map(parsed.pages.map((page) => [page.pageNumber, page]));
  const index = new Map<number, Fragment[]>();
  for (const page of parsed.pages) for (const block of page.blocks) {
    block.fragments.forEach((fragment, part) => {
      const size = pages.get(fragment.page);
      if (!size) return;
      const entries = index.get(fragment.page) ?? [];
      entries.push({ key: `pdf:${page.pageNumber}:${block.id}`, block, index: part, pageWidth: size.width, pageHeight: size.height });
      index.set(fragment.page, entries);
    });
  }
  return index;
}

/** PDF.js need not emit a text-node space between two spans. Keep offsets in
 * the parsed display text, mapping its letters to exact DOM characters. */
export function pdfFragmentCharacters(text: string, visible?: readonly AnnotationCharacter[]): AnnotationCharacter[] {
  const letters = visible?.filter((entry) => !/\s/u.test(entry.char));
  const wanted = text.replace(/\s/gu, '');
  const matches = letters?.map((entry) => entry.char).join('') === wanted;
  let cursor = 0;
  return Array.from({ length: text.length }, (_, offset) => ({ char: text[offset],
    pos: /\s/u.test(text[offset]) ? null : matches ? letters![cursor++].pos : null,
    unavailable: visible !== undefined && !matches }));
}

export function pdfAnnotationMaps(container: HTMLElement, index: ReturnType<typeof indexPdfAnnotationFragments>, candidates: ReadonlyMap<string, SeekCandidate[]>): AnnotationUnitMap[] {
  const blocks = new Map<string, ParsedPdfBlock>();
  const visible = new Map<string, Map<number, AnnotationCharacter[]>>();
  for (const layer of container.querySelectorAll<HTMLElement>('.react-pdf__Page__textContent')) {
    const page = layer.closest<HTMLElement>('.react-pdf__Page');
    if (!page) continue;
    const entries = (index.get(Number(page.dataset.pageNumber)) ?? []).filter((entry) => candidates.has(entry.key));
    if (!entries.length) continue;
    const pageRect = page.getBoundingClientRect();
    const rectangles = entries.map((entry) => {
      const [a, b, c, d] = entry.block.fragments[entry.index].bbox;
      return { entry, left: pageRect.left + a / entry.pageWidth * pageRect.width,
        right: pageRect.left + c / entry.pageWidth * pageRect.width,
        top: pageRect.top + b / entry.pageHeight * pageRect.height,
        bottom: pageRect.top + d / entry.pageHeight * pageRect.height };
    });
    for (const entry of entries) {
      blocks.set(entry.key, entry.block);
      const parts = visible.get(entry.key) ?? new Map<number, AnnotationCharacter[]>();
      parts.set(entry.index, []); visible.set(entry.key, parts);
    }
    const doc = layer.ownerDocument;
    const walker = doc.createTreeWalker(layer, 4);
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      const span = node.parentElement?.getBoundingClientRect();
      const overlapping = span ? rectangles.filter((box) => span.left < box.right && span.right > box.left && span.top < box.bottom && span.bottom > box.top) : rectangles;
      // A PDF selection font can put individual glyph boxes outside the
      // parser's bounds. A span owned by exactly one fragment stays whole;
      // only spans shared by blocks require character-level assignment.
      const soleOwner = overlapping.length === 1 ? overlapping[0].entry : null;
      for (let offset = 0; offset < node.length; offset += 1) {
        if (soleOwner) {
          visible.get(soleOwner.key)!.get(soleOwner.index)!.push({ char: node.data[offset], pos: { node, offset } });
          continue;
        }
        const range = doc.createRange(); range.setStart(node, offset); range.setEnd(node, offset + 1);
        const rect = range.getBoundingClientRect();
        let owner: Fragment | null = null, score = 0, ambiguous = false;
        for (const box of overlapping) {
          const overlap = Math.max(0, Math.min(rect.right, box.right) - Math.max(rect.left, box.left))
            * Math.max(0, Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top));
          if (overlap > score) { owner = box.entry; score = overlap; ambiguous = false; }
          else if (overlap > 0 && overlap === score && owner?.key !== box.entry.key) ambiguous = true;
        }
        if (owner && !ambiguous) visible.get(owner.key)!.get(owner.index)!.push({ char: node.data[offset], pos: { node, offset } });
      }
    }
  }
  return Array.from(blocks, ([key, block]) => {
    const raw: AnnotationCharacter[] = [];
    block.fragments.forEach((fragment, part) => {
      if (raw.length) raw.push({ char: ' ', pos: null });
      for (const character of pdfFragmentCharacters(fragment.text, visible.get(key)?.get(part))) raw.push(character);
    });
    return mapAnnotationCharacters(raw, candidates.get(key) ?? []);
  });
}
