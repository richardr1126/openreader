import { describe, expect, test } from 'vitest';
import path from 'path';
import { readFile } from 'fs/promises';
import {
  renderEpubCoverToJpeg,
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

  test('renders a text document as a 3:4 page cover', () => {
    const rendered = renderTextPageToJpeg(Buffer.from('# Title\n\nSome opening text.'), 'markdown', 240);

    expect(rendered.width).toBe(240);
    expect(rendered.height).toBe(320);
    expect(rendered.bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  });
});
