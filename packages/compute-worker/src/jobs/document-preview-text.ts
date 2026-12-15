import { createCanvas, GlobalFonts, type SKRSContext2D } from '@napi-rs/canvas';
import { documentPreviewWidth } from '../operations/keys';
import { resolveWorkerPath } from '../worker-paths';
import type { RenderedDocumentPreview } from './document-preview-render';

/**
 * A text or Markdown document's cover: its opening drawn as a printed page that
 * fills the whole card, so the library's name bar sits over text as it sits
 * over a book cover. Markdown is reduced to headings, paragraphs, list items,
 * quotes and code; links keep their words and images are dropped.
 */

const FONT_FAMILY = 'OpenReader Figtree';
const SOURCE_BYTES = 64 * 1024;
const JPEG_QUALITY = 82;
const PAPER = '#faf8f4';
const INK = '#1f1f23';
const MUTED = '#5f5f68';

type Block = { kind: 'heading'; level: number; text: string } | { kind: 'para' | 'quote' | 'item' | 'code'; text: string };

let fontRegistered = false;
function ensureFont(): void {
  if (fontRegistered) return;
  GlobalFonts.registerFromPath(resolveWorkerPath('jobs', 'assets', 'figtree.ttf'), FONT_FAMILY);
  fontRegistered = true;
}

function inlineText(line: string): string {
  // Code spans stay literal: each is set aside while the other markup is removed.
  const spans: string[] = [];
  return line
    .replace(/[\uE000\uE001]/g, '')
    .replace(/`([^`]*)`/g, (_, code: string) => `\uE000${spans.push(code) - 1}\uE001`)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/<(https?:\/\/[^>]+)>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1$2')
    .replace(/(^|[^\w])_(?!\s)([^_]+?)_(?!\w)/g, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/\uE000(\d+)\uE001/g, (_, index: string) => spans[Number(index)] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function markdownBlocks(source: string): Block[] {
  const lines = source.replace(/^﻿/, '').replace(/^---\r?\n[\s\S]*?\r?\n(---|\.\.\.)\r?\n/, '').split(/\r?\n/);
  const blocks: Block[] = [];
  let para: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const text = inlineText(para.join(' '));
    if (text) blocks.push({ kind: 'para', text });
    para = [];
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    // A fence closes only on the same marker, at least as long, with nothing after it.
    if (fenceMatch && (fence
      ? fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length && !fenceMatch[2].trim()
      : !(fenceMatch[1][0] === '`' && fenceMatch[2].includes('`')))) {
      flush();
      fence = fence ? null : fenceMatch[1];
      continue;
    }
    if (fence) {
      blocks.push({ kind: 'code', text: line.replace(/\t/g, '  ') });
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) { flush(); continue; }
    if (/^=+$/.test(trimmed) && para.length) {
      const text = inlineText(para.join(' '));
      para = [];
      if (text) blocks.push({ kind: 'heading', level: 1, text });
      continue;
    }
    if (/^-+$/.test(trimmed) && para.length) {
      const text = inlineText(para.join(' '));
      para = [];
      if (text) blocks.push({ kind: 'heading', level: 2, text });
      continue;
    }
    if (/^([-*_])(\s*\1){2,}$/.test(trimmed) || /^\|?[\s:-]+(\|[\s:-]+)+\|?$/.test(trimmed)) { flush(); continue; }
    const heading = /^(#{1,6})(?:\s+(.*?))?(?:\s+#+)?$/.exec(trimmed);
    if (heading) {
      flush();
      const text = inlineText(heading[2] ?? '');
      if (text) blocks.push({ kind: 'heading', level: heading[1].length, text });
      continue;
    }
    const item = /^(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(trimmed);
    if (item) {
      flush();
      const text = inlineText(item[1]);
      if (text) blocks.push({ kind: 'item', text });
      continue;
    }
    if (trimmed.startsWith('>')) {
      flush();
      const text = inlineText(trimmed.replace(/^(>\s?)+/, ''));
      if (text) blocks.push({ kind: 'quote', text });
      continue;
    }
    para.push(trimmed.startsWith('|') ? trimmed.replace(/\|/g, '  ') : trimmed);
  }
  flush();
  return blocks;
}

function textBlocks(source: string): Block[] {
  return source.replace(/^﻿/, '').split(/\r?\n\s*\r?\n/)
    .map((chunk) => chunk.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(' '))
    .filter(Boolean)
    .map((text) => ({ kind: 'para' as const, text }));
}

/** The longest start of text no wider than maxWidth, at least one character. */
function fittingPrefix(ctx: SKRSContext2D, text: string, maxWidth: number): number {
  let low = 1;
  let high = text.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (ctx.measureText(text.slice(0, mid)).width <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * Splits text into at most maxLines lines no wider than maxWidth, breaking a
 * word only when it alone is too wide. It stops once the page is full.
 */
function wrap(ctx: SKRSContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const lines: string[] = [];
  let current = '';
  for (const word of text.split(' ')) {
    if (lines.length >= maxLines) return lines;
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) { current = candidate; continue; }
    if (current) lines.push(current);
    current = word;
    while (lines.length < maxLines && current.length > 1 && ctx.measureText(current).width > maxWidth) {
      const cut = fittingPrefix(ctx, current, maxWidth);
      lines.push(current.slice(0, cut));
      current = current.slice(cut);
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines;
}

export function renderTextPageToJpeg(sourceBytes: Buffer, format: 'markdown' | 'text', targetWidth: number): RenderedDocumentPreview {
  ensureFont();
  const width = documentPreviewWidth(targetWidth);
  const height = Math.round(width * 4 / 3);
  const unit = width / 400;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, width, height);
  ctx.textBaseline = 'alphabetic';

  const source = new TextDecoder('utf-8', { fatal: false }).decode(sourceBytes.subarray(0, SOURCE_BYTES));
  const blocks = format === 'markdown' ? markdownBlocks(source) : textBlocks(source);
  const margin = 30 * unit;
  const right = width - margin;
  let y = margin;
  let previous: Block['kind'] | null = null;

  for (const block of blocks) {
    if (y > height) break;
    if (previous === 'code' && block.kind !== 'code') y += 10 * unit;
    previous = block.kind;
    const heading = block.kind === 'heading';
    const size = (heading ? [27, 23, 20, 19, 18, 18][block.level - 1] : block.kind === 'code' ? 15 : 18) * unit;
    const weight = heading ? 700 : 400;
    ctx.font = `${weight} ${size}px "${FONT_FAMILY}"`;
    ctx.fillStyle = block.kind === 'quote' || block.kind === 'code' ? MUTED : INK;
    const indent = block.kind === 'item' || block.kind === 'quote' ? 18 * unit : 0;
    const lineHeight = size * (heading ? 1.25 : 1.45);
    const roomLines = Math.max(1, Math.ceil((height - y) / lineHeight) + 1);
    const lines = block.kind === 'code' ? [block.text] : wrap(ctx, block.text, right - margin - indent, roomLines);
    lines.forEach((line, index) => {
      y += lineHeight;
      if (y - size > height) return;
      if (index === 0 && block.kind === 'item') ctx.fillText('•', margin + 3 * unit, y);
      ctx.fillText(line, margin + indent, y);
    });
    if (block.kind === 'quote') {
      ctx.fillStyle = '#d9d5cc';
      ctx.fillRect(margin + 2 * unit, y - lineHeight * lines.length + size * 0.2, 3 * unit, lineHeight * lines.length);
    }
    y += block.kind === 'code' ? 0 : (heading ? 8 : 10) * unit;
  }

  return { bytes: canvas.toBuffer('image/jpeg', JPEG_QUALITY), width, height };
}
