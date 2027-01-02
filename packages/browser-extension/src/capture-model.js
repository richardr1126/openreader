import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { rubyAtEmphasisEdge, serializeRubyMarkup } from '@openreader/tts/ruby';

export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export function webUrl(value) {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    return url;
  } catch { return null; }
}

function resolveWebUrl(value, base) {
  if (!value?.trim()) return null;
  try { return webUrl(new URL(value, base).href); }
  catch { return null; }
}

// Resolve images from the already-open tab without fetching them. Keep picture
// selections and common lazy sources, but not known tiny pixels or local URLs.
export function prepareArticleImages(doc, clone, base) {
  const originals = doc.querySelectorAll('img');
  clone.querySelectorAll('img').forEach((image, index) => {
    const original = originals[index];
    const current = original?.currentSrc;
    const tiny = (value) => value > 0 && value <= 2;
    const loadedTiny = tiny(original?.naturalWidth) || tiny(original?.naturalHeight);
    const sizedTiny = ['width', 'height'].some(attr => /^\s*[12](?:px)?\s*$/i.test(image.getAttribute(attr) ?? ''));
    const loaded = original?.complete && original.naturalWidth > 0 && !loadedTiny ? current : null;
    const candidates = [loaded, image.getAttribute('data-src'), image.getAttribute('data-original'), image.getAttribute('data-lazy-src'),
      loadedTiny ? null : current, loadedTiny ? null : image.getAttribute('src')];
    const url = candidates.map(value => resolveWebUrl(value, base)).find(Boolean);
    if (!url || sizedTiny || image.hasAttribute('hidden')) {
      image.remove();
      return;
    }
    image.setAttribute('src', url.href);
    image.removeAttribute('srcset');
  });
  clone.querySelectorAll('picture source').forEach(node => node.remove());
}

export function extractPage(doc, href, selectedText = '', extractArticle = true) {
  const normalizedSelection = selectedText.trim();
  const source = webUrl(href);
  if (!source) throw new Error('This page cannot be imported. Open a normal web page or choose a PDF file.');
  const page = { url: source.href, title: doc.title.trim() || source.hostname, selection: normalizedSelection };
  if (!extractArticle) return { ...page, article: '' };
  const clone = doc.cloneNode(true);
  const base = webUrl(doc.baseURI) || source;
  prepareArticleImages(doc, clone, base);
  clone.querySelectorAll('script, style, noscript, iframe, form, input, textarea, select, video, audio').forEach(node => node.remove());
  const parsed = (() => {
    try { return new Readability(clone, { maxElemsToParse: 30000 }).parse(); } catch { return null; }
  })();
  if (!parsed?.content) return { ...page, article: '' };
  return { ...page, title: parsed.title?.trim() || page.title, article: articleMarkdown(parsed.content, source, base) };
}

export function articleMarkdown(content, source, base = source) {
  const toMarkdown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  toMarkdown.remove(['video', 'audio', 'iframe', 'script', 'style']);
  toMarkdown.addRule('semantic-ruby', {
    filter: 'ruby',
    replacement: (_content, node) => serializeRubyMarkup(node),
  });
  toMarkdown.addRule('ruby-emphasis-edge', {
    filter: rubyAtEmphasisEdge,
    replacement: content => content,
  });
  toMarkdown.addRule('article-image', {
    filter: 'img',
    replacement(_text, node) {
      const url = resolveWebUrl(node.getAttribute('src'), base);
      if (!url) return '';
      const alt = (node.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim()
        .replaceAll('&', '&amp;').replaceAll('\\', '\\\\').replaceAll('[', '\\[').replaceAll(']', '\\]');
      return '![' + alt + '](' + markdownUrl(url.href).replaceAll('&', '&amp;') + ')';
    },
  });
  toMarkdown.addRule('article-caption', {
    filter: 'figcaption',
    replacement(text) { return text.trim() ? '\n\n' + text.trim() + '\n\n' : ''; },
  });
  toMarkdown.addRule('safe-link', {
    filter: 'a',
    replacement(text, node) {
      const link = node.getAttribute('href');
      if (!link || !text.trim()) return text;
      try {
        const url = webUrl(new URL(link, source).href);
        return url ? '[' + text + '](' + markdownUrl(url.href) + ')' : text;
      } catch { return text; }
    },
  });
  return toMarkdown.turndown(content).trim();
}

const markdownUrl = url => url.replaceAll('(', '%28').replaceAll(')', '%29').replaceAll('<', '%3C').replaceAll('>', '%3E');
export function createImport({ mode, name, text, url, folderId, uploadId }) {
  const link = webUrl(url);
  const body = { folderId: folderId || null };
  const title = name?.trim().replace(/[\u0000-\u001f\u007f/\\]/g, ' ').slice(0, 180);
  if (mode === 'file') return { ...body, source: { type: 'upload', uploadId } };
  if (mode === 'link' || mode === 'pdf') {
    if (!link) throw new Error('Enter a valid web link.');
    return { ...body, ...(title ? { name: title } : {}), source: { type: 'url', url: link.href } };
  }
  if (!text?.trim()) throw new Error('There’s no text to save. Select some text or save the link instead.');
  const content = text.trim() + (link ? '\n\nSource: [Original page](' + markdownUrl(link.href) + ')\n' : '\n');
  if (new TextEncoder().encode(content).length > MAX_TEXT_BYTES) {
    throw new Error('The capture exceeds the 2 MB limit. Try saving a smaller selection.');
  }
  return { ...body, name: (title || 'Web capture').replace(/\.(md|markdown|txt)$/i, '') + '.md', source: { type: 'text', text: content } };
}
