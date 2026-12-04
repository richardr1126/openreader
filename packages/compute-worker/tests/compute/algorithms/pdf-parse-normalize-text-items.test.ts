import { describe, expect, test } from 'vitest';

import { normalizeTextItemsForLayout } from '../../../src/inference/pdf/normalize-text';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';

function makeTextItem(
  str: string,
  transform: [number, number, number, number, number, number],
  width = 100,
): TextItem {
  return {
    str,
    transform,
    width,
    height: Math.abs(transform[3]),
    dir: 'ltr',
    fontName: 'test',
    hasEOL: false,
  } as unknown as TextItem;
}

describe('normalizeTextItemsForLayout', () => {
  test('keeps horizontal body text and drops rotated/skewed margin text', () => {
    const horizontal = makeTextItem(
      'Powered by large language models',
      [10, 0, 0, 10, 100, 600],
    );

    // Typical 90deg-ish rotated/skewed run (like side metadata labels).
    const rotated = makeTextItem(
      'arXiv:2407.16741v3 [cs.SE] 18 Apr 2025',
      [0, 10, -10, 0, 30, 400],
    );

    const normalized = normalizeTextItemsForLayout([horizontal, rotated], {
      height: 800,
      transform: [1, 0, 0, -1, 0, 800],
    }, {
      test: { ascent: 0.8, descent: -0.2 },
    });
    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.text).toBe('Powered by large language models');
  });

  test('drops malformed/vertical-only runs so downstream layout planning sees no body text', () => {
    const vertical = makeTextItem('Side label', [0, 10, -10, 0, 30, 200]);
    const skewed = makeTextItem('Watermark', [10, 5, 2, 10, 200, 500]);

    const normalized = normalizeTextItemsForLayout([vertical, skewed], {
      height: 800,
      transform: [1, 0, 0, -1, 0, 800],
    }, {
      test: { ascent: 0.8, descent: -0.2 },
    });
    expect(normalized).toEqual([]);
  });

  test('keeps text that a /Rotate page turns upright for the reader', () => {
    // Runs from the landscape table page (6) of the MNRAS LaTeX guide, which pdflscape
    // stores turned with /Rotate 90 and its text counter-rotated.
    const pageNumber = makeTextItem('6', [11.9552, 0, 0, 11.9552, 42.112, 744.235], 5.9776);
    const label = makeTextItem('Table 4.', [0, 7.9701, -7.9701, 0, 53.577, 49.839], 26.9389);
    const caption = makeTextItem('An example landscape table.', [0, 7.9701, -7.9701, 0, 53.577, 78.771], 91.2736);
    // Turned other ways, the page shows these upside down or mirrored; they stay out as on main.
    const upsideDown = makeTextItem('Upside down', [0, -7.9701, 7.9701, 0, 300, 300]);
    const mirrored = makeTextItem('Mirrored', [0, -7.9701, -7.9701, 0, 300, 400]);
    const flipped = makeTextItem('Flipped', [0, 7.9701, 7.9701, 0, 300, 500]);

    const normalized = normalizeTextItemsForLayout([pageNumber, label, caption, upsideDown, mirrored, flipped], {
      height: 595.276,
      transform: [0, 1, 1, 0, 0, 0],
    }, {
      test: { ascent: 0.688, descent: -0.205 },
    });

    expect(normalized.map((item) => item.text)).toEqual(['6', 'Table 4.', 'An example landscape table.']);
    // The page number, sideways for the reader, keeps the geometry main gives it.
    expect(normalized[0]?.height).toBeCloseTo(11.9552, 4);
    expect(normalized[2]?.x).toBeCloseTo(78.771, 3);
    expect(normalized[2]?.height).toBeCloseTo(7.9701, 4);
    expect(normalized[2]?.baseline).toBeCloseTo(53.577, 3);
  });

  test('accounts for non-zero page origins in the viewport transform', () => {
    const croppedPageLine = makeTextItem(
      'Vasher turned away.',
      [11.2, 0, 0, 11.2, 127.5, 644.4128],
      100,
    );

    const normalized = normalizeTextItemsForLayout([croppedPageLine], {
      height: 666.0074,
      transform: [1, 0, 0, -1, -53.4352, 720.565],
    }, {
      test: { ascent: 0.716, descent: -0.269 },
    });

    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.x).toBeCloseTo(74.0648, 4);
    expect(normalized[0]?.y).toBeCloseTo(68.1356, 2);
    expect(normalized[0]?.baseline).toBeCloseTo(76.1522, 4);
  });

  test('uses font ascent to place decorative initials closer to the visible glyph top', () => {
    const dropCap = makeTextItem(
      'I',
      [60, 0, 0, 60, 111.1326, 434.46],
      9.18,
    );

    const normalized = normalizeTextItemsForLayout([dropCap], {
      height: 666.0074,
      transform: [1, 0, 0, -1, -53.4352, 720.565],
    }, {
      test: { ascent: 0.638, descent: -0.134 },
    });

    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.y).toBeCloseTo(247.825, 3);
  });
});
