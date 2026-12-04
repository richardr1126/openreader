import type { ParsedPdfBlockKind } from '../../api/types';

export interface PdfTextItem {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  baseline?: number;
}

export interface LayoutRegion {
  bbox: [number, number, number, number];
  label: ParsedPdfBlockKind;
  confidence?: number;
}

const NON_TEXT_REGION_LABELS = new Set<LayoutRegion['label']>(['chart', 'image', 'table', 'seal']);
const TEXT_ASSIGNABLE_LABELS = new Set<LayoutRegion['label']>([
  'abstract',
  'algorithm',
  'aside_text',
  'content',
  'doc_title',
  'figure_title',
  'footer',
  'footnote',
  'formula_number',
  'header',
  'number',
  'paragraph_title',
  'reference',
  'reference_content',
  'text',
  'vision_footnote',
  'formula',
]);

function centroid(item: PdfTextItem): { x: number; y: number } {
  return {
    x: item.x + item.width / 2,
    y: item.y + item.height / 2,
  };
}

function contains(region: LayoutRegion, item: PdfTextItem): boolean {
  const c = centroid(item);
  return c.x >= region.bbox[0] && c.x <= region.bbox[2] && c.y >= region.bbox[1] && c.y <= region.bbox[3];
}

function sortIntoLines(items: PdfTextItem[]): PdfTextItem[][] {
  const baselineTolerance = 2;
  const lines: Array<{ anchor: PdfTextItem; items: PdfTextItem[] }> = [];
  let active: typeof lines = [];

  for (const item of [...items].sort((a, b) => a.y - b.y || a.x - b.x)) {
    active = active.filter(({ anchor }) => item.y <= anchor.y + anchor.height + baselineTolerance);
    let best: (typeof lines)[number] | undefined;
    let bestDistance = Infinity;
    for (const line of active) {
      const { anchor } = line;
      const distance = Math.abs(
        (item.baseline ?? item.y + item.height) - (anchor.baseline ?? anchor.y + anchor.height),
      );
      const overlap = Math.min(anchor.y + anchor.height, item.y + item.height) - Math.max(anchor.y, item.y);
      // Font ascent changes the box top even on a shared baseline. Raised and
      // lowered runs can share a line despite a smaller baseline offset. Tall
      // drop caps are the exception when they touch the start of the body run.
      const [tall, short] = item.height > anchor.height ? [item, anchor] : [anchor, item];
      const touchesDropCap = tall.height > 2 * short.height
        && tall.x <= short.x
        && short.x - (tall.x + tall.width) <= baselineTolerance;
      const sharesLineBand = overlap >= short.height / 2
        && (distance <= short.height || touchesDropCap);
      if (distance > baselineTolerance && !sharesLineBand) continue;
      if (distance < bestDistance) {
        best = line;
        bestDistance = distance;
      }
    }

    if (best) {
      best.items.push(item);
      // Prefer a body-sized run over a drop cap or a smaller script, including a
      // citation marker only a little smaller than the text. Do not grow the
      // band to the union of the boxes: offsets could then chain adjacent rows.
      const sizeRatio = item.height / best.anchor.height;
      if (sizeRatio < 0.5 || (sizeRatio > 1 && sizeRatio <= 2)) best.anchor = item;
    } else {
      const line = { anchor: item, items: [item] };
      lines.push(line);
      active.push(line);
    }
  }

  return lines.map((line) => line.items.sort((a, b) => a.x - b.x));
}

function joinLine(items: PdfTextItem[]): string {
  let out = '';
  let prev: PdfTextItem | null = null;
  for (const item of items) {
    if (!prev) {
      out += item.text;
      prev = item;
      continue;
    }
    const prevEndX = prev.x + prev.width;
    const gap = item.x - prevEndX;
    const avgCharWidth = item.width / Math.max(1, item.text.length);
    const needsSpace = gap > Math.max(avgCharWidth * 0.3, 2);
    out += needsSpace ? ` ${item.text}` : item.text;
    prev = item;
  }
  return out;
}

function regionArea(region: LayoutRegion): number {
  return Math.max(1, (region.bbox[2] - region.bbox[0]) * (region.bbox[3] - region.bbox[1]));
}

function regionScore(region: LayoutRegion): number {
  return Number.isFinite(region.confidence) ? Number(region.confidence) : 0;
}

export interface RegionTextBlock {
  region: LayoutRegion;
  text: string;
  items: PdfTextItem[];
  sourceOrder: number;
}

export function mergeTextWithRegions(regions: LayoutRegion[], textItems: PdfTextItem[]): RegionTextBlock[] {
  const sourceIndex = new Map<PdfTextItem, number>();
  for (let i = 0; i < textItems.length; i += 1) {
    sourceIndex.set(textItems[i]!, i);
  }

  const chunkSourceOrder = (items: PdfTextItem[]): number => {
    let min = Number.POSITIVE_INFINITY;
    for (const item of items) {
      const index = sourceIndex.get(item);
      if (typeof index === 'number' && index < min) min = index;
    }
    return Number.isFinite(min) ? min : Number.MAX_SAFE_INTEGER;
  };

  const indexedRegions = regions.map((region, index) => ({ region, index }));
  const assignableRegions = indexedRegions.filter(({ region }) => TEXT_ASSIGNABLE_LABELS.has(region.label));
  const graphicRegions = indexedRegions.filter(({ region }) => NON_TEXT_REGION_LABELS.has(region.label));
  const assignedByRegion = new Map<number, PdfTextItem[]>();

  for (const item of textItems) {
    // Text-like regions keep priority, so captions and prose that overlap a
    // graphic stay in their own blocks. Remaining text inside a table, chart,
    // image or seal belongs to that graphic block.
    let candidates = assignableRegions.filter(({ region }) => contains(region, item));
    if (candidates.length === 0) candidates = graphicRegions.filter(({ region }) => contains(region, item));
    if (candidates.length === 0) continue;

    candidates.sort((a, b) => {
      const scoreDelta = regionScore(b.region) - regionScore(a.region);
      if (Math.abs(scoreDelta) > 1e-6) return scoreDelta;
      return regionArea(a.region) - regionArea(b.region);
    });

    const winner = candidates[0];
    const list = assignedByRegion.get(winner.index) ?? [];
    list.push(item);
    assignedByRegion.set(winner.index, list);
  }

  const out: RegionTextBlock[] = [];

  for (const [regionIndex, assignedItems] of assignedByRegion.entries()) {
    const region = regions[regionIndex];
    if (!region) continue;
    if (assignedItems.length === 0) continue;
    const lines = sortIntoLines(assignedItems);
    const text = lines.map(joinLine).join(' ').replace(/\s+/g, ' ').trim();
    if (!text) continue;

    out.push({
      region,
      text,
      items: lines.flat(),
      sourceOrder: chunkSourceOrder(assignedItems),
    });
  }

  for (const { region } of graphicRegions) {
    if (out.some((block) => block.region === region)) continue;
    out.push({
      region,
      text: '',
      items: [],
      sourceOrder: Number.MAX_SAFE_INTEGER,
    });
  }

  out.sort((a, b) => {
    if (a.sourceOrder !== b.sourceOrder) return a.sourceOrder - b.sourceOrder;
    const ay = a.region.bbox[1];
    const by = b.region.bbox[1];
    if (Math.abs(ay - by) <= 2) return a.region.bbox[0] - b.region.bbox[0];
    return ay - by;
  });

  return out;
}
