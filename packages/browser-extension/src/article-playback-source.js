import { Readability } from '@mozilla/readability';
import { articleMarkdown, prepareArticleImages, webUrl } from './capture-model.js';

const SOURCE = 'data-openreader-source';
const BLOCKS = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, figcaption, td, th';
const OMIT = 'script, style, noscript, iframe, form, input, textarea, select, video, audio, svg, [hidden], [aria-hidden="true"], [contenteditable="true"]';
const MAX_NODES = 30_000;
const MAX_WORD_RANGE = 240;

// Build a UTF-16 offset map without normalizing spelling or punctuation.
// Collapsed whitespace is included in speech, but words retain their exact DOM offsets.
function readText(element, mapOffsets = false, include = () => true) {
  let text = '';
  const locations = [];
  let space = false;
  function visit(node) {
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? '';
      for (let i = 0; i < value.length; i += 1) {
        if (/\s/u.test(value[i])) {
          space = text.length > 0;
          continue;
        }
        if (space) {
          text += ' ';
          if (mapOffsets) locations.push(null);
          space = false;
        }
        text += value[i];
        if (mapOffsets) locations.push({ node, offset: i });
      }
      return;
    }
    if (node.nodeType !== 1 || node.matches(OMIT) || !include(node)) return;
    if (node.localName === 'br') {
      space = text.length > 0;
      return;
    }
    for (const child of node.childNodes) visit(child);
  }
  visit(element);
  return { text, locations };
}

function visible(element) {
  if (element.closest(OMIT)) return false;
  const view = element.ownerDocument.defaultView;
  if (typeof element.getClientRects === 'function' && element.getClientRects().length === 0) return false;
  return !view?.getComputedStyle || view.getComputedStyle(element).visibility === 'visible';
}

// Readability has a detached clone and can't see styles from the original
// page, such as an anti-scraping notice hidden by a site stylesheet.
function visibleStyle(element) {
  const view = element.ownerDocument.defaultView;
  if (!view?.getComputedStyle) return true;
  const style = view.getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse'
    && style.opacity !== '0';
}

const withoutWhitespace = (value) => value.replace(/\s/gu, '');

/**
 * Uses the same extraction engine as Save, but keeps verified live text
 * ranges and never turns the article into editable Markdown. Returning null
 * means that this page cannot offer reliable on-page highlighting.
 */
export function readArticlePlaybackSource(document) {
  const originals = document.querySelectorAll(BLOCKS);
  if (originals.length === 0 || originals.length > MAX_NODES) return null;
  const liveChildren = document.body?.querySelectorAll('*');
  if (!liveChildren || liveChildren.length > MAX_NODES) return null;
  const copy = document.cloneNode(true);
  const clonedChildren = copy.body?.querySelectorAll('*');
  if (!clonedChildren || clonedChildren.length !== liveChildren.length) return null;
  for (const node of copy.querySelectorAll('[' + SOURCE + ']')) node.removeAttribute(SOURCE);
  copy.querySelectorAll(BLOCKS).forEach((node, index) => node.setAttribute(SOURCE, String(index)));
  // Use this same cleaned clone for the saved text and the range mapping.
  // A detached Readability clone alone sees site text hidden by CSS.
  const url = webUrl(document.URL);
  const base = webUrl(document.baseURI) || url;
  if (base) prepareArticleImages(document, copy, base);
  copy.querySelectorAll(OMIT).forEach(node => node.remove());
  liveChildren.forEach((node, index) => {
    const clone = clonedChildren[index];
    if (clone.isConnected && !visibleStyle(node)) clone.remove();
  });
  let article;
  try {
    article = new Readability(copy, { maxElemsToParse: MAX_NODES, serializer: node => node }).parse();
  } catch {
    return null;
  }
  if (!article?.content?.querySelectorAll) return null;
  const seen = new Set();
  const blocks = [];
  for (const element of article.content.querySelectorAll('[' + SOURCE + ']')) {
    if (element.querySelector('[' + SOURCE + ']')) continue;
    const id = element.getAttribute(SOURCE);
    const original = originals[Number(id)];
    const text = readText(element).text;
    if (!text) continue;
    if (seen.has(id) || !original || !visible(original) || readText(original, false, visibleStyle).text !== text) return null;
    seen.add(id);
    blocks.push({ text, original });
  }
  if (!blocks.length || withoutWhitespace(blocks.map(block => block.text).join('')) !== withoutWhitespace(article.content.textContent ?? '')) {
    return null;
  }
  function rangeForText(block, start, end) {
    const source = blocks[block];
    if (!source?.original.isConnected || !visible(source.original) || !Number.isInteger(start) || !Number.isInteger(end)
        || start < 0 || end <= start || end > source.text.length) return null;
    const { text, locations } = readText(source.original, true, visibleStyle);
    const first = locations[start], last = locations[end - 1];
    if (source.text !== text || !first || !last) return null;
    const range = document.createRange();
    range.setStart(first.node, first.offset);
    range.setEnd(last.node, last.offset + 1);
    return range;
  }

  return {
    title: article.title?.trim() || document.title,
    language: article.lang || document.documentElement.lang || undefined,
    blocks: blocks.map(({ text }) => text),
    markdown: url ? articleMarkdown(article.content.innerHTML, url, base) : null,
    rangeForText,
    rangeForWord(block, start, end) {
      return end - start <= MAX_WORD_RANGE ? rangeForText(block, start, end) : null;
    },
  };
}
