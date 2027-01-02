import { fromMarkdown } from 'mdast-util-from-markdown';
import { preprocessSentenceForAudio } from './audio-text';
import { normalizedRubyOmittedRanges, RUBY_TAGS, selectRubyOmissions } from './ruby';
import type { OmittedRange } from './speech-text';

type Point = { offset?: number };
type Node = {
  type: string;
  value?: string;
  children?: Node[];
  data?: { hName?: string };
  position?: { start: Point; end: Point };
};

function tagToken(node: Node): { tag: string; closing: boolean } | null {
  if (node.type !== 'html') return null;
  const match = /^<(\/?)([a-z]+)(?:\s+[^<>]*?)?\s*>$/i.exec(node.value ?? '');
  const tag = match?.[2]?.toLowerCase();
  if (!tag || !RUBY_TAGS.has(tag) || !match || /\/\s*>$/.test(node.value ?? '')) return null;
  return { tag, closing: Boolean(match[1]) };
}

/** Convert a balanced inline ruby group only. Ordinary raw HTML is still
 * escaped by ReactMarkdown; attributes are never transferred to HAST. */
function transformGroup(children: Node[], start: number, source: string): { node: Node; end: number } | null {
  const stack: Node[] = [];
  for (let i = start; i < children.length; i += 1) {
    const child = children[i];
    const token = tagToken(child);
    if (token) {
      if (!token.closing) {
        const node: Node = { type: 'rubyMarkup', data: { hName: token.tag }, children: [], position: child.position };
        stack[stack.length - 1]?.children?.push(node);
        stack.push(node);
      } else {
        const current = stack.pop();
        if (!current || current.data?.hName !== token.tag) return null;
        if (!current.position || !child.position) return null;
        current.position = { start: current.position.start, end: child.position.end };
        if (!stack.length) return { node: current, end: i + 1 };
      }
    } else {
      // This deliberately supports simple semantic inline ruby and nested
      // ruby, not a raw HTML subtree or arbitrary Markdown inside it.
      const a = child.position?.start.offset;
      const b = child.position?.end.offset;
      if (child.type !== 'text' || a === undefined || b === undefined || source.slice(a, b) !== child.value) return null;
      stack[stack.length - 1]?.children?.push(child);
    }
  }
  return null;
}

function transformRuby(node: Node, source: string): void {
  if (!node.children) return;
  const children: Node[] = [];
  for (let i = 0; i < node.children.length;) {
    const child = node.children[i];
    const token = tagToken(child);
    if (token?.tag === 'ruby' && !token.closing) {
      const group = transformGroup(node.children, i, source);
      if (group) {
        children.push(group.node);
        i = group.end;
        continue;
      }
    }
    transformRuby(child, source);
    children.push(child);
    i += 1;
  }
  node.children = children;
}

/** A narrow remark transform, not a general raw HTML parser. */
export function remarkRuby() {
  return (tree: unknown, file: { value: string | Uint8Array }) => {
    const source = typeof file.value === 'string' ? file.value : new TextDecoder().decode(file.value);
    if (/<ruby[\s>]/i.test(source)) transformRuby(tree as Node, source);
  };
}

function nodeText(node: Node): string {
  return node.value ?? node.children?.map(nodeText).join('') ?? '';
}

function rawRubyRanges(node: Node, ranges: OmittedRange[]): void {
  if (!node.children) return;
  const omitted = node.type === 'rubyMarkup' && node.data?.hName === 'ruby'
    ? selectRubyOmissions(node.children, child => child.data?.hName?.toUpperCase() ?? '', nodeText)
    : new Set<Node>();
  for (const child of node.children) {
    if (omitted.has(child)) {
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      if (start !== undefined && end !== undefined && start < end) ranges.push([start, end]);
    } else rawRubyRanges(child, ranges);
  }
}

/** Carry semantic omissions through the existing plain-text block parser,
 * then verify that the result reconstructs the exact released source text.
 * Markers are temporary positions, never persisted or sent to TTS. */
export function markdownRubyOmittedRanges(
  raw: string, plainText: string, toPlainText: (raw: string) => string,
): OmittedRange[] {
  if (!/<ruby[\s>]/i.test(raw) || /[\uE000\uE001]/u.test(raw)) return [];
  const root = fromMarkdown(raw) as Node;
  transformRuby(root, raw);
  const ranges: OmittedRange[] = [];
  rawRubyRanges(root, ranges);
  if (!ranges.length) return [];
  let marked = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    marked += raw.slice(cursor, start) + '\uE000' + raw.slice(start, end) + '\uE001';
    cursor = end;
  }
  marked += raw.slice(cursor);
  const markerText = toPlainText(marked);
  let plain = '';
  let start: number | null = null;
  const plainRanges: OmittedRange[] = [];
  for (const char of markerText) {
    if (char === '\uE000') {
      if (start !== null) return [];
      start = plain.length;
    } else if (char === '\uE001') {
      if (start === null) return [];
      plainRanges.push([start, plain.length]);
      start = null;
    } else plain += char;
  }
  if (start !== null || plainRanges.length !== ranges.length
    || preprocessSentenceForAudio(plain) !== preprocessSentenceForAudio(plainText)) return [];
  return normalizedRubyOmittedRanges(plain, plainRanges);
}
