/**
 * Where the reader left off: the playback cursor, never a page.
 *
 * The segment key is content identity, so it survives a re-plan that leaves the
 * sentence intact; the ordinal rides along as a hint that makes the common
 * case (nothing changed) a single comparison. Pages, EPUB locations and HTML
 * blocks are layout-dependent views derived from the resolved segment. Reading
 * progress and bookmarks share this one shape and resolver.
 *
 * A null key is only ever stored for positions converted from the v5.0
 * page/location format, which carried an ordinal but no key; it resolves by
 * ordinal alone.
 */
export type ReadingPosition = {
  segmentKey: string | null;
  segmentOrdinal: number;
};

type PlanSegment = { key: string; ordinal: number };

export const READING_POSITION_SEGMENT_KEY_MAX_LENGTH = 512;

/** The position to store for a cursor on `ordinal`; null when the plan has no such segment. */
export function readingPositionAt(
  plan: readonly PlanSegment[],
  ordinal: number,
): (ReadingPosition & { segmentKey: string; progress: number }) | null {
  const index = plan.findIndex((segment) => segment.ordinal === ordinal);
  if (index < 0) return null;
  const segment = plan[index];
  return {
    segmentKey: segment.key,
    segmentOrdinal: segment.ordinal,
    progress: index / plan.length,
  };
}

/**
 * Resolves a stored position to an ordinal in this plan: the hinted ordinal if
 * its key still matches, else the first segment with that key, else the
 * ordinal clamped into the plan. A position that cannot be found exactly is
 * still better honoured approximately than by restarting the document. Null
 * only for an empty plan or no position.
 */
export function resolveReadingPositionOrdinal(
  plan: readonly PlanSegment[],
  position: ReadingPosition | null | undefined,
): number | null {
  if (!position || plan.length === 0) return null;
  const { segmentKey, segmentOrdinal } = position;

  const hinted = plan.find((segment) => segment.ordinal === segmentOrdinal);
  if (hinted && (segmentKey === null || hinted.key === segmentKey)) return hinted.ordinal;
  if (segmentKey !== null) {
    const byKey = plan.find((segment) => segment.key === segmentKey);
    if (byKey) return byKey.ordinal;
  }
  if (hinted) return hinted.ordinal;
  // Plans are ordered by ordinal; clamp to the nearest segment at or after it.
  return (plan.find((segment) => segment.ordinal >= segmentOrdinal) ?? plan[plan.length - 1]).ordinal;
}

/**
 * Validates a client-supplied position. A new write always names the segment
 * key; only converted legacy rows lack one.
 */
export function parseReadingPositionInput(
  value: unknown,
): (ReadingPosition & { segmentKey: string }) | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const key = typeof record.segmentKey === 'string' ? record.segmentKey.trim() : '';
  if (!key || key.length > READING_POSITION_SEGMENT_KEY_MAX_LENGTH) return null;
  const ordinal = record.segmentOrdinal;
  // Reading positions are stored in a signed 32-bit column on PostgreSQL.
  if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > 2_147_483_647) return null;
  return { segmentKey: key, segmentOrdinal: ordinal };
}

/** A reader link's target: one sentence (`?at=<segmentKey>`) or the first sentence on a PDF page (`?page=<n>`). */
export type ReaderLink = { segmentKey: string | null; page: number | null };

type LinkSegment = { segmentKey: string | null; ordinal: number; locator?: { readerType?: string; page?: number } | null };

/** The plan segment a link names; a sentence key wins over a page. Null when this plan has neither. */
export function linkedSegment(plan: readonly LinkSegment[], link: ReaderLink): ReadingPosition | null {
  const byKey = link.segmentKey ? plan.find((segment) => segment.segmentKey === link.segmentKey) : undefined;
  const segment = byKey ?? (link.page === null ? undefined
    : plan.find((candidate) => candidate.locator?.readerType === 'pdf' && candidate.locator.page === link.page));
  return segment ? { segmentKey: segment.segmentKey, segmentOrdinal: segment.ordinal } : null;
}

/** Reads a link from a reader URL; an invalid page is ignored. */
export function readerLinkFromParams(params: { get(name: string): string | null }): ReaderLink | null {
  const segmentKey = params.get('at') || null;
  const rawPage = params.get('page');
  const page = rawPage && /^[1-9]\d{0,5}$/.test(rawPage) ? Number(rawPage) : null;
  return segmentKey || page !== null ? { segmentKey, page } : null;
}

/**
 * Where a reader link opens: the sentence or page it names when this plan
 * still has it, else the saved position. A stale link never sends the reader
 * to the start of the document.
 */
export function linkedReadingPosition(
  plan: readonly LinkSegment[],
  link: ReaderLink | null,
  saved: ReadingPosition | null,
): ReadingPosition | null {
  return (link && linkedSegment(plan, link)) ?? saved;
}
