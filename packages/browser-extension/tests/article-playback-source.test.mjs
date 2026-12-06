import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { readArticlePlaybackSource } from '../src/article-playback-source.js';

const prose = 'The lighthouse stood at the edge of the valley. We walked slowly while the sun went down. '.repeat(12);
function chapter(content) {
  return parseHTML('<html lang="en"><head><title>The Lighthouse</title></head><body>' +
    '<nav><p>Navigation, not the story.</p></nav><article><h1>The Lighthouse</h1>' +
    '<p>' + prose + content + '</p><p>' + prose + '</p></article></body></html>').document;
}

test('maps a word through inline elements without modifying the article', () => {
  const document = chapter('The <em>light</em>house shone. <span hidden>Hidden text</span>');
  const before = document.body.innerHTML;
  // LinkeDOM does not implement offset-based DOM ranges. Capture the exact
  // boundary calls; native range painting is exercised separately in browsers.
  const offsets = {};
  document.createRange = () => ({
    setStart: (node, offset) => { offsets.start = [node.nodeValue, offset]; },
    setEnd: (node, offset) => { offsets.end = [node.nodeValue, offset]; },
  });
  const source = readArticlePlaybackSource(document);
  assert.ok(source);
  assert.equal(source.title, 'The Lighthouse');
  assert.equal(source.language, 'en');
  assert.doesNotMatch(source.blocks.join('\n'), /Navigation|Hidden text/);
  const block = source.blocks.findIndex(text => text.includes('lighthouse shone'));
  assert.ok(block >= 0);
  const start = source.blocks[block].indexOf('lighthouse shone');
  assert.ok(source.rangeForWord(block, start, start + 'lighthouse'.length));
  assert.deepEqual(offsets.start, ['light', 0]);
  assert.deepEqual(offsets.end, ['house shone. ', 5]);
  assert.equal(document.body.innerHTML, before);
  document.querySelector('em').textContent = 'green';
  assert.equal(source.rangeForWord(block, start, start + 'lighthouse'.length), null);
});

test('does not guess a range when extracted prose includes an unmappable block', () => {
  const document = parseHTML('<html><head><title>Loose text</title></head><body><article><p>' + prose +
    '</p><div>' + prose + '</div></article></body></html>').document;
  assert.equal(readArticlePlaybackSource(document), null);
});
