import { expect, test, vi } from 'vitest';
import JSZip from 'jszip';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { extractEpubSpine } from '../../src/inference/epub/spine-text';
import { extractPdfOutline } from '../../src/inference/pdf/outline';
import { groupExportChapters } from '../../src/jobs/playback/export-chapters';
import { buildExportChapters } from '../../src/jobs/playback/ffmpeg-export';
import { deriveChapters, type OutlineEntry } from '@openreader/tts/chapters';
import { resolveAndPersistTtsPlaybackPlan } from '../../src/jobs/playback/plan';
import { documentSourceKey } from '../../src/storage/artifact-addressing';
import { playbackOutlineKey } from '@openreader/tts/chapters';
import type { ArtifactStorage } from '../../src/infrastructure/storage';

async function epub(navigation: 'nav' | 'ncx') {
  const zip = new JSZip();
  zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>');
  zip.file('OPS/book.opf', `<package><manifest>
    <item id="one" href="Text/one.xhtml"/><item id="two" href="Text/two.xhtml"/>
    <item id="toc" href="Navigation/${navigation}.xml" ${navigation === 'nav' ? 'properties="nav"' : 'media-type="application/x-dtbncx+xml"'}/>
    </manifest><spine toc="toc"><itemref idref="one"/><itemref idref="two"/></spine></package>`);
  zip.file('OPS/Text/one.xhtml', '<html><body><h1>First</h1><p>One.</p></body></html>');
  zip.file('OPS/Text/two.xhtml', '<html><body><p>Two.</p></body></html>');
  zip.file(`OPS/Navigation/${navigation}.xml`, navigation === 'nav'
    ? '<html><body><nav epub:type="landmarks"><a href="../Text/one.xhtml">Wrong</a></nav><nav epub:type="toc"><ol><li><a href="../Text/one.xhtml#x">First &amp; best</a><ol><li><a href="../Text/two.xhtml">Second</a></li></ol></li><li><a href="#notes">Notes</a></li></ol></nav></body></html>'
    : '<ncx><navMap><navPoint><navLabel><text>First &amp; best</text></navLabel><content src="../Text/one.xhtml#x"/><navPoint><navLabel><text>Second</text></navLabel><content src="../Text/two.xhtml"/></navPoint></navPoint></navMap></ncx>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

test.each(['nav', 'ncx'] as const)('EPUB %s names spine resources with resolved paths and nested titles', async kind => {
  const { items, outline } = await extractEpubSpine(await epub(kind));
  expect(items.map(item => item.href)).toEqual(['Text/one.xhtml', 'Text/two.xhtml']);
  expect(outline).toEqual([
    { title: 'First & best', depth: 0, target: { readerType: 'epub', href: 'OPS/Text/one.xhtml#x' } },
    { title: 'Second', depth: 1, target: { readerType: 'epub', href: 'OPS/Text/two.xhtml' } },
    // A bare fragment points into the nav document itself.
    ...kind === 'nav' ? [{ title: 'Notes', depth: 0, target: { readerType: 'epub', href: 'OPS/Navigation/nav.xml#notes' } }] : [],
  ]);
  expect(deriveChapters(items.map((item, ordinal) => ({ ordinal, text: item.text,
    ownerLocator: { readerType: 'epub' as const, spineHref: item.href, spineIndex: item.index, charOffset: 0 },
  })), outline, 'Book').map(chapter => chapter.title)).toEqual(['First & best', 'Second']);
});

test('PDF outlines resolve named and explicit destinations and keep children of broken parents', async () => {
  const ref = { num: 10, gen: 0 };
  const pdf = { numPages: 4,
    getOutline: async () => [
      { title: 'Intro', dest: 'intro', items: [] },
      { title: 'Broken', dest: 'bad', items: [{ title: 'Nested', dest: [ref], items: [] }] },
      { title: 'Outside', dest: [99], items: [] },
    ],
    getDestination: async (key: string) => key === 'intro' ? [0] : null,
    getPageIndex: vi.fn(async () => 2),
  } as unknown as PDFDocumentProxy;
  expect(await extractPdfOutline(pdf)).toEqual([
    { title: 'Intro', depth: 0, target: { readerType: 'pdf', page: 1 } },
    { title: 'Nested', depth: 1, target: { readerType: 'pdf', page: 3 } },
  ]);
});

test('titles name export groups and M4B markers without changing any chapter boundary or timing', () => {
  const segments = [1, 1, 2, 3].map((page, ordinal) => ({ ordinal, text: `Page ${page}.`, locator: { readerType: 'pdf', page, blockId: `b${ordinal}` } }));
  const outline: OutlineEntry[] = [
    { title: 'Introduction', depth: 0, target: { readerType: 'pdf', page: 1 } },
    { title: 'Results', depth: 0, target: { readerType: 'pdf', page: 3 } },
  ];
  const original = groupExportChapters(segments);
  const titled = groupExportChapters(segments, outline);
  expect(titled.map(({ title, ...rest }) => rest)).toEqual(original.map(({ title, ...rest }) => rest));
  expect(titled.map(chapter => chapter.title)).toEqual(['Introduction, page 1', 'Introduction, page 2', 'Results']);
  const input = { segments, speed: 1.5, durationsByOrdinal: new Map(segments.map(segment => [segment.ordinal, 1000])) };
  const markers = buildExportChapters({ ...input, outline });
  expect(markers.map(({ title, ...rest }) => rest)).toEqual(buildExportChapters(input).map(({ title, ...rest }) => rest));
  expect(markers.map(chapter => chapter.title)).toEqual(titled.map(chapter => chapter.title));
  // Page 2 is named from Introduction on page 1. Exporting only that page must
  // retain the full-plan title even though its outline target is outside it.
  expect(buildExportChapters({ ...input, outline, segments: [segments[2]], chapterTitle: titled[1].title }))
    .toEqual([{ title: 'Introduction, page 2', startMs: 0, endMs: 667 }]);
});

test('exports without an outline use the shared inferred titles too', () => {
  const segments = ['A short heading', 'Prose that is deliberately far too long to qualify as an inferred chapter heading for the contents.']
    .map((text, ordinal) => ({ ordinal, text, locator: { readerType: 'epub' as const, spineHref: `${ordinal}.xhtml`, spineIndex: ordinal, charOffset: 0 } }));
  expect(groupExportChapters(segments).map(chapter => chapter.title)).toEqual(['A short heading', 'Chapter 2']);
});

test('a released plan gains an outline once without replacing its segments or object identity', async () => {
  const documentId = 'a'.repeat(64);
  const prefix = 'test';
  const sourceKey = documentSourceKey({ documentId, namespace: null, prefix });
  const objects = new Map<string, Buffer>([[sourceKey, Buffer.from('# Named section\n\nFirst paragraph.\n\n## Nested\n\nSecond paragraph.')]]);
  const storage = {
    readObject: vi.fn(async (key: string) => {
      const bytes = objects.get(key);
      if (!bytes) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }),
    putObject: vi.fn(async (key: string, bytes: Buffer) => { objects.set(key, Buffer.from(bytes)); }),
    listChildPrefixes: vi.fn(async () => []),
  } as unknown as ArtifactStorage;
  const request = { sessionId: 'plan', documentId, documentVersion: 1, storageUserId: 'u1', userId: 'u1', readerType: 'html' as const,
    settingsHash: 'settings', settingsJson: { providerRef: 'p', providerType: 'openai', ttsModel: 'm', voice: 'v', nativeSpeed: 1 },
    planning: { documentSource: { namespace: null, extent: 'document' as const } } };
  const first = await resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: prefix });
  const original = objects.get(first.planObjectKey)!;
  objects.delete(playbackOutlineKey(first.planObjectKey));
  vi.mocked(storage.putObject).mockClear();
  const backfilled = await resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: prefix });
  expect(backfilled).toEqual(first);
  expect(objects.get(first.planObjectKey)).toBe(original);
  expect(vi.mocked(storage.putObject).mock.calls.map(([key]) => key)).toEqual([playbackOutlineKey(first.planObjectKey)]);
  expect(JSON.parse(objects.get(playbackOutlineKey(first.planObjectKey))!.toString())).toMatchObject({ storageUserId: 'u1', outline: [
    { title: 'Named section', depth: 0, target: { readerType: 'html', location: 'b-0000' } },
    { title: 'Nested', depth: 1, target: { readerType: 'html', location: 'b-0002' } },
  ] });
  vi.mocked(storage.readObject).mockClear();
  await resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: prefix });
  expect(vi.mocked(storage.readObject).mock.calls.map(([key]) => key)).not.toContain(sourceKey);
});
