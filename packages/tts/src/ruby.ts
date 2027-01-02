/** Semantic ruby selection shared by EPUB and safe Markdown markup. */
import { isStrippedGlyph, preprocessSentenceForAudio, URL_PATTERN } from '@openreader/tts/audio-text';
import { normalizeMappedChars } from '@openreader/tts/mapped-audio-text';
import type { OmittedRange } from './speech-text';

const KANA_HAS_LETTER_RE = /[\u3041-\u3096\u30A1-\u30FA\uFF66-\uFF9D]/;
const KANA_ALLOWED_RE = /^[\u3040-\u309F\u30A0-\u30FF\uFF66-\uFF9F\u30FC\u30FB\uFF65\u3099\u309A\u3000\s]+$/;
const KANA_REJECT_RE = /[A-Za-z0-9\u4E00-\u9FFF\u3400-\u4DBF]/;

function isKanaReading(rtText: string): boolean {
  const t = rtText.trim();
  if (!t) return false;
  if (!KANA_HAS_LETTER_RE.test(t)) return false;
  if (KANA_REJECT_RE.test(t)) return false;
  return KANA_ALLOWED_RE.test(t);
}


/** Select omitted direct children of a ruby without changing their order. */
export function selectRubyOmissions<T>(
  kids: readonly T[], tagOf: (node: T) => string, nodeText: (node: T) => string,
): Set<T> {
  const omitted = new Set<T>();
  const isAnnotation = (node: T) => ['RT', 'RP', 'RTC'].includes(tagOf(node));
  const bases = kids.filter(child => !isAnnotation(child) && nodeText(child).trim());
  const readings = kids.filter(child => tagOf(child) === 'RT');
  if (!bases.length) {
    // A malformed ruby with no base must not discard its only readable text.
    for (const child of kids) if (tagOf(child) === 'RP') omitted.add(child);
    return omitted;
  }
  const firstReading = kids.findIndex(child => tagOf(child) === 'RT');
  const groupedBases = readings.length > 1 && bases.length > 1
    && kids.slice(firstReading).every(child => isAnnotation(child) || !nodeText(child).trim());
  const complex = kids.some(child => tagOf(child) === 'RTC');
  // Grouped explicit bases precede their readings in source order. Keeping
  // one base and a different reading would reverse the spoken order. In
  // ambiguous/mixed groups retain all bases rather than lose or reorder text.
  if (complex || groupedBases) {
    const allKana = !complex && bases.every(child => tagOf(child) === 'RB')
      && readings.length === bases.length && readings.every(child => isKanaReading(nodeText(child)));
    for (const child of kids) if (allKana ? tagOf(child) !== 'RT' : isAnnotation(child)) omitted.add(child);
    return omitted;
  }
  let pending: T[] = [];
  for (let i = 0; i < kids.length; i += 1) {
    const child = kids[i];
    const tag = tagOf(child);
    if (tag === 'RT') {
      // Consecutive readings can describe a single preceding base. Consume
      // them together, including intervening fallback delimiters/formatting
      // whitespace, instead of dropping later syllables after pending clears.
      const annotations = [child];
      const separators: T[] = [];
      let lastReading = i;
      for (let j = i + 1; j < kids.length; j += 1) {
        const next = kids[j];
        if (tagOf(next) === 'RT') {
          annotations.push(next);
          for (const separator of separators) omitted.add(separator);
          separators.length = 0;
          lastReading = j;
        } else if (tagOf(next) === 'RP' || !nodeText(next).trim()) {
          separators.push(next);
        } else break;
      }
      i = lastReading;
      const kana = pending.some(item => tagOf(item) !== 'RP' && nodeText(item).trim())
        && annotations.every(item => isKanaReading(nodeText(item)));
      if (kana) for (const item of pending) omitted.add(item);
      else for (const item of annotations) omitted.add(item);
      pending = [];
    } else if (tag === 'RP') {
      omitted.add(child);
    } else {
      pending.push(child);
    }
  }
  return omitted;
}

/** Project markup ownership through the same position-preserving canonical
 * normalizer the rendered reader uses. No third copy of URL/hyphenation rules. */
export function normalizedRubyOmittedRanges(rawText: string, omittedRawRanges: OmittedRange[]): OmittedRange[] {
  if (!omittedRawRanges.length) return [];
  const omitFlags = new Uint8Array(rawText.length);
  for (const [start, end] of omittedRawRanges) omitFlags.fill(1, start, end);

  // URL replacements are synthetic prose. Omit a wholly annotated URL, but
  // preserve a partly annotated URL as a whole rather than mangle its text.
  for (const match of rawText.matchAll(new RegExp(URL_PATTERN.source, URL_PATTERN.flags))) {
    const start = match.index;
    const end = start + match[0].length;
    if (!omitFlags.subarray(start, end).every(Boolean)) omitFlags.fill(0, start, end);
  }

  // A collapsed space represents the entire whitespace run, including any
  // decorative glyphs that the normalizer drops. Keep that space if any of
  // its source whitespace belongs to retained text.
  for (let i = 0; i < rawText.length;) {
    if (!/\s/u.test(rawText[i])) { i += 1; continue; }
    const start = i;
    let retained = false;
    while (i < rawText.length && (/\s/u.test(rawText[i]) || isStrippedGlyph(rawText[i]))) {
      if (/\s/u.test(rawText[i]) && !omitFlags[i]) retained = true;
      i += 1;
    }
    if (retained) omitFlags.fill(0, start, i);
  }

  const mapped = normalizeMappedChars(Array.from({ length: rawText.length }, (_, pos) => ({ char: rawText[pos], pos })));
  if (mapped.map(token => token.char).join('') !== preprocessSentenceForAudio(rawText)) return [];

  const ranges: OmittedRange[] = [];
  for (let i = 0; i < mapped.length; i += 1) {
    if (!omitFlags[mapped[i].pos]) continue;
    const previous = ranges[ranges.length - 1];
    if (previous && previous[1] === i) previous[1] += 1;
    else ranges.push([i, i + 1]);
  }
  return ranges;
}

export const RUBY_TAGS = new Set(['ruby', 'rb', 'rt', 'rp', 'rtc']);

interface RubyDomNode {
  nodeType: number;
  textContent: string | null;
  tagName?: string;
  firstChild: RubyDomNode | null;
  nextSibling: RubyDomNode | null;
}

/** CommonMark emphasis delimiters adjacent to raw ruby tags can be printed
 * literally between CJK words. Preserve clean semantic text for these edge
 * cases rather than emitting unusable formatting. Shared by both importers. */
export function rubyAtEmphasisEdge(node: RubyDomNode): boolean {
  if (!['strong', 'b', 'em', 'i'].includes(node.tagName?.toLowerCase() ?? '')) return false;
  // Walk either edge through transparent wrappers, ignoring comments and
  // whitespace. Other visible content stops the walk, so ordinary emphasis
  // containing ruby in the middle keeps its formatting. Iterative traversal
  // also handles deeply nested imported markup without recursive stack growth.
  const edgeIsRuby = (last: boolean): boolean => {
    const pending: RubyDomNode[] = [];
    const pushChildren = (parent: RubyDomNode) => {
      const children: RubyDomNode[] = [];
      for (let child = parent.firstChild; child; child = child.nextSibling) children.push(child);
      if (last) {
        for (const child of children) pending.push(child);
      } else {
        for (let i = children.length - 1; i >= 0; i -= 1) pending.push(children[i]);
      }
    };
    pushChildren(node);
    while (pending.length) {
      const child = pending.pop()!;
      if (child.nodeType === 3) {
        if (child.textContent?.trim()) return false;
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName?.toLowerCase() ?? '';
      if (tag === 'ruby') {
        if (child.textContent?.trim()) return true;
        continue;
      }
      if (['script', 'style', 'iframe', 'noscript'].includes(tag)) continue;
      // These elements have their own Markdown representation and therefore
      // are not transparent, even without a text child.
      if (['img', 'picture', 'br', 'hr', 'code', 'pre'].includes(tag)) return false;
      pushChildren(child);
    }
    return false;
  };
  return edgeIsRuby(false) || edgeIsRuby(true);
}

/** Web/article imports keep only these semantic tags and inert text. Drop
 * attributes and all unrelated markup (including active content). */
export function serializeRubyMarkup(node: RubyDomNode): string {
  if (node.nodeType === 3) {
    // Numeric references prevent Markdown from interpreting literal DOM text
    // as formatting, links, code or raw HTML. mdast decodes these back to text.
    return (node.textContent ?? '').replace(/[&<>!#*_`~\\|\[\]]/g, char => `&#${char.charCodeAt(0)};`);
  }
  if (node.nodeType !== 1) return '';
  const tag = node.tagName?.toLowerCase() ?? '';
  if (tag === 'script' || tag === 'style' || tag === 'iframe' || tag === 'noscript') return '';
  let children = '';
  for (let child = node.firstChild; child; child = child.nextSibling) children += serializeRubyMarkup(child);
  return RUBY_TAGS.has(tag) ? `<${tag}>${children}</${tag}>` : children;
}
