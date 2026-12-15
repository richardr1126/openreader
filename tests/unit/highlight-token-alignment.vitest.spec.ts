import { describe, expect, test } from 'vitest';

import {
  buildAlignmentTokenRanges,
  extendRangesToWholeWords,
  findBestHighlightTokenMatch,
} from '../../src/lib/client/highlight-token-alignment';
import { segmentWords } from '@openreader/tts/language';
import type { TTSSentenceAlignment } from '../../src/types/tts';

const alignmentWords = (
  words: string[],
): TTSSentenceAlignment['words'] =>
  words.map((word, index) => ({
    text: word,
    startSec: index,
    endSec: index + 0.5,
    charStart: 0,
    charEnd: word.length,
  }));

describe('shared viewer highlight token alignment', () => {
  test('finds an exact sentence in a large document without entering fuzzy comparison', () => {
    const targets = Array.from({ length: 20_000 }, (_, index) => `token-${index}`);
    targets.splice(15_000, 4, 'the', 'exact', 'sentence', 'here');

    expect(findBestHighlightTokenMatch(
      ['the', 'exact', 'sentence', 'here'],
      targets,
    )).toEqual({
      start: 15_000,
      end: 15_003,
      rating: 1,
      lengthDiff: 0,
    });
  });

  test('matches a complete Japanese sentence using locale-aware token count', () => {
    const sentence = 'これは日本語です。';
    const patternTokens = segmentWords(sentence, 'ja').map((token) => token.text);
    const tokenTexts = ['前文', ...patternTokens, '次文'];

    expect(findBestHighlightTokenMatch(patternTokens, tokenTexts)).toMatchObject({
      start: 1,
      end: patternTokens.length,
      lengthDiff: 0,
    });
  });

  test('matches spaced Latin text without relying on whitespace tokens', () => {
    expect(findBestHighlightTokenMatch(
      ['hello', 'world'],
      ['before', 'hello', 'world', 'after'],
    )).toMatchObject({
      start: 1,
      end: 2,
      lengthDiff: 0,
    });
  });

  test('maps a Japanese timed chunk across every visible token it spans', () => {
    expect(buildAlignmentTokenRanges(
      alignmentWords(['これは', '日本語', 'です']),
      ['これ', 'は', '日本語', 'です'],
    )).toEqual([
      { start: 0, end: 1 },
      { start: 2, end: 2 },
      { start: 3, end: 3 },
    ]);
  });

  test('maps visible chunks back to a larger timed Japanese token', () => {
    expect(buildAlignmentTokenRanges(
      alignmentWords(['これ', 'は', '日本語', 'です']),
      ['これは', '日本語', 'です'],
    )).toEqual([
      { start: 0, end: 0 },
      { start: 0, end: 0 },
      { start: 1, end: 1 },
      { start: 2, end: 2 },
    ]);
  });

  test('maps repeated words monotonically', () => {
    expect(buildAlignmentTokenRanges(
      alignmentWords(['the', 'light', 'and', 'the', 'light']),
      ['the', 'light', 'and', 'the', 'light'],
    )).toEqual([
      { start: 0, end: 0 },
      { start: 1, end: 1 },
      { start: 2, end: 2 },
      { start: 3, end: 3 },
      { start: 4, end: 4 },
    ]);
  });

  test('can leave unrelated fallback tokens unmapped for strict viewers', () => {
    expect(buildAlignmentTokenRanges(
      alignmentWords(['alpha', 'missing', 'gamma']),
      ['alpha', 'beta', 'gamma'],
      { minimumSimilarity: 0.8 },
    )).toEqual([
      { start: 0, end: 0 },
      null,
      { start: 2, end: 2 },
    ]);
  });

  test('extends a range to every token of its word, and only that word', () => {
    const tokens = [
      { text: 'atmospheric', gapBefore: '' },
      { text: 'CO', gapBefore: ' ' },
      { text: '2', gapBefore: '' },
      { text: 'and', gapBefore: '- ' },
      { text: 'mod', gapBefore: ' ' },
      { text: 'els', gapBefore: '-' },
      { text: '10', gapBefore: '' },
      { text: '11', gapBefore: '' },
    ];
    const narrated = ['atmospheric', 'CO2and', 'models', '10', '11'];
    const heard = alignmentWords(['atmospheric', 'CO', 'too', 'end', 'models', 'models', '10', '11', '']);
    const each = tokens.map((_, index) => ({ start: index, end: index }));
    expect(extendRangesToWholeWords([...each, null], heard, narrated, tokens)).toEqual([
      { start: 0, end: 0 },
      { start: 1, end: 2 },
      { start: 1, end: 2 },
      { start: 3, end: 3 },
      { start: 4, end: 5 },
      { start: 4, end: 5 },
      { start: 6, end: 6 },
      { start: 7, end: 7 },
      null,
    ]);
  });

  test.each([
    [['long', 'lived'], false],
    [['long', 'lift'], false],
    [['lung', 'lived'], false],
    [['longlived', 'longlived'], true],
  ])('joins the sides of a line-end hyphen heard as %j: %s', (heard, joined) => {
    const ranges = [{ start: 0, end: 0 }, { start: 1, end: 1 }];
    const tokens = [{ text: 'long', gapBefore: '' }, { text: 'lived', gapBefore: '-' }];
    expect(extendRangesToWholeWords(ranges, alignmentWords(heard), ['longlived'], tokens))
      .toEqual(joined ? [{ start: 0, end: 1 }, { start: 0, end: 1 }] : ranges);
  });

  test.each([
    [['中国', '人民'], ['中国人', '民'], [{ start: 0, end: 0 }, { start: 0, end: 1 }]],
    [['人民', '银行'], ['人', '民银行'], [{ start: 0, end: 1 }, { start: 1, end: 1 }]],
  ])('does not extend %j when they share a token of %j', (words, texts, expected) => {
    const tokens = texts.map((text) => ({ text, gapBefore: '' }));
    const heard = alignmentWords(words);
    const ranges = buildAlignmentTokenRanges(heard, tokens.map((token) => token.text));
    expect(ranges).toEqual(expected);
    expect(extendRangesToWholeWords(ranges, heard, words, tokens)).toEqual(expected);
  });

  test('keeps the halves of a line-end compound apart when each is drawn in pieces', () => {
    const tokens = [
      { text: 'lo', gapBefore: '' }, { text: 'ng', gapBefore: '' },
      { text: 'li', gapBefore: '-' }, { text: 'ved', gapBefore: '' },
    ];
    const heard = alignmentWords(['long', 'lived']);
    const ranges = buildAlignmentTokenRanges(heard, tokens.map((token) => token.text));
    expect(ranges).toEqual([{ start: 0, end: 1 }, { start: 2, end: 3 }]);
    expect(extendRangesToWholeWords(ranges, heard, ['longlived'], tokens)).toEqual(ranges);
  });

  test('leaves ranges alone when the words and tokens spell different text', () => {
    const ranges = [{ start: 0, end: 0 }, { start: 1, end: 1 }];
    const tokens = ['CO', '2', 'https'].map((text) => ({ text, gapBefore: '' }));
    expect(extendRangesToWholeWords(ranges, alignmentWords(['CO', '2']), ['CO2', 'link'], tokens)).toEqual(ranges);
  });
});
