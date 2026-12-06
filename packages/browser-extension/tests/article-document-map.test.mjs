import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapDocumentPlanToArticle } from '../src/article-document-map.js';

function article(blocks) {
  const range = (block, from, to) => [block, from, to, blocks[block].slice(from, to)];
  return { blocks, rangeForWord: range, rangeForText: range };
}

test('maps canonical worker ordinals and character offsets without including the saved provenance footer', () => {
  const source = article(['The lighthouse.', 'It was bright.']);
  const projection = mapDocumentPlanToArticle(source, [
    { ordinal: 3, text: 'The   lighthouse.' },
    { ordinal: 4, text: 'It was bright.' },
    { ordinal: 5, text: 'Source: Original page' },
  ]);
  assert.equal(projection.firstOrdinal, 3);
  assert.equal(projection.lastOrdinal, 4);
  assert.deepEqual(projection.rangesForSegment(3), [[0, 0, 15, 'The lighthouse.']]);
  assert.deepEqual(projection.rangesForSegment(5), []);
  assert.deepEqual(projection.rangeForWord(3, 6, 16), [0, 4, 14, 'lighthouse']);
  assert.deepEqual(projection.rangeForWord(4, 7, 13), [1, 7, 13, 'bright']);
  assert.equal(projection.rangeForWord(5, 0, 6), null);
});

test('does not skip a mismatch to paint a later repetition', () => {
  const projection = mapDocumentPlanToArticle(article(['Intro.', 'Unrelated sentence.', 'Repeated words.']), [
    { ordinal: 0, text: 'Intro.' },
    { ordinal: 1, text: 'Repeated words.' },
  ]);
  assert.equal(projection.count, 1);
  assert.equal(projection.rangeForWord(1, 0, 8), null);
});

test('matches a Markdown-escaped chapter divider and preserves the worker offsets', () => {
  const projection = mapDocumentPlanToArticle(article(['First.', '- break -', 'Next.']), [
    { ordinal: 0, text: 'First.' },
    { ordinal: 1, text: '\\- break -' },
    { ordinal: 2, text: 'Next.' },
  ]);
  assert.equal(projection.covered, true);
  assert.deepEqual(projection.rangeForWord(1, 3, 8), [1, 2, 7, 'break']);
  assert.deepEqual(projection.rangeForWord(2, 0, 4), [2, 0, 4, 'Next']);
});

test('matches canonical spoken URLs without shifting later word highlights', () => {
  const block = 'Read https://example.org/guide for details.';
  const text = 'Read - (link to example.org) - for details.';
  const projection = mapDocumentPlanToArticle(article([block, 'Next sentence.']), [
    { ordinal: 0, text },
    { ordinal: 1, text: 'Next sentence.' },
  ]);
  assert.equal(projection.covered, true);
  assert.deepEqual(projection.rangesForSegment(0), [[0, 0, block.length, block]]);
  assert.deepEqual(projection.rangeForWord(0, text.indexOf('details'), text.indexOf('details') + 7),
    [0, block.indexOf('details'), block.indexOf('details') + 7, 'details']);
  assert.deepEqual(projection.rangeForWord(1, 0, 4), [1, 0, 4, 'Next']);
});

test('paints a segment in separate retained blocks and rejects a partial DOM mapping', () => {
  const source = article(['First line.', 'Second line.']);
  const plan = [{ ordinal: 12, text: 'First line. Second line.' }];
  assert.deepEqual(mapDocumentPlanToArticle(source, plan).rangesForSegment(12), [
    [0, 0, 11, 'First line.'], [1, 0, 12, 'Second line.'],
  ]);
  const range = source.rangeForText;
  source.rangeForText = (block, from, to) => block === 0 ? range(block, from, to) : null;
  assert.deepEqual(mapDocumentPlanToArticle(source, plan).rangesForSegment(12), []);
});
