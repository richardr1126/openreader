import path from 'node:path';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import { DOMParser } from 'linkedom';
import type { OutlineEntry } from '@openreader/tts/chapters';
import {
  HYPHENATION_PATTERN,
  isStrippedGlyph,
  linkReplacement,
  URL_PATTERN,
} from '@openreader/tts/audio-text';
import { normalizeSourceText } from '@openreader/tts/segment-plan';
import type { OmittedRange } from '@openreader/tts/speech-text';

/**
 * One spine item's worker-extracted plain text. `index` is the 0-based spine
 * order (matches epub.js `section.index`); `href` is the manifest href resolved
 * relative to the OPF directory; `text` is the body text content — extracted
 * with the same DOM `body.textContent` semantics consumed by the browser's
 * direct CFI-range coordinate mapper, so normalized segment text (and therefore
 * audio identity + per-segment charOffsets) match the client byte-for-byte.
 */
export interface EpubSpineItemText {
  index: number;
  href: string;
  text: string;
  /**
   * The chapter body split into block-level chunks (paragraphs, headings, list
   * items, …) in document order. Concatenated they reconstruct `text`. Emitting
   * per-block TTS source units (instead of one whole-chapter unit) keeps plan
   * derivation linear — mirroring how PDF derives one source unit per layout
   * block — and avoids the O(n²) whole-book canonical remapping that froze the
   * worker on large EPUBs.
   */
  blocks: string[];
  /** Per-block omitted `[start, end)` ranges relative to `normalizeSourceText(block)`. */
  blockRubyRanges?: OmittedRange[][];
}

// Block-level elements whose boundaries split a chapter into TTS source units.
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'MAIN', 'NAV',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HGROUP',
  'LI', 'UL', 'OL', 'DL', 'DD', 'DT',
  'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION', 'CAPTION', 'ADDRESS',
  'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH',
  'DETAILS', 'SUMMARY',
]);

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

// Minimal structural view of a DOM node — linkedom's node types don't line up with
// TS's lib.dom `Element`/`Node`, and we only need these few members.
interface DomNodeLike {
  nodeType: number;
  textContent: string | null;
  firstChild: DomNodeLike | null;
  nextSibling: DomNodeLike | null;
  tagName?: string;
}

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

function rubyNodeText(node: DomNodeLike | null): string {
  if (!node) return '';
  if (node.nodeType === TEXT_NODE) return node.textContent ?? '';
  if (node.nodeType !== ELEMENT_NODE) return '';
  let s = '';
  for (let child = node.firstChild; child; child = child.nextSibling) s += rubyNodeText(child);
  return s;
}

interface BlockWithRubyFlags {
  text: string;
  omitFlags: Uint8Array;
}

function extractBlocksWithRuby(body: DomNodeLike): BlockWithRubyFlags[] {
  const blocks: BlockWithRubyFlags[] = [];
  let currentChars: string[] = [];
  let currentFlags: number[] = [];
  let currentKey: DomNodeLike | null | undefined = undefined;

  const flush = (): void => {
    if (currentChars.length) {
      const text = currentChars.join('');
      if (text.trim()) {
        blocks.push({ text, omitFlags: Uint8Array.from(currentFlags) });
      }
    }
    currentChars = [];
    currentFlags = [];
  };

  const emitText = (text: string, flag: number, nearestBlock: DomNodeLike | null): void => {
    if (!text) return;
    if (currentKey !== nearestBlock) {
      flush();
      currentKey = nearestBlock;
    }
    for (let i = 0; i < text.length; i += 1) {
      currentChars.push(text[i]);
      currentFlags.push(flag);
    }
  };

  const emitNode = (node: DomNodeLike, flag: number, nearestBlock: DomNodeLike | null): void => {
    if (node.nodeType === TEXT_NODE) {
      emitText(node.textContent ?? '', flag, nearestBlock);
      return;
    }
    if (node.nodeType !== ELEMENT_NODE) return;
    const tag = node.tagName ? node.tagName.toUpperCase() : '';
    const nextBlock = BLOCK_TAGS.has(tag) ? node : nearestBlock;
    if (tag === 'RUBY') {
      walkRuby(node, nextBlock);
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      emitNode(child, flag, nextBlock);
    }
  };

  const walkRuby = (rubyEl: DomNodeLike, nearestBlock: DomNodeLike | null): void => {
    const kids: DomNodeLike[] = [];
    let hasRtc = false;
    for (let child = rubyEl.firstChild; child; child = child.nextSibling) {
      kids.push(child);
      if (child.nodeType === ELEMENT_NODE && (child.tagName || '').toUpperCase() === 'RTC') hasRtc = true;
    }
    if (hasRtc) {
      for (const child of kids) {
        const tag = child.nodeType === ELEMENT_NODE ? (child.tagName || '').toUpperCase() : '';
        const omit = tag === 'RT' || tag === 'RP' || tag === 'RTC' ? 1 : 0;
        emitNode(child, omit, nearestBlock);
      }
      return;
    }

    let pendingItems: Array<{ node: DomNodeLike; isRp: boolean }> = [];
    const flushPendingAsBase = (): void => {
      for (const item of pendingItems) {
        emitNode(item.node, item.isRp ? 1 : 0, nearestBlock);
      }
      pendingItems = [];
    };

    for (const child of kids) {
      const tag = child.nodeType === ELEMENT_NODE ? (child.tagName || '').toUpperCase() : '';
      if (tag === 'RT') {
        const kana = isKanaReading(rubyNodeText(child));
        for (const item of pendingItems) {
          emitNode(item.node, item.isRp ? 1 : (kana ? 1 : 0), nearestBlock);
        }
        pendingItems = [];
        emitNode(child, kana ? 0 : 1, nearestBlock);
      } else if (tag === 'RP') {
        pendingItems.push({ node: child, isRp: true });
      } else {
        if (pendingItems.length && pendingItems.every((item) => item.isRp)) {
          flushPendingAsBase();
        }
        pendingItems.push({ node: child, isRp: false });
      }
    }
    flushPendingAsBase();
  };

  const walk = (node: DomNodeLike, nearestBlock: DomNodeLike | null): void => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === TEXT_NODE) {
        emitText(child.textContent ?? '', 0, nearestBlock);
      } else if (child.nodeType === ELEMENT_NODE) {
        const tag = child.tagName ? child.tagName.toUpperCase() : '';
        const nextBlock = BLOCK_TAGS.has(tag) ? child : nearestBlock;
        if (tag === 'RUBY') {
          walkRuby(child, nextBlock);
        } else {
          walk(child, nextBlock);
        }
      }
    }
  };

  walk(body, null);
  flush();
  return blocks;
}

function normalizeBlockWithRubyOmit(
  rawText: string,
  omitFlags: Uint8Array,
): { text: string; rubyOmittedRanges: OmittedRange[] } {
  if (omitFlags.length !== rawText.length) {
    return { text: normalizeSourceText(rawText), rubyOmittedRanges: [] };
  }
  let hasOmit = false;
  for (let i = 0; i < omitFlags.length; i += 1) {
    if (omitFlags[i]) {
      hasOmit = true;
      break;
    }
  }
  if (!hasOmit) {
    return { text: normalizeSourceText(rawText), rubyOmittedRanges: [] };
  }

  let s1 = '';
  const f1: number[] = [];
  {
    const re = new RegExp(URL_PATTERN.source, URL_PATTERN.flags.includes('g') ? URL_PATTERN.flags : `${URL_PATTERN.flags}g`);
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(rawText)) !== null) {
      for (let i = last; i < m.index; i += 1) {
        s1 += rawText[i];
        f1.push(omitFlags[i]);
      }
      const rep = linkReplacement(m[1]);
      for (let i = 0; i < rep.length; i += 1) {
        s1 += rep[i];
        f1.push(0);
      }
      last = m.index + m[0].length;
      if (m[0].length === 0) re.lastIndex += 1;
    }
    for (let i = last; i < rawText.length; i += 1) {
      s1 += rawText[i];
      f1.push(omitFlags[i]);
    }
  }

  let s2 = '';
  const f2: number[] = [];
  {
    const re = new RegExp(
      HYPHENATION_PATTERN.source,
      HYPHENATION_PATTERN.flags.includes('g') ? HYPHENATION_PATTERN.flags : `${HYPHENATION_PATTERN.flags}g`,
    );
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s1)) !== null) {
      for (let i = last; i < m.index; i += 1) {
        s2 += s1[i];
        f2.push(f1[i]);
      }
      const g1Start = m.index;
      const g1Len = m[1].length;
      const g2Start = m.index + m[0].length - m[2].length;
      const g2Len = m[2].length;
      for (let i = g1Start; i < g1Start + g1Len; i += 1) {
        s2 += s1[i];
        f2.push(f1[i]);
      }
      for (let i = g2Start; i < g2Start + g2Len; i += 1) {
        s2 += s1[i];
        f2.push(f1[i]);
      }
      last = m.index + m[0].length;
      if (m[0].length === 0) re.lastIndex += 1;
    }
    for (let i = last; i < s1.length; i += 1) {
      s2 += s1[i];
      f2.push(f1[i]);
    }
  }

  let out = '';
  const outFlags: number[] = [];
  let inSpace = false;
  for (let i = 0; i < s2.length; i += 1) {
    const ch = s2[i];
    if (isStrippedGlyph(ch)) continue;
    if (/\s/.test(ch)) {
      if (out.length === 0 || inSpace) continue;
      out += ' ';
      outFlags.push(0);
      inSpace = true;
    } else {
      out += ch;
      outFlags.push(f2[i]);
      inSpace = false;
    }
  }
  if (out.endsWith(' ')) {
    out = out.slice(0, -1);
    outFlags.pop();
  }

  const canonical = normalizeSourceText(rawText);
  if (out !== canonical) {
    return { text: canonical, rubyOmittedRanges: [] };
  }

  const ranges: OmittedRange[] = [];
  let start = -1;
  for (let i = 0; i < outFlags.length; i += 1) {
    if (outFlags[i]) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      ranges.push([start, i]);
      start = -1;
    }
  }
  if (start >= 0) ranges.push([start, outFlags.length]);
  return { text: out, rubyOmittedRanges: ranges };
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function resolveHref(opfDir: string, href: string): string {
  const joined = opfDir ? path.posix.join(opfDir, href) : href;
  return path.posix.normalize(joined);
}

/** A nav link is relative to the nav document itself, so a bare `#id` stays on it. */
function resolveNavHref(navPath: string, href: string): string {
  return href.startsWith('#') ? `${navPath}${href}` : resolveHref(path.posix.dirname(navPath), href);
}

/**
 * Parse an EPUB (raw bytes) and return each spine item's plain body text in
 * spine order. Mirrors epub.js: spine order comes from `<spine><itemref>`,
 * hrefs from the manifest, and text from `body.textContent`.
 */
export async function extractEpubSpine(bytes: Buffer | Uint8Array | ArrayBuffer): Promise<{ items: EpubSpineItemText[]; outline: OutlineEntry[] }> {
  const zip = await JSZip.loadAsync(bytes instanceof ArrayBuffer ? Buffer.from(bytes) : bytes);

  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) throw new Error('EPUB container.xml not found');
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true });

  const container = parser.parse(await containerFile.async('string')) as Record<string, unknown>;
  const rootfiles = asArray((container.container as Record<string, unknown> | undefined)?.rootfiles as never)
    .flatMap((node) => asArray((node as Record<string, unknown>).rootfile as never)) as Array<Record<string, unknown>>;
  const opfPath = rootfiles.map((rf) => rf['@_full-path']).find((p): p is string => typeof p === 'string' && !!p);
  if (!opfPath) throw new Error('EPUB OPF rootfile path missing');

  const opfFile = zip.file(opfPath) ?? zip.file(decodeURI(opfPath));
  if (!opfFile) throw new Error(`EPUB OPF not found at ${opfPath}`);
  const opfDir = path.posix.dirname(opfPath);
  const opfDirSegment = opfDir === '.' ? '' : opfDir;

  const pkg = (parser.parse(await opfFile.async('string')) as Record<string, unknown>).package as Record<string, unknown> | undefined;
  if (!pkg) throw new Error('EPUB OPF package element missing');

  const manifestItems = asArray((pkg.manifest as Record<string, unknown> | undefined)?.item as never) as Array<Record<string, unknown>>;
  const hrefById = new Map<string, string>();
  for (const item of manifestItems) {
    const id = item['@_id'];
    const href = item['@_href'];
    if (typeof id === 'string' && typeof href === 'string') hrefById.set(id, href);
  }

  const itemrefs = asArray((pkg.spine as Record<string, unknown> | undefined)?.itemref as never) as Array<Record<string, unknown>>;

  const outline: OutlineEntry[] = [];
  const navItem = manifestItems.find(item => String(item['@_properties'] ?? '').split(/\s+/).includes('nav'));
  const ncxId = (pkg.spine as Record<string, unknown> | undefined)?.['@_toc'];
  const ncxItem = manifestItems.find(item => item['@_id'] === ncxId)
    ?? manifestItems.find(item => item['@_media-type'] === 'application/x-dtbncx+xml');
  const navigation = async (item: Record<string, unknown> | undefined, ncx: boolean) => {
    if (typeof item?.['@_href'] !== 'string') return;
    const navPath = resolveHref(opfDirSegment, item['@_href']);
    const file = zip.file(navPath) ?? zip.file(decodeURI(navPath));
    if (!file) return;
    const doc = new DOMParser().parseFromString(await file.async('string'), ncx ? 'text/xml' : 'text/html') as unknown as Document;
    if (ncx) {
      const visit = (nodes: Iterable<Element>, depth: number) => {
        for (const node of nodes) {
          const content = Array.from(node.children).find(child => child.localName.toLowerCase() === 'content');
          const label = Array.from(node.children).find(child => child.localName.toLowerCase() === 'navlabel');
          const href = content?.getAttribute('src');
          const title = label?.textContent?.trim();
          if (href && title) outline.push({ title, depth, target: { readerType: 'epub', href: resolveNavHref(navPath, href) } });
          visit(Array.from(node.children).filter(child => child.localName.toLowerCase() === 'navpoint'), depth + 1);
        }
      };
      const map = doc.querySelector('navMap, navmap');
      if (map) visit(Array.from(map.children).filter(child => child.localName.toLowerCase() === 'navpoint') as unknown as Element[], 0);
    } else {
      const nav = Array.from(doc.querySelectorAll('nav')).find(node =>
        (node.getAttribute('epub:type') ?? node.getAttribute('role') ?? '').split(/\s+/).some(type => type === 'toc' || type === 'doc-toc'));
      for (const anchor of Array.from(nav?.querySelectorAll('a[href]') ?? [])) {
        const href = anchor.getAttribute('href');
        const title = anchor.textContent?.trim();
        let depth = -1;
        for (let parent = anchor.parentElement; parent && parent !== nav; parent = parent.parentElement) {
          if (parent.localName === 'ol' || parent.localName === 'ul') depth += 1;
        }
        if (href && title) outline.push({ title, depth: Math.max(0, depth), target: { readerType: 'epub', href: resolveNavHref(navPath, href) } });
      }
    }
  };
  await navigation(navItem, false);
  if (!outline.length) await navigation(ncxItem, true);

  const out: EpubSpineItemText[] = [];
  for (let index = 0; index < itemrefs.length; index += 1) {
    const idref = itemrefs[index]['@_idref'];
    if (typeof idref !== 'string') continue;
    const href = hrefById.get(idref);
    if (!href) continue;
    const full = resolveHref(opfDirSegment, href);
    const file = zip.file(full) ?? zip.file(decodeURI(full));
    if (!file) continue;
    const html = await file.async('string');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const bodyEl = (doc.body ?? doc.documentElement) as unknown as DomNodeLike | null;
    const text = bodyEl?.textContent ?? '';
    const rubyBlocks = bodyEl ? extractBlocksWithRuby(bodyEl) : [];
    const blocks = rubyBlocks.map((b) => b.text);
    const blockRubyRanges = rubyBlocks.map((b) => normalizeBlockWithRubyOmit(b.text, b.omitFlags).rubyOmittedRanges);
    out.push({
      index,
      href,
      text,
      blocks: blocks.length ? blocks : (text.trim() ? [text] : []),
      blockRubyRanges: blocks.length ? blockRubyRanges : [],
    });
  }
  return { items: out, outline };
}
