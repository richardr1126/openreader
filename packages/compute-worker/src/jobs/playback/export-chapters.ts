import { locatorGroupKey } from '@openreader/tts/locator';
import { normalizeLocator } from '@openreader/tts/segments';
import type { TTSSegmentLocator } from '@openreader/tts/types';
import { isPdfLocator, isStableEpubLocator } from '@openreader/tts/types';
import type { TtsPlaybackSegmentInput } from './plan';
import { deriveChapters, type OutlineEntry } from '../../../../../src/lib/shared/chapters';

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
  for (const chapter of chapters) {
    const first = chapter.ordinals[0];
    chapter.title = named.find(entry => first >= entry.startOrdinal && first <= entry.endOrdinal)!.title;
  }
  return chapters;
}
