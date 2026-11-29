import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { OutlineEntry } from '../../../../../src/lib/shared/chapters';
import { configurePdfjsNodeRuntime, resolvePdfjsStandardFontDataUrl } from './pdfjs';

type PdfOutlineNode = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number];

/** Invalid destinations drop only their entry, preserving reachable children. */
export async function extractPdfOutline(pdf: PDFDocumentProxy): Promise<OutlineEntry[]> {
  const entries: OutlineEntry[] = [];
  const visit = async (nodes: readonly PdfOutlineNode[], depth: number): Promise<void> => {
    for (const node of nodes) {
      const page = await (async () => {
        const dest = typeof node.dest === 'string' ? await pdf.getDestination(node.dest) : node.dest;
        const ref = Array.isArray(dest) ? dest[0] : null;
        if (ref === null || ref === undefined) return null;
        return typeof ref === 'number' ? ref + 1 : (await pdf.getPageIndex(ref)) + 1;
      })().catch(() => null);
      if (page !== null && page >= 1 && page <= pdf.numPages && node.title?.trim()) {
        entries.push({ title: node.title.trim(), target: { readerType: 'pdf', page }, depth });
      }
      await visit(node.items ?? [], depth + 1);
    }
  };
  await visit(await pdf.getOutline() ?? [], 0);
  return entries;
}

/** Backfill titles for stored layouts without running layout inference again. */
export async function extractPdfOutlineFromBytes(bytes: ArrayBuffer): Promise<OutlineEntry[]> {
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore pdf.js ships this build without a declaration file.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  configurePdfjsNodeRuntime(pdfjs);
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes).slice(), useWorkerFetch: false,
    standardFontDataUrl: resolvePdfjsStandardFontDataUrl(), isEvalSupported: false });
  try {
    return await extractPdfOutline(await task.promise);
  } finally {
    await task.destroy();
  }
}
