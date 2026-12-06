import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapDocumentPlanToArticle } from '../src/article-document-map.js';

function article(blocks) {
  return { blocks, rangeForWord: (block, from, to) => [block, from, to, blocks[block].slice(from, to)] };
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
  assert.deepEqual(projection.rangeForWord(0, text.indexOf('details'), text.indexOf('details') + 7),
    [0, block.indexOf('details'), block.indexOf('details') + 7, 'details']);
  assert.deepEqual(projection.rangeForWord(1, 0, 4), [1, 0, 4, 'Next']);
});
