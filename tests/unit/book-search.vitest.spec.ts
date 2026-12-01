import { describe, expect, it } from 'vitest';

import {
  BOOK_SEARCH_RESULT_LIMIT,
  searchBook,
} from '@/lib/shared/book-search';

const segments = [
  { ordinal: 0, text: 'The Café   opened early.' },
  { ordinal: 1, text: 'Dorothy lived in the middle of the great Kansas prairies.' },
  { ordinal: 2, text: 'Aunt Em was afraid.' },
  { ordinal: 4, text: 'Uncle Henry never laughed.' },
];

describe('searchBook', () => {
  it('matches case- and diacritic-insensitively and reports the owning ordinal', () => {
    const [result, ...rest] = searchBook(segments, 'CAFE opened').results;
    expect(rest).toHaveLength(0);
    expect(result.ordinal).toBe(0);
    expect(result.snippet.slice(result.matchStart, result.matchEnd)).toBe('Café opened');
  });

  it('finds a phrase that spans a sentence boundary and assigns it to the first segment', () => {
    const results = searchBook(segments, 'prairies. aunt em').results;
    expect(results).toHaveLength(1);
    expect(results[0].ordinal).toBe(1);
    expect(results[0].snippet.slice(results[0].matchStart, results[0].matchEnd))
      .toBe('prairies. Aunt Em');
  });

  it('uses plan ordinals rather than array positions', () => {
    expect(searchBook(segments, 'uncle').results[0].ordinal).toBe(4);
  });

  it('collapses whitespace in the query and ignores an empty query', () => {
    expect(searchBook(segments, '   ').results).toEqual([]);
    expect(searchBook(segments, '  great\n kansas ').results).toHaveLength(1);
  });

  it('trims snippets with ellipses around long context', () => {
    const long = `${'a '.repeat(80)}needle${' b'.repeat(80)}`;
    const [result] = searchBook([{ ordinal: 3, text: long }], 'needle').results;
    expect(result.snippet.startsWith('…')).toBe(true);
    expect(result.snippet.endsWith('…')).toBe(true);
    expect(result.snippet.slice(result.matchStart, result.matchEnd)).toBe('needle');
  });

  it('caps the number of results', () => {
    const many = Array.from({ length: 300 }, (_, ordinal) => ({ ordinal, text: 'echo echo' }));
    expect(searchBook(many, 'echo').results).toHaveLength(BOOK_SEARCH_RESULT_LIMIT);
    expect(searchBook(many, 'echo', 3).results.map((result) => result.ordinal)).toEqual([0, 0, 1]);
  });

  it('says the list was cut short only when more matches exist', () => {
    const exact = Array.from({ length: 3 }, (_, ordinal) => ({ ordinal, text: 'echo' }));
    expect(searchBook(exact, 'echo', 3).truncated).toBe(false);
    expect(searchBook(exact, 'echo', 2).truncated).toBe(true);
    expect(searchBook(exact, 'missing', 2).truncated).toBe(false);
  });
});
