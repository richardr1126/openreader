import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import type { ParsedPdfDocument, ParsedPdfPage } from '../../api/types';
import { ensureModel } from './model';
import { runLayoutModel } from './layout-model';
import { mergeTextWithRegions } from './document-layout';
import { configurePdfjsNodeRuntime, resolvePdfjsStandardFontDataUrl } from './pdfjs';
import { PDF_PARSER_VERSION } from '../../operations/contracts';
import { stitchCrossPageBlocks } from './stitch';
import { extractPdfOutline } from './outline';
import { renderPage } from './render';
import { normalizeTextItemsForLayout } from './normalize-text';
import type { ModelDownloadProgressHandler } from '../model-download';

export interface PdfPageCheckpoint {
  totalPages: number;
  sawText: boolean;
  pages: ParsedPdfPage[];
}

export const PDF_CHECKPOINT_BATCH_SIZE = 8;

export function pdfInputErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.name === 'PasswordException') return 'PDF_PASSWORD_REQUIRED';
  if (error.name === 'InvalidPDFException') return 'PDF_INVALID';
  if (error.message === 'no-text-layer') return 'PDF_NO_TEXT_LAYER';
  return undefined;
}

export interface ParsePdfInput {
  documentId: string;
  pdfBytes: ArrayBuffer;
  resume?: PdfPageCheckpoint | null;
  onPagesCompleted?: (checkpoint: PdfPageCheckpoint) => Promise<void>;
  onPageStarted?: (input: {
    pageNumber: number;
    totalPages: number;
  }) => void | Promise<void>;
  onPageParsed?: (input: {
    pageNumber: number;
    totalPages: number;
    pageMs: number;
  }) => void | Promise<void>;
  onModelDownloadProgress?: ModelDownloadProgressHandler;
}

const LAYOUT_RENDER_SCALE = 1.5;

export async function parsePdf(input: ParsePdfInput): Promise<ParsedPdfDocument> {
  // Keep independent byte copies for text extraction and page rendering. pdf.js
  // can detach buffers passed to getDocument().
  const pdfBytesForText = new Uint8Array(input.pdfBytes).slice();
  const pdfBytesForRender = new Uint8Array(input.pdfBytes).slice();

  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  configurePdfjsNodeRuntime(pdfjs);
  const standardFontDataUrl = resolvePdfjsStandardFontDataUrl();

  const loadingTask = pdfjs.getDocument({
    data: pdfBytesForText,
    useWorkerFetch: false,
    standardFontDataUrl,
    isEvalSupported: false,
  });
  try {
    const pdf = await loadingTask.promise;
    const resume = input.resume?.totalPages === pdf.numPages ? input.resume : null;
    const pages = [...(resume?.pages ?? [])];
    let nextBlockId = pages.reduce((next, page) => next + page.blocks.length, 1);
    let sawText = resume?.sawText ?? false;
    let firstUnsavedPage = pages.length + 1;

    if (firstUnsavedPage <= pdf.numPages) {
      await ensureModel({ onProgress: input.onModelDownloadProgress });
    }
    for (let pageNumber = firstUnsavedPage; pageNumber <= pdf.numPages; pageNumber += 1) {
      const pageStartedAt = Date.now();
      if (input.onPageStarted) {
        await input.onPageStarted({
          pageNumber,
          totalPages: pdf.numPages,
        });
      }
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1.0 });
      const textContent = await page.getTextContent();
      const textItems = normalizeTextItemsForLayout(
        textContent.items.filter((item): item is TextItem => 'str' in item && 'transform' in item),
        viewport,
        textContent.styles,
      );

      if (textItems.length > 0) sawText = true;

      const rendered = await renderPage({
        pdfBytes: pdfBytesForRender.buffer.slice(
          pdfBytesForRender.byteOffset,
          pdfBytesForRender.byteOffset + pdfBytesForRender.byteLength,
        ),
        pageNumber,
        scale: LAYOUT_RENDER_SCALE,
      });
      const scaleX = rendered.width / Math.max(1, viewport.width);
      const scaleY = rendered.height / Math.max(1, viewport.height);
      const layoutTextItems = textItems.map((item) => ({
        ...item,
        x: item.x * scaleX,
        y: item.y * scaleY,
        width: item.width * scaleX,
        height: item.height * scaleY,
        baseline: item.baseline === undefined ? undefined : item.baseline * scaleY,
      }));
      const regions = await runLayoutModel({
        pageWidth: rendered.width,
        pageHeight: rendered.height,
        textItems: layoutTextItems,
        pageImage: rendered.image,
      });
      const merged = mergeTextWithRegions(regions, layoutTextItems);
      // Do not fail the full document parse when a page has text but model
      // detection/assignment yields no merged regions. Emit an empty page so
      // downstream playback/tts flows can naturally skip it.

      const blocks = merged
        .map((entry, readingOrder) => ({
          id: `b${String(nextBlockId++).padStart(4, '0')}`,
          kind: entry.region.label,
          fragments: [{
            page: pageNumber,
            bbox: [
              entry.region.bbox[0] / scaleX,
              entry.region.bbox[1] / scaleY,
              entry.region.bbox[2] / scaleX,
              entry.region.bbox[3] / scaleY,
            ] as [number, number, number, number],
            text: entry.text,
            readingOrder,
            ...(typeof entry.region.confidence === 'number' ? { modelConfidence: entry.region.confidence } : {}),
          }],
          text: entry.text,
        }));

      pages.push({
        pageNumber,
        width: viewport.width,
        height: viewport.height,
        blocks,
      });

      if (input.onPagesCompleted && (pageNumber - firstUnsavedPage + 1 === PDF_CHECKPOINT_BATCH_SIZE
        || pageNumber === pdf.numPages)) {
        await input.onPagesCompleted({
          totalPages: pdf.numPages,
          sawText,
          pages: pages.slice(firstUnsavedPage - 1),
        });
        firstUnsavedPage = pageNumber + 1;
      }

      if (input.onPageParsed) {
        await input.onPageParsed({
          pageNumber,
          totalPages: pdf.numPages,
          pageMs: Date.now() - pageStartedAt,
        });
      }
    }

    if (!sawText) {
      throw new Error('no-text-layer');
    }

    const doc: ParsedPdfDocument = {
      schemaVersion: 1,
      documentId: input.documentId,
      parserVersion: PDF_PARSER_VERSION,
      parsedAt: Date.now(),
      pages,
      outline: await extractPdfOutline(pdf).catch(() => []),
    };

    return stitchCrossPageBlocks(doc);
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}
