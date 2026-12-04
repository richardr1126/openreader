import { readFile } from 'node:fs/promises';
import { buildPdfPageSourceUnits } from '@openreader/tts/pdf-sources';
import { expect, test, vi } from 'vitest';
import { parsePdf } from '../../src/inference/pdf/parse';

vi.mock('../../src/inference/pdf/model', () => ({ ensureModel: vi.fn() }));
vi.mock('../../src/inference/pdf/layout-model', () => ({
  runLayoutModel: async ({ pageWidth, pageHeight }: { pageWidth: number; pageHeight: number }) => [
    { label: 'text', bbox: [0, 0, pageWidth, pageHeight] },
  ],
}));
vi.mock('../../src/inference/pdf/render', () => ({
  renderPage: async () => ({ width: 918, height: 1188, image: new Uint8Array(4) }),
}));

test('narration follows the visual order of mixed-font LaTeX text and inline math', async () => {
  // Rebuild the fixture with `tectonic pdf-inline-reading-order.tex`. Keep PDF.js
  // extraction and narration input real; only the region detector is stubbed.
  const fixture = new URL('../fixtures/pdf-inline-reading-order.pdf', import.meta.url);
  const bytes = Uint8Array.from(await readFile(fixture));
  const parsed = await parsePdf({ documentId: 'inline-order', pdfBytes: bytes.buffer });
  const spokenText = buildPdfPageSourceUnits(parsed.pages[0]!, 1, []).map((unit) => unit.text);

  expect(spokenText).toEqual([
    'A quantum money scheme specifies an issuing procedure, Let x2 + y1 be the result. '
      + 'The next line should stay separate. Text after the formula is read next.',
  ]);
});
