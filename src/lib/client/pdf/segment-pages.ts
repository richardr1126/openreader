import type { TTSSegmentLocator } from '@/types/client';
import type { ParsedPdfDocument } from '@/types/parsed-pdf';
import { normalizeMappedChars } from '@/lib/client/highlight-char-map';

/** The part of a segment's text that one page shows, in segment-text offsets. */
export type PdfSegmentPagePart = {
  page: number;
  start: number;
  end: number;
  text: string;
};

/** The segment text the part offsets index into. */
export const normalizePdfSegmentText = (text: string): string => text.replace(/\s+/g, ' ').trim();
const normalize = normalizePdfSegmentText;

/**
 * Where a segment's text lies on each page, in reading order.
 *
 * A paragraph that runs over a page break is one parsed block whose fragments
 * sit on both pages, so its last sentence starts on one page and ends on the
 * next. Narration follows a segment by its locator page; these parts let the
 * reader turn on the first word spoken on the next page and highlight only the
 * words a rendered page shows. A block on one page, or one whose fragment text
 * cannot be placed in the block text, is a single part on the locator page.
 * The segment is placed in the audio form of the block text, so a word
 * hyphenated at a line end still splits at the page break.
 *
 * `blockOffset` is where the segment starts in the raw block text (the plan
 * segment's start anchor); it picks the right copy of a sentence the block
 * repeats.
 */
export function resolvePdfSegmentPageParts(
  parsedDocument: ParsedPdfDocument | null | undefined,
  locator: TTSSegmentLocator | null | undefined,
  segmentText: string | null | undefined,
  blockOffset?: number,
): PdfSegmentPagePart[] {
  if (!locator || locator.readerType !== 'pdf' || typeof locator.page !== 'number') return [];
  const text = normalize(segmentText ?? '');
  if (!text) return [];
  const whole: PdfSegmentPagePart[] = [{ page: locator.page, start: 0, end: text.length, text }];

  const block = parsedDocument?.pages
    .find((page) => page.pageNumber === locator.page)?.blocks
    .find((candidate) => candidate.id === locator.blockId);
  if (!block || new Set(block.fragments.map((fragment) => fragment.page)).size < 2) return whole;

  // Page start offsets within the block text. Stitching appends each
  // continuation to the block text in fragment order.
  const blockText = normalize(block.text);
  const pageStarts: Array<{ page: number; start: number }> = [];
  let cursor = 0;
  for (const fragment of block.fragments) {
    const fragmentText = normalize(fragment.text ?? '');
    if (!fragmentText) continue;
    const at = blockText.indexOf(fragmentText, cursor);
    if (at < 0) return whole;
    cursor = at + fragmentText.length;
    if (pageStarts.at(-1)?.page !== fragment.page) pageStarts.push({ page: fragment.page, start: at });
  }
  if (pageStarts.length < 2) return whole;

  // The plan speaks the audio form of the text (line-end hyphens joined, links
  // rewritten, glyphs stripped), so the segment is placed in the audio form of
  // the block. Each audio character remembers its offset in the source text.
  const blockAudio = toAudioForm(blockText);
  const segmentAudio = toAudioForm(text);
  if (!segmentAudio.text) return whole;
  const toAudioOffset = (offset: number) => lowerBound(blockAudio.offsets, offset);
  const hint = typeof blockOffset === 'number'
    ? toAudioOffset(normalize(block.text.slice(0, blockOffset)).length)
    : undefined;
  const segmentStart = findNearest(blockAudio.text, segmentAudio.text, hint);
  if (segmentStart < 0) return whole;
  const segmentEnd = segmentStart + segmentAudio.text.length;

  const parts: PdfSegmentPagePart[] = [];
  pageStarts.forEach(({ page }, index) => {
    const pageStart = index === 0 ? 0 : toAudioOffset(pageStarts[index].start);
    const nextPage = pageStarts[index + 1];
    const pageEnd = nextPage ? toAudioOffset(nextPage.start) : blockAudio.text.length;
    const audioStart = Math.max(pageStart, segmentStart) - segmentStart;
    const audioEnd = Math.min(pageEnd, segmentEnd) - segmentStart;
    if (audioEnd <= audioStart) return;
    // A part runs to the next part's first character, so a joined hyphen and
    // the space at the break stay with the page that shows them.
    const start = segmentAudio.offsets[audioStart];
    const end = segmentAudio.offsets[audioEnd] ?? text.length;
    const partText = text.slice(start, end);
    const lead = partText.length - partText.trimStart().length;
    const trimmed = partText.trim();
    if (!trimmed) return;
    parts.push({ page, start: start + lead, end: start + lead + trimmed.length, text: trimmed });
  });
  return parts.length ? parts : whole;
}

/** The audio form of `text`, with each character's offset in `text`. */
function toAudioForm(text: string): { text: string; offsets: number[] } {
  // One token per UTF-16 unit: the normalizer indexes tokens by string offset.
  const mapped = normalizeMappedChars(text.split('').map((char, pos) => ({ char, pos })));
  return { text: mapped.map(({ char }) => char).join(''), offsets: mapped.map(({ pos }) => pos) };
}

/** The first index whose value is at least `value`. */
function lowerBound(values: readonly number[], value: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (values[mid] < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** The copy of `needle` nearest `hint`; the first copy without one. */
function findNearest(haystack: string, needle: string, hint?: number): number {
  const first = haystack.indexOf(needle);
  if (first < 0 || hint === undefined) return first;
  let best = first;
  for (let at = first; at >= 0; at = haystack.indexOf(needle, at + 1)) {
    if (Math.abs(at - hint) < Math.abs(best - hint)) best = at;
  }
  return best;
}

/** The page that shows the character at `offset` of the segment text. */
export function pdfSegmentPageAt(parts: readonly PdfSegmentPagePart[], offset: number): number | null {
  let page: number | null = parts[0]?.page ?? null;
  for (const part of parts) {
    if (offset < part.start) break;
    page = part.page;
  }
  return page;
}

/**
 * The spoken words a page shows: the first and last alignment word whose span,
 * in segment-text offsets, starts within the page's part.
 */
export function pdfPartWordRange(
  wordSpans: ReadonlyArray<{ start: number } | null>,
  part: PdfSegmentPagePart,
): { first: number; last: number } | null {
  let first = -1;
  let last = -1;
  wordSpans.forEach((span, index) => {
    if (!span || span.start < part.start || span.start >= part.end) return;
    if (first < 0) first = index;
    last = index;
  });
  return first < 0 ? null : { first, last };
}
