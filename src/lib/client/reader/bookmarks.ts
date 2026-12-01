import { isHighlight, type CreateDocumentBookmarkInput, type DocumentBookmark, type HighlightEdit, type HighlightSourceText } from '@/types/bookmarks';
import { normalizeSegmentIdentityText, type CanonicalTtsSegment } from '@openreader/tts/segment-plan';
import { createClientId } from '@/lib/client/id';

export const BOOKMARK_SNIPPET_DISPLAY_LENGTH = 200;

export function truncateBookmarkSnippet(text: string, max = BOOKMARK_SNIPPET_DISPLAY_LENGTH): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, max - 1).trimEnd()}…`;
}

/** The create body for bookmarking one plan sentence. */
export function bookmarkInputForSegment(input: {
  segment: CanonicalTtsSegment;
  id: string;
}): CreateDocumentBookmarkInput {
  const { segment, id } = input;
  return {
    id,
    segmentKey: segment.key,
    segmentOrdinal: segment.ordinal,
    snippet: truncateBookmarkSnippet(segment.text),
  };
}

/** The bookmark (never a highlight) on this plan sentence, matched by content key. */
export function findBookmarkForSegment(
  bookmarks: readonly DocumentBookmark[],
  segment: Pick<CanonicalTtsSegment, 'key'> | null | undefined,
): DocumentBookmark | null {
  if (!segment) return null;
  return bookmarks.find((bookmark) => !isHighlight(bookmark) && bookmark.segmentKey === segment.key) ?? null;
}

type PlanSegment = Pick<CanonicalTtsSegment, 'key' | 'ordinal' | 'text'>;

const annotationIdentity = (text: string) => normalizeSegmentIdentityText(text).replace(/\s/gu, '');

function movedSources(plan: readonly PlanSegment[], sources: readonly HighlightSourceText[]): HighlightSourceText[] {
  return sources.flatMap((source) => {
    const exact = plan.find((segment) => segment.key === source.key && segment.ordinal === source.ordinal);
    const matches = exact ? [exact] : plan.filter((segment) => segment.key === source.key);
    return matches.length === 1 ? [{ ...source, ordinal: matches[0].ordinal }] : [];
  });
}

/** Translate only whitespace differences between display surfaces. Other
 * changed source text has no trustworthy partial offset conversion. */
function displayOffset(from: string, to: string, offset: number, end: boolean): number | null {
  if (from === to) return offset;
  const a = Array.from({ length: from.length }, (_, i) => i).filter((i) => !/\s/u.test(from[i]));
  const b = Array.from({ length: to.length }, (_, i) => i).filter((i) => !/\s/u.test(to[i]));
  if (a.map((i) => from[i]).join('') !== b.map((i) => to[i]).join('')) {
    // Boundaries outside a speech replacement retain an exact common
    // prefix/suffix. Never guess an offset inside the rewritten text.
    let prefix = 0, suffix = 0;
    while (prefix < Math.min(from.length, to.length) && from[prefix] === to[prefix]) prefix += 1;
    while (suffix < Math.min(from.length, to.length) - prefix && from[from.length - suffix - 1] === to[to.length - suffix - 1]) suffix += 1;
    if (offset <= prefix) return offset;
    if (offset >= from.length - suffix) return to.length - (from.length - offset);
    return null;
  }
  if (end) {
    const count = a.filter((i) => i < offset).length;
    return count ? b[count - 1] + 1 : 0;
  }
  const index = a.findIndex((i) => i >= offset);
  return index < 0 ? to.length : b[index];
}

/** A highlight placed in the current plan: its first and last sentence ordinals. */
export type ResolvedHighlight = {
  highlight: DocumentBookmark;
  start: number;
  end: number;
  startOffset?: number;
  endOffset?: number;
  sourceTexts?: HighlightSourceText[];
};

export type HighlightRange = Pick<ResolvedHighlight, 'start' | 'end' | 'startOffset' | 'endOffset' | 'sourceTexts'>;

export function annotationPlan(plan: readonly PlanSegment[], sources: readonly HighlightSourceText[] = []): readonly PlanSegment[] {
  if (sources.length === 0) return plan;
  const counts = new Map<string, number>();
  for (const segment of plan) counts.set(segment.key, (counts.get(segment.key) ?? 0) + 1);
  return plan.map((segment) => {
    const matching = sources.filter((source) => source.key === segment.key);
    const source = matching.findLast((source) => source.ordinal === segment.ordinal)
      ?? (counts.get(segment.key) === 1 && matching.length === 1 ? matching[0] : undefined);
    return source && annotationIdentity(source.text) === annotationIdentity(segment.text)
      ? { ...segment, text: source.text } : segment;
  });
}

/**
 * Place each highlight in the plan by the keys of its first and last
 * sentence, in reading order. Unlike reading progress there is no nearest
 * match: a highlight with an end the plan does not hold (re-planned, or not
 * prepared yet) is left out rather than painted, or copied, short or
 * somewhere it was not.
 */
export function resolveHighlights(
  plan: readonly PlanSegment[],
  bookmarks: readonly DocumentBookmark[],
): ResolvedHighlight[] {
  const locate = (key: string, hint: number) => {
    const exact = plan.find((segment) => segment.ordinal === hint && segment.key === key);
    if (exact) return exact;
    const matches = plan.filter((segment) => segment.key === key);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const resolved: ResolvedHighlight[] = [];
  for (const highlight of bookmarks) {
    if (!isHighlight(highlight) || highlight.endSegmentKey === null) continue;
    const sourceTexts = movedSources(plan, highlight.sourceTexts ?? []);
    if (sourceTexts.some((source) => annotationIdentity(source.text) !== annotationIdentity(plan.find((segment) => segment.ordinal === source.ordinal)!.text))) continue;
    const sourcePlan = annotationPlan(plan, sourceTexts);
    const firstLocation = locate(highlight.segmentKey, highlight.segmentOrdinal);
    const lastLocation = locate(highlight.endSegmentKey, highlight.endSegmentOrdinal!);
    const first = sourcePlan.find((segment) => segment.ordinal === firstLocation?.ordinal);
    const last = sourcePlan.find((segment) => segment.ordinal === lastLocation?.ordinal);
    if (!first || !last || first.ordinal > last.ordinal) continue;
    const startOffset = highlight.startOffset ?? 0;
    const endOffset = highlight.endOffset ?? last.text.length;
    if (!validOffset(first.text, startOffset) || !validOffset(last.text, endOffset)
      || (first.ordinal === last.ordinal && startOffset >= endOffset)) continue;
    resolved.push({ highlight, start: first.ordinal, end: last.ordinal, startOffset, endOffset, sourceTexts });
  }
  return resolved.sort((a, b) => a.start - b.start || (a.startOffset ?? 0) - (b.startOffset ?? 0) || a.end - b.end || (a.endOffset ?? 0) - (b.endOffset ?? 0));
}

function validOffset(text: string, offset: number): boolean {
  return Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length
    && !(offset > 0 && /[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset] ?? ''));
}

/** Linear coordinates are private to an edit; only stable segment endpoints are stored. */
function coordinates(plan: readonly PlanSegment[]) {
  let cursor = 0;
  const spans = plan.map((segment) => {
    const start = cursor;
    cursor += segment.text.length + 1;
    return { ...segment, start, end: cursor - 1 };
  });
  const bounds = (range: HighlightRange): [number, number] | null => {
    const first = spans.find((span) => span.ordinal === range.start);
    const last = spans.find((span) => span.ordinal === range.end);
    const a = range.startOffset ?? 0;
    const b = range.endOffset ?? last?.text.length ?? 0;
    if (!first || !last || !validOffset(first.text, a) || !validOffset(last.text, b)) return null;
    return first.start + a < last.start + b ? [first.start + a, last.start + b] : null;
  };
  const range = (a: number, b: number): HighlightRange | null => {
    const covered = spans.filter((span) => span.end > a && span.start < b);
    const first = covered[0], last = covered.at(-1);
    return first && last ? {
      start: first.ordinal, end: last.ordinal,
      startOffset: Math.max(0, a - first.start), endOffset: Math.min(last.text.length, b - last.start),
    } : null;
  };
  return { bounds, range };
}

export function highlightCoverage(plan: readonly PlanSegment[], highlights: readonly ResolvedHighlight[], target: HighlightRange) {
  const display = annotationPlan(plan, target.sourceTexts ?? []);
  if (!coordinates(display).bounds(target)) return { covered: false, overlaps: false };
  let covered = true, overlaps = false;
  for (const segment of display.filter((segment) => segment.ordinal >= target.start && segment.ordinal <= target.end)) {
    const low = segment.ordinal === target.start ? target.startOffset ?? 0 : 0;
    const high = segment.ordinal === target.end ? target.endOffset ?? segment.text.length : segment.text.length;
    let through = low;
    const extents = highlights.flatMap((entry) => {
      if (segment.ordinal < entry.start || segment.ordinal > entry.end) return [];
      const source = annotationPlan(plan, entry.sourceTexts).find((item) => item.ordinal === segment.ordinal)!;
      const a = displayOffset(source.text, segment.text, segment.ordinal === entry.start ? entry.startOffset ?? 0 : 0, false);
      const b = displayOffset(source.text, segment.text, segment.ordinal === entry.end ? entry.endOffset ?? source.text.length : source.text.length, true);
      return a === null || b === null ? [] : [[a, b]];
    }).sort((a, b) => a[0] - b[0]);
    for (const [a, b] of extents) {
      if (b <= low || a >= high) continue;
      overlaps = true;
      if (a <= through) through = Math.max(through, b);
    }
    if (through < high) covered = false;
  }
  return { covered, overlaps };
}

/** Add by union; remove by subtraction, retaining both sides of a middle cut. */
export function editHighlightRanges(
  plan: readonly PlanSegment[], rows: readonly DocumentBookmark[], target: HighlightRange, mode: 'add' | 'remove',
): HighlightEdit | null {
  const expected = rows.filter(isHighlight);
  const canonical = plan;
  plan = annotationPlan(plan, [...movedSources(canonical, expected.flatMap((row) => row.sourceTexts ?? [])), ...target.sourceTexts ?? []]);
  const placed = resolveHighlights(canonical, expected).flatMap((entry) => {
    const source = annotationPlan(canonical, entry.sourceTexts);
    const first = source.find((segment) => segment.ordinal === entry.start)!;
    const last = source.find((segment) => segment.ordinal === entry.end)!;
    const a = displayOffset(first.text, plan.find((segment) => segment.ordinal === entry.start)!.text, entry.startOffset ?? 0, false);
    const b = displayOffset(last.text, plan.find((segment) => segment.ordinal === entry.end)!.text, entry.endOffset ?? last.text.length, true);
    if (a === null || b === null) {
      if (entry.start <= target.end && entry.end >= target.start) throw new Error('This highlight uses different displayed text. Open its original view to edit it.');
      return [];
    }
    return [{ ...entry, startOffset: a, endOffset: b }];
  });
  const { bounds, range } = coordinates(plan);
  const selection = bounds(target);
  if (!selection) return null;
  let [low, high] = selection;
  const replacement = (entry: HighlightRange, source?: DocumentBookmark): HighlightEdit['replacements'][number] => {
    const first = plan.find((segment) => segment.ordinal === entry.start)!;
    const last = plan.find((segment) => segment.ordinal === entry.end)!;
    const whole = target.startOffset === undefined && (entry.startOffset ?? 0) === 0 && (entry.endOffset ?? last.text.length) === last.text.length;
    return {
      id: createClientId(), sourceId: source?.id,
      segmentKey: first.key, segmentOrdinal: first.ordinal,
      endSegmentKey: last.key, endSegmentOrdinal: last.ordinal,
      ...(whole
        ? {} : { startOffset: entry.startOffset ?? 0, endOffset: entry.endOffset ?? last.text.length }),
      sourceTexts: whole ? undefined : plan.filter((segment) => segment.ordinal >= entry.start && segment.ordinal <= entry.end
        && (segment.ordinal === entry.start || segment.ordinal === entry.end || segment.text !== canonical.find((item) => item.ordinal === segment.ordinal)?.text))
        .map((segment) => ({ key: segment.key, ordinal: segment.ordinal, text: segment.text })),
      label: source?.label ?? null, snippet: truncateBookmarkSnippet(highlightText(plan, entry)),
    };
  };
  const affected = new Set<string>();
  const added: HighlightEdit['replacements'] = [];
  if (mode === 'add') {
    let changed = true;
    while (changed) {
      changed = false;
      for (const entry of placed) {
        const extent = bounds(entry)!;
        if (extent[0] >= high || extent[1] <= low || affected.has(entry.highlight.id)) continue;
        affected.add(entry.highlight.id);
        low = Math.min(low, extent[0]); high = Math.max(high, extent[1]); changed = true;
      }
    }
    const sources = placed.filter((entry) => affected.has(entry.highlight.id)).map((entry) => entry.highlight);
    const source = sources.toSorted((a, b) => a.createdAtMs - b.createdAtMs)[0];
    const next = replacement(range(low, high)!, source);
    next.label = [...new Set(sources.map((row) => row.label).filter(Boolean))].join('\n') || null;
    if ((next.label?.length ?? 0) > 200) throw new Error('Shorten the saved highlight names before merging them (200 characters maximum).');
    added.push(next);
  } else {
    for (const entry of placed) {
      const [a, b] = bounds(entry)!;
      if (a >= high || b <= low) continue;
      affected.add(entry.highlight.id);
      for (const [left, right] of [[a, Math.min(low, b)], [Math.max(high, a), b]]) {
        const remaining = left < right ? range(left, right) : null;
        if (remaining) added.push(replacement(remaining, entry.highlight));
      }
    }
  }
  return {
    expected,
    replacements: [...expected.filter((row) => !affected.has(row.id)).map((row) => ({
      id: row.id, segmentKey: row.segmentKey, segmentOrdinal: row.segmentOrdinal,
      endSegmentKey: row.endSegmentKey!, endSegmentOrdinal: row.endSegmentOrdinal!,
      ...(row.startOffset == null ? {} : { startOffset: row.startOffset, endOffset: row.endOffset! }),
      sourceTexts: row.sourceTexts ?? undefined,
      label: row.label, snippet: row.snippet,
    })), ...added],
  };
}

/** The highlights covering any sentence in `[from, to]`. */
export function highlightsOverlapping(
  highlights: readonly ResolvedHighlight[],
  from: number,
  to: number,
): ResolvedHighlight[] {
  return highlights.filter((entry) => entry.start <= to && entry.end >= from);
}

/** The full text of a highlight's sentences, joined as they are read. */
export function highlightText(plan: readonly PlanSegment[], entry: HighlightRange): string {
  plan = annotationPlan(plan, entry.sourceTexts ?? []);
  return plan
    .filter((segment) => segment.ordinal >= entry.start && segment.ordinal <= entry.end)
    .map((segment) => segment.text.slice(segment.ordinal === entry.start ? entry.startOffset ?? 0 : 0,
      segment.ordinal === entry.end ? entry.endOffset ?? segment.text.length : segment.text.length).replace(/\s+/gu, ' ').trim())
    .filter(Boolean)
    .join(' ');
}

/** Every highlight as a Markdown quote, in reading order, under the document title. */
export function highlightsToMarkdown(
  title: string,
  plan: readonly PlanSegment[],
  highlights: readonly ResolvedHighlight[],
): string {
  const blocks = highlights.map((entry) => {
    const quote = `> ${highlightText(plan, entry)}`;
    const label = entry.highlight.label?.trim();
    return label ? `${quote}\n\n${label}` : quote;
  });
  return [`# ${title.trim() || 'Highlights'}`, ...blocks].join('\n\n') + '\n';
}

const RELATIVE_UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 86_400_000],
  ['month', 30 * 86_400_000],
  ['week', 7 * 86_400_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
];

/** "just now", "5 minutes ago", "yesterday", "3 weeks ago". */
export function formatBookmarkAge(createdAtMs: number, nowMs: number, locale?: string): string {
  const elapsed = Math.max(0, nowMs - createdAtMs);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  for (const [unit, unitMs] of RELATIVE_UNITS) {
    if (elapsed >= unitMs) return format.format(-Math.floor(elapsed / unitMs), unit);
  }
  return 'just now';
}
