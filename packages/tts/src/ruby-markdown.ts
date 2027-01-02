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

/** GFM recognizes bare links in the viewer. They are ordinary text in the
 * non-GFM worker parse. Flatten only generated bare links (matching child
 * positions, or both absent for decoded entities), never explicit links. */
function rubyTextNode(node: Node): Node | null {
  if (node.type === 'text') return node;
  if (node.type !== 'link' || node.children?.length !== 1 || node.children[0].type !== 'text') return null;
  const child = node.children[0];
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start !== child.position?.start.offset || end !== child.position?.end.offset) return null;
  return child;
}

/** Convert a balanced inline ruby group only. Ordinary raw HTML is still
 * escaped by ReactMarkdown; attributes are never transferred to HAST. */
function transformGroup(children: Node[], start: number, end: number): { node: Node; end: number } | null {
  const stack: Node[] = [];
  for (let i = start; i < end; i += 1) {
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
      const text = rubyTextNode(child);
      if (!text) return null;
      stack[stack.length - 1]?.children?.push(text);
    }
  }
  return null;
}

/** Find structurally valid ruby groups in one sibling pass. A failed outer
 * group does not hide any already-closed valid inner group. A depth cap keeps
 * pathological imported markup from constructing a recursive renderer tree. */
function balancedRubyGroups(children: Node[]): Map<number, number> {
  const groups = new Map<number, number>();
  const stack: Array<{ start: number; tag: string; valid: boolean; depth: number }> = [];
  for (let i = 0; i < children.length; i += 1) {
    const token = tagToken(children[i]);
    if (!token) {
      if (stack.length && !rubyTextNode(children[i])) stack[stack.length - 1].valid = false;
      continue;
    }
    if (!token.closing) {
      stack.push({ start: i, tag: token.tag, valid: true, depth: 1 });
      continue;
    }
    const current = stack.pop();
    if (!current || current.tag !== token.tag) {
      stack.length = 0;
      continue;
    }
    const valid = current.valid && current.depth <= 64;
    if (valid && token.tag === 'ruby') groups.set(current.start, i + 1);
    const parent = stack[stack.length - 1];
    if (parent) {
      parent.valid &&= valid;
      parent.depth = Math.max(parent.depth, current.depth + 1);
    }
  }
  return groups;
}

function transformRuby(node: Node): void {
  if (!node.children) return;
  const groups = balancedRubyGroups(node.children);
  const children: Node[] = [];
  for (let i = 0; i < node.children.length;) {
    const child = node.children[i];
    const end = groups.get(i);
    if (end !== undefined) {
      const group = transformGroup(node.children, i, end);
      if (group) {
        children.push(group.node);
        i = group.end;
        continue;
      }
    }
    transformRuby(child);
    children.push(child);
    i += 1;
  }
  node.children = children;
}

/** A narrow remark transform, not a general raw HTML parser. */
export function remarkRuby() {
  return (tree: unknown, file: { value: string | Uint8Array }) => {
    const source = typeof file.value === 'string' ? file.value : new TextDecoder().decode(file.value);
    if (/<ruby[\s>]/i.test(source)) transformRuby(tree as Node);
  };
}

function nodeText(node: Node): string {
  return node.value ?? node.children?.map(nodeText).join('') ?? '';
}

/** Protect only valid semantic ruby from the existing Markdown text-stripper.
 * Text nodes have already decoded entities and escapes in mdast. Restore
 * afterwards, so literal Markdown punctuation and angle brackets stay text. */
export function protectRubyMarkdownText(raw: string): { text: string; restore: (text: string) => string } {
  if (!/<ruby[\s>]/i.test(raw) || /[\uE002\uE003]/u.test(raw)) return { text: raw, restore: text => text };
  const root = fromMarkdown(raw) as Node;
  transformRuby(root);
  const groups: Array<{ start: number; end: number; text: string }> = [];
  const collect = (node: Node) => {
    if (node.type === 'rubyMarkup' && node.data?.hName === 'ruby') {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) groups.push({ start, end, text: nodeText(node) });
    } else node.children?.forEach(collect);
  };
  collect(root);
  if (!groups.length) return { text: raw, restore: text => text };
  let cursor = 0;
  const parts = groups.map((group, index) => {
    const part = raw.slice(cursor, group.start) + '\uE002' + index + '\uE003';
    cursor = group.end;
    return part;
  });
  parts.push(raw.slice(cursor));
  return { text: parts.join(''), restore: text => text.replace(/\uE002(\d+)\uE003/g, (_match, i) => groups[Number(i)]?.text ?? '') };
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
  transformRuby(root);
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
