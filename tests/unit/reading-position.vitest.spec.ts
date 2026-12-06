import { describe, expect, test } from 'vitest';
import {
  linkedReadingPosition,
  parseReadingPositionInput,
  readerLinkFromParams,
  readingPositionAt,
  resolveReadingPositionOrdinal,
} from '@/lib/shared/reading-position';

const plan = [
  { key: 'k0', ordinal: 0 },
  { key: 'k1', ordinal: 1 },
  { key: 'k2', ordinal: 2 },
  { key: 'k3', ordinal: 3 },
];

describe('resolveReadingPositionOrdinal', () => {
  test('keeps the hinted ordinal while its key still matches', () => {
    expect(resolveReadingPositionOrdinal(plan, { segmentKey: 'k2', segmentOrdinal: 2 })).toBe(2);
  });

  test('follows the content key after a re-plan shifted ordinals', () => {
    const shifted = [{ key: 'new', ordinal: 0 }, ...plan.map((s) => ({ ...s, ordinal: s.ordinal + 1 }))];
    expect(resolveReadingPositionOrdinal(shifted, { segmentKey: 'k2', segmentOrdinal: 2 })).toBe(3);
  });

  test('takes the first segment carrying the key', () => {
    const repeated = [...plan, { key: 'k1', ordinal: 4 }];
    expect(resolveReadingPositionOrdinal(repeated, { segmentKey: 'k1', segmentOrdinal: 9 })).toBe(1);
  });

  test('clamps the ordinal into the plan when the key is gone', () => {
    expect(resolveReadingPositionOrdinal(plan, { segmentKey: 'gone', segmentOrdinal: 2 })).toBe(2);
    expect(resolveReadingPositionOrdinal(plan, { segmentKey: 'gone', segmentOrdinal: 40 })).toBe(3);
    const gapped = [{ key: 'a', ordinal: 0 }, { key: 'b', ordinal: 5 }];
    expect(resolveReadingPositionOrdinal(gapped, { segmentKey: 'gone', segmentOrdinal: 3 })).toBe(5);
  });

  test('resolves a converted keyless position by ordinal alone', () => {
    expect(resolveReadingPositionOrdinal(plan, { segmentKey: null, segmentOrdinal: 1 })).toBe(1);
    expect(resolveReadingPositionOrdinal(plan, { segmentKey: null, segmentOrdinal: 99 })).toBe(3);
    expect(resolveReadingPositionOrdinal(plan, { segmentKey: null, segmentOrdinal: 0 })).toBe(0);
  });

  test('has no answer without a plan or a position', () => {
    expect(resolveReadingPositionOrdinal([], { segmentKey: 'k0', segmentOrdinal: 0 })).toBeNull();
    expect(resolveReadingPositionOrdinal(plan, null)).toBeNull();
  });
});

describe('reading progress round trip', () => {
  test('saves the cursor and restores it against the same plan', () => {
    const saved = readingPositionAt(plan, 2);
    expect(saved).toEqual({ segmentKey: 'k2', segmentOrdinal: 2, progress: 0.5 });
    const accepted = parseReadingPositionInput(JSON.parse(JSON.stringify(saved)));
    expect(accepted).toEqual({ segmentKey: 'k2', segmentOrdinal: 2 });
    expect(resolveReadingPositionOrdinal(plan, accepted)).toBe(2);
  });

  test('has no position for an ordinal outside the plan', () => {
    expect(readingPositionAt(plan, 9)).toBeNull();
  });

  test('rejects writes without a key or with an invalid ordinal', () => {
    expect(parseReadingPositionInput({ segmentOrdinal: 1 })).toBeNull();
    expect(parseReadingPositionInput({ segmentKey: ' ', segmentOrdinal: 1 })).toBeNull();
    expect(parseReadingPositionInput({ segmentKey: 'k', segmentOrdinal: -1 })).toBeNull();
    expect(parseReadingPositionInput({ segmentKey: 'k', segmentOrdinal: 1.5 })).toBeNull();
    expect(parseReadingPositionInput({ segmentKey: 'k', segmentOrdinal: 2_147_483_648 })).toBeNull();
    expect(parseReadingPositionInput({ segmentKey: 'x'.repeat(513), segmentOrdinal: 1 })).toBeNull();
    expect(parseReadingPositionInput({ segmentKey: ' k ', segmentOrdinal: 1 }))
      .toEqual({ segmentKey: 'k', segmentOrdinal: 1 });
  });
});

describe('linkedReadingPosition', () => {
  const segments = plan.map(({ key, ordinal }) => ({ segmentKey: key, ordinal,
    locator: { readerType: 'pdf', page: ordinal < 2 ? 1 : 2 } }));
  const saved = { segmentKey: 'k1', segmentOrdinal: 1 };
  const at = (segmentKey: string | null, page: number | null = null) => ({ segmentKey, page });

  test('a link to a sentence in the plan opens there instead of the saved position', () => {
    expect(linkedReadingPosition(segments, at('k3'), saved)).toEqual({ segmentKey: 'k3', segmentOrdinal: 3 });
  });

  test('a page link opens at the first sentence on that page, and a sentence key wins over it', () => {
    expect(linkedReadingPosition(segments, at(null, 2), saved)).toEqual({ segmentKey: 'k2', segmentOrdinal: 2 });
    expect(linkedReadingPosition(segments, at('k3', 1), saved)).toEqual({ segmentKey: 'k3', segmentOrdinal: 3 });
    expect(linkedReadingPosition(segments, at('gone', 1), saved)).toEqual({ segmentKey: 'k0', segmentOrdinal: 0 });
  });

  test('a missing or stale link falls back to the saved position', () => {
    expect(linkedReadingPosition(segments, null, saved)).toBe(saved);
    expect(linkedReadingPosition(segments, at('gone'), saved)).toBe(saved);
    expect(linkedReadingPosition(segments, at(null, 99), saved)).toBe(saved);
    expect(linkedReadingPosition(segments, at('gone'), null)).toBeNull();
  });

  test('reads at and page from a reader URL and ignores an invalid page', () => {
    expect(readerLinkFromParams(new URLSearchParams('at=k3&page=2'))).toEqual(at('k3', 2));
    expect(readerLinkFromParams(new URLSearchParams('page=0'))).toBeNull();
    expect(readerLinkFromParams(new URLSearchParams('page=1.5'))).toBeNull();
    expect(readerLinkFromParams(new URLSearchParams(''))).toBeNull();
  });
});
