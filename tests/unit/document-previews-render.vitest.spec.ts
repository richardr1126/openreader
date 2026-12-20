import { describe, expect, test } from 'vitest';
import path from 'path';
import { readFile } from 'fs/promises';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import {
  renderEpubCoverToJpeg,
  renderImageBytesToJpeg,
  renderPdfFirstPageToJpeg,
} from '../../packages/compute-worker/src/jobs/document-preview-render';
import { markdownBlocks, renderTextPageToJpeg } from '../../packages/compute-worker/src/jobs/document-preview-text';

describe('document-previews-render', () => {
  test('renders first PDF page to JPEG preview', async () => {
    const pdfPath = path.join(process.cwd(), 'tests/files/sample.pdf');
    const bytes = await readFile(pdfPath);
    const rendered = await renderPdfFirstPageToJpeg(bytes, 240);

    expect(rendered.bytes.byteLength).toBeGreaterThan(1024);
    expect(rendered.width).toBe(240);
    expect(rendered.height).toBeGreaterThan(0);
  });

  test('extracts EPUB cover and renders to JPEG preview', async () => {
    const epubPath = path.join(process.cwd(), 'tests/files/sample.epub');
    const bytes = await readFile(epubPath);
    const rendered = await renderEpubCoverToJpeg(bytes, 240);

    expect(rendered.bytes.byteLength).toBeGreaterThan(1024);
    expect(rendered.width).toBe(240);
    expect(rendered.height).toBeGreaterThan(0);
  });

  test('reduces Markdown to the blocks a text cover draws', () => {
    const blocks = markdownBlocks([
      '---', 'title: Notes', '---',
      '# The **Garden**', '',
      'A [blackbird](https://example.com) sang', 'above the `path`.', '',
      '![photo](https://example.com/a.png)', '',
      '- Tomatoes', '1. Water at dawn', '> Patience', '',
      '```', 'const x = 1;', '```',
      'Setext', '---',
    ].join('\n'));

    expect(blocks).toEqual([
      { kind: 'heading', level: 1, text: 'The Garden' },
      { kind: 'para', text: 'A blackbird sang above the path.' },
      { kind: 'item', text: 'Tomatoes' },
      { kind: 'item', text: 'Water at dawn' },
      { kind: 'quote', text: 'Patience' },
      { kind: 'code', text: 'const x = 1;' },
      { kind: 'heading', level: 2, text: 'Setext' },
    ]);
  });

  test('keeps Markdown that only looks like markup', () => {
    expect(markdownBlocks(['# C#', '# Title #', 'Use `<T>` and `a*b*c`.'].join('\n'))).toEqual([
      { kind: 'heading', level: 1, text: 'C#' },
      { kind: 'heading', level: 1, text: 'Title' },
      { kind: 'para', text: 'Use <T> and a*b*c.' },
    ]);
    // A fence closes only on the same marker, at least as long.
    expect(markdownBlocks(['````', '```', '# literal', '````', 'After'].join('\n'))).toEqual([
      { kind: 'code', text: '```' },
      { kind: 'code', text: '# literal' },
      { kind: 'para', text: 'After' },
    ]);
  });

  test('wraps a page of one endless word without measuring all of it', () => {
    const started = Date.now();
    const rendered = renderTextPageToJpeg(Buffer.from('W'.repeat(65_536)), 'text', 240);
    expect(rendered.height).toBe(320);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test('keeps the top of a very tall image within a cover\'s height', async () => {
    const canvas = createCanvas(4, 4_000);
    canvas.getContext('2d').fillRect(0, 0, 4, 4_000);
    const rendered = await renderImageBytesToJpeg(canvas.toBuffer('image/png'), 240);
    expect(rendered.width).toBe(240);
    expect(rendered.height).toBe(480);
  });

  test.each([[1200, 630], [600, 1600], [300, 150]])('fills a 3:4 page with a %ix%i article picture, keeping its middle', async (width, height) => {
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    context.fillStyle = '#0000ff';
    context.fillRect(0, 0, width, height);
    const shownHeight = Math.min(height, width * 2);
    context.fillStyle = '#ff0000';
    context.fillRect(width / 2 - 20, shownHeight / 2 - 20, 40, 40);

    const rendered = await renderImageBytesToJpeg(canvas.toBuffer('image/png'), 240, { fillPage: true });

    expect([rendered.width, rendered.height]).toEqual([240, 320]);
    const page = createCanvas(240, 320).getContext('2d');
    page.drawImage(await loadImage(rendered.bytes), 0, 0);
    const colorAt = (x: number, y: number) => [...page.getImageData(x, y, 1, 1).data].slice(0, 3).map((value) => Math.round(value / 255));
    expect(colorAt(120, 160)).toEqual([1, 0, 0]);
    for (const [x, y] of [[2, 2], [237, 2], [2, 317], [237, 317]]) expect(colorAt(x, y)).toEqual([0, 0, 1]);
  });

  test('renders a text document as a 3:4 page cover', () => {
    const rendered = renderTextPageToJpeg(Buffer.from('# Title\n\nSome opening text.'), 'markdown', 240);

    expect(rendered.width).toBe(240);
    expect(rendered.height).toBe(320);
    expect(rendered.bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  });
});
