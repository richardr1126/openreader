import type { AudiobookCaller } from '@/lib/server/audiobooks/audiobooks';
import { deriveChapters } from '@openreader/tts/chapters';
import { readDocumentPlan } from './plan';
import { readerPositionUrl } from './search';

/** The reader's own contents, with keys for the existing goto command. */
export async function listDocumentChapters(caller: AudiobookCaller, documentId: string, title: string) {
  const artifact = await readDocumentPlan(caller, documentId);
  const chapters = deriveChapters(artifact.segments.map(segment => ({ ...segment, ownerLocator: segment.locator })), artifact.outline ?? [], title);
  const byOrdinal = new Map(artifact.segments.map(segment => [segment.ordinal, segment]));
  return { data: chapters.map(chapter => {
    const start = byOrdinal.get(chapter.startOrdinal);
    const segmentKey = start?.segmentKey ?? null;
    const page = start?.locator?.readerType === 'pdf' ? start.locator.page ?? null : null;
    return { ...chapter, segmentKey, page,
      webUrl: readerPositionUrl({ id: documentId, type: caller.scope.readerType }, segmentKey, page) };
  }) };
}
