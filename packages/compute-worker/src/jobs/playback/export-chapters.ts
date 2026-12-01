import { locatorGroupKey } from '@openreader/tts/locator';
import { normalizeLocator } from '@openreader/tts/segments';
import type { TTSSegmentLocator } from '@openreader/tts/types';
import { isPdfLocator, isStableEpubLocator } from '@openreader/tts/types';
import type { TtsPlaybackSegmentInput } from './plan';
import { deriveChapters, type OutlineEntry, type ReaderChapter } from '@openreader/tts/chapters';

/**
 * One export chapter: a contiguous run of plan segments sharing a locator
 * group (EPUB spine item, PDF page, or HTML section). The chapter list, the
 * per-chapter download, and M4B chapter markers all use this grouping.
 */
export type ExportChapterGroup = {
  index: number;
  title: string;
  ordinals: number[];
  spineHref: string | null;
  page: number | null;
};

export function groupExportChapters(segments: TtsPlaybackSegmentInput[], outline: readonly OutlineEntry[] = []): ExportChapterGroup[] {
  const chapters: ExportChapterGroup[] = [];
  let activeGroup: string | null = null;
  for (const segment of segments) {
    const locator = normalizeLocator(segment.locator as never);
    const group = locatorGroupKey(locator);
    if (group !== activeGroup) {
      activeGroup = group;
      chapters.push({
        index: chapters.length,
        title: '',
        ordinals: [],
        spineHref: isStableEpubLocator(locator) ? locator.spineHref : null,
        page: isPdfLocator(locator) ? Math.max(1, Math.floor(locator.page)) : null,
      });
    }
    chapters[chapters.length - 1]!.ordinals.push(segment.ordinal);
  }
  const named = deriveChapters(segments.map(segment => ({ ...segment,
    ownerLocator: normalizeLocator(segment.locator as TTSSegmentLocator),
  })), outline, 'Document');
  const owners = chapters.map((chapter) => {
    const first = chapter.ordinals[0];
    return named.find(entry => first >= entry.startOrdinal && first <= entry.endOrdinal)!;
  });
  // Export groups keep their released boundaries (one per PDF page, EPUB
  // resource or HTML block), so a titled chapter can span several groups.
  // Those get the page or part number, so the list and markers stay distinct.
  const spans = new Map<ReaderChapter, number>();
  for (const owner of owners) spans.set(owner, (spans.get(owner) ?? 0) + 1);
  const parts = new Map<ReaderChapter, number>();
  chapters.forEach((chapter, index) => {
    const owner = owners[index]!;
    if (spans.get(owner) === 1) {
      chapter.title = owner.title;
      return;
    }
    const part = (parts.get(owner) ?? 0) + 1;
    parts.set(owner, part);
    chapter.title = chapter.page !== null ? `${owner.title}, page ${chapter.page}` : `${owner.title}, part ${part}`;
  });
  return chapters;
}
