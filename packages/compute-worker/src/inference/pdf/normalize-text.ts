import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import type { PdfTextItem } from './document-layout';

interface ViewportLike {
  height: number;
  transform: readonly number[];
}

interface TextStyleLike {
  ascent?: number;
  descent?: number;
}

function applyViewportTransform(
  x: number,
  y: number,
  transform: readonly number[],
): { x: number; y: number } {
  const a = Number(transform[0] ?? 1);
  const b = Number(transform[1] ?? 0);
  const c = Number(transform[2] ?? 0);
  const d = Number(transform[3] ?? 1);
  const e = Number(transform[4] ?? 0);
  const f = Number(transform[5] ?? 0);
  return {
    x: (a * x) + (c * y) + e,
    y: (b * x) + (d * y) + f,
  };
}

// True for a heavily skewed or rotated text matrix, such as a vertical margin
// label's or a diagonal watermark's.
function isSkewed(matrix: readonly number[]): boolean {
  return Math.abs(Number(matrix[1] ?? 0)) > 0.5 || Math.abs(Number(matrix[2] ?? 0)) > 0.5;
}

// A text run's matrix as the reader sees the page, after its /Rotate, with y
// pointing up as in the PDF's own text matrix.
function viewTextMatrix(text: readonly number[], view: readonly number[]): [number, number, number, number] {
  const [a = 1, b = 0, c = 0, d = 1] = text;
  const [va = 1, vb = 0, vc = 0, vd = 1] = view;
  return [
    (va * a) + (vc * b),
    -((vb * a) + (vd * b)),
    (va * c) + (vc * d),
    -((vb * c) + (vd * d)),
  ];
}

function resolveTopOffset(height: number, style: TextStyleLike | undefined): number {
  const ascent = Number(style?.ascent);
  if (Number.isFinite(ascent) && ascent > 0) {
    return height * ascent;
  }

  const descent = Number(style?.descent);
  if (Number.isFinite(descent) && descent < 0) {
    return height * (1 + descent);
  }

  return height;
}

export function normalizeTextItemsForLayout(
  items: TextItem[],
  viewport: ViewportLike,
  styles: Record<string, TextStyleLike> = {},
): PdfTextItem[] {
  return items
    .filter((item) => {
      if (!(typeof item.str === 'string' && item.str.trim().length > 0)) return false;
      const transform = item.transform;
      if (!Array.isArray(transform) || transform.length < 6) return false;

      // Reject heavily skewed/rotated text runs (e.g. vertical margin labels
      // such as arXiv metadata) so they do not get merged into body blocks.
      // Keep text that the page's /Rotate turns upright for the reader, as on
      // LaTeX landscape pages, but not upside down or mirrored.
      const view = viewTextMatrix(transform, viewport.transform);
      return !isSkewed(transform) || (!isSkewed(view) && view[0] > 0 && view[3] > 0);
    })
    .map((item) => {
      const origin = applyViewportTransform(
        Number(item.transform[4] ?? 0),
        Number(item.transform[5] ?? 0),
        viewport.transform,
      );
      const width = Math.max(0, Number(item.width ?? 0));
      const matrix = isSkewed(item.transform) ? viewTextMatrix(item.transform, viewport.transform) : item.transform;
      const height = Math.max(1, Math.abs(Number(matrix[3] ?? 1)));
      const topOffset = resolveTopOffset(height, styles[item.fontName ?? '']);
      // pdf.js text transforms are in PDF user-space and may include non-zero
      // page origins via the viewport transform. Map the text baseline into
      // viewport coordinates first, then adjust upward using font ascent,
      // which matches how pdf.js positions glyph runs in its text layer.
      const x = Math.max(0, origin.x);
      const y = Math.max(0, origin.y - topOffset);
      return {
        text: item.str,
        x,
        y,
        width,
        height,
        baseline: origin.y,
      };
    });
}
