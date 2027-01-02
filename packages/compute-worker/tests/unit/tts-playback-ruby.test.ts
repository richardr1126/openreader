import { describe, expect, test, vi } from 'vitest';
import JSZip from 'jszip';
import { mapSpeechTextSegments, mapSpokenRange, DEFAULT_SPEECH_TEXT } from '@openreader/tts/speech-text';
import { planCanonicalTtsSegments } from '@openreader/tts/segment-plan';
import { computeSegmentationSignature } from '@openreader/tts/segments';
import {
  computePlaybackPlanSignature, planTtsPlaybackSegments, resolvePlaybackSourceUnits,
  resolveAndPersistTtsPlaybackPlan, readPersistedTtsPlaybackPlanSegments,
} from '../../src/jobs/playback/plan';
import type { ArtifactStorage } from '../../src/infrastructure/storage';
import { documentSourceKey, ttsPlaybackPlanArtifactKey } from '../../src/storage/artifact-addressing';
import { playbackOutlineKey } from '@openreader/tts/chapters';

function request(language = 'ja', maxBlockLength = 450) {
  return {
    sessionId: 'ruby', documentId: 'a'.repeat(64), documentVersion: 1,
    storageUserId: 'u1', userId: 'u1', readerType: 'epub' as const,
    settingsHash: 'settings',
    settingsJson: { providerRef: 'p', providerType: 'openai', ttsModel: 'm', voice: 'v', nativeSpeed: 1, language },
    planning: {
      language, maxBlockLength, enforceSourceBoundaries: true,
      documentSource: { namespace: null, extent: 'document' as const },
    },
  };
}

async function epubBytes(html: string) {
  const zip = new JSZip();
  zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>');
  zip.file('book.opf', '<package><manifest><item id="a" href="a.xhtml"/></manifest><spine><itemref idref="a"/></spine></package>');
  zip.file('a.xhtml', `<html><body><p>${html}</p></body></html>`);
  return zip.generateAsync({ type: 'arraybuffer' });
}

async function plan(html: string, language = 'ja', maxBlockLength = 450) {
  const bytes = await epubBytes(html);
  const req = request(language, maxBlockLength);
  const sourceUnits = await resolvePlaybackSourceUnits(req, { readObject: async () => bytes }, 'test');
  const segments = planTtsPlaybackSegments(req, sourceUnits);
  expect(segments.map(({ rubyOmittedRanges: _ruby, ...segment }) => segment))
    .toEqual(planTtsPlaybackSegments(req, sourceUnits.map(({ rubyOmittedRanges: _ruby, ...unit }) => unit)));
  return segments;
}

function speech(segments: Awaited<ReturnType<typeof plan>>, brackets = DEFAULT_SPEECH_TEXT.brackets) {
  const mapped = mapSpeechTextSegments(segments, { citations: false, brackets }, () => 'chapter');
  return segments.map(segment => mapped.get(segment.ordinal)?.text ?? segment.text).join('');
}

describe('EPUB ruby annotations only affect speech', () => {
  test.each([
    ['これは<ruby>身体<rt>からだ</rt></ruby>です。', 'これはからだです。'],
    ['<ruby>漢字<rt>hanzi</rt></ruby>です。', '漢字です。'],
    ['<ruby>強調<rt>・・</rt></ruby>です。', '強調です。'],
    ['<ruby>字<rt></rt></ruby>です。', '字です。'],
    ['<ruby>漢<rt><ruby>かん<rt>kan</rt></ruby></rt></ruby>です。', '漢です。'],
    ['<ruby><rb>漢</rb><rb>字</rb><rt>かん</rt><rt>character</rt></ruby>です。', '漢字です。'],
    ['<ruby><rb>漢</rb><rb>字</rb><rt>かんじ</rt></ruby>です。', 'かんじです。'],
    ['<ruby>漢字<rt>かん</rt><rt>じ</rt></ruby>です。', 'かんじです。'],
    ['<ruby>漢字<rt>かん</rt><rt>character</rt></ruby>です。', '漢字です。'],
    ['<ruby>漢字<rt>かん</rt><rp>(</rp> <rt>じ</rt><rp>)</rp>仮名<rt>かな</rt></ruby>です。', 'かんじかなです。'],
    ['<ruby>漢 \n<rt>かん</rt>字 \n<rt>じ</rt></ruby>です。', 'かんじです。'],
    ['<ruby>字<rtc><rt>じ</rt></rtc></ruby>です。', '字です。'],
    ['<ruby><rt>よみ</rt></ruby>です。', 'よみです。'],
  ])('%s', async (html, expected) => {
    expect(speech(await plan(html))).toBe(expected);
  });

  test('fallback parentheses do not swallow the intended reading, and real asides still filter', async () => {
    const segments = await plan('これは<ruby>漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby>です(注釈)。');
    expect(speech(segments, 'parentheses')).toBe('これはかんじです。');
    const mapping = mapSpeechTextSegments(segments, { citations: false, brackets: 'parentheses' }, () => 'chapter').get(0)!;
    const start = mapping.text.indexOf('かんじ');
    const range = mapSpokenRange(mapping, start, start + 3)!;
    expect(segments[0].text.slice(...range)).toBe('かんじ');
  });

  test.each([
    ['ja', '始め。 漢かんです。', [4, 5], '始め。かんです。'],
    ['en', '始め。漢かんです。', [3, 4], '始め。 かんです。'],
  ] as const)('remaps source ranges when %s sentence joining changes whitespace', (language, text, range, expected) => {
    const { segments } = planCanonicalTtsSegments([
      { sourceKey: 'one', text, rubyOmittedRanges: [[...range]] },
    ], { readerType: 'epub', language, maxBlockLength: 450, enforceSourceBoundaries: true });
    expect(mapSpeechTextSegments(segments, DEFAULT_SPEECH_TEXT, () => 'chapter').get(0)?.text).toBe(expected);
  });

  test('continuous cursor distinguishes repeated CJK text when sentence joining removes whitespace', async () => {
    const prefix = 'ここには長い前置きの文章が書かれていますよ。';
    const segments = await plan(prefix + ' <ruby>漢<rt>かん</rt></ruby>です。' + prefix + '漢かんです。', 'ja', 50);
    expect(speech(segments)).toBe(prefix + 'かんです。' + prefix + '漢かんです。');
  });

  test('a segment containing only omitted base text stays silent across a split ruby', async () => {
    const base = '漢'.repeat(151);
    const reading = 'か'.repeat(151);
    const segments = await plan(`<ruby>${base}<rt>${reading}</rt></ruby>。`, 'ja', 50);
    expect(segments.length).toBeGreaterThan(1);
    expect(speech(segments)).toBe(`${reading}。`);
  });

  test('new worker adopts a released plan unchanged, including prior audio-addressing ordinals', async () => {
    const req = request();
    const legacySignature = computeSegmentationSignature({
      maxBlockLength: req.planning.maxBlockLength, language: req.planning.language,
      enforceSourceBoundaries: true, skipBlockKinds: [], isPlainText: false,
      namespace: JSON.stringify([null, req.storageUserId]),
    });
    const key = ttsPlaybackPlanArtifactKey({
      documentId: req.documentId, documentVersion: req.documentVersion, readerType: req.readerType,
      planSignature: legacySignature, prefix: 'test',
    });
    const segment = { ordinal: 0, segmentKey: 'released', text: '身体からだ', locator: {
      readerType: 'epub', spineIndex: 0, spineHref: 'a.xhtml', charOffset: 0,
    } };
    const planBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1, documentId: req.documentId, documentVersion: req.documentVersion,
      readerType: req.readerType, segments: [segment],
    }));
    const data = new Map<string, Buffer>([
      [key, planBytes],
      [playbackOutlineKey(key), Buffer.from(JSON.stringify({ schemaVersion: 1, outline: [] }))],
    ]);
    const storage = {
      readObject: vi.fn(async (name: string) => {
        const body = data.get(name);
        if (!body) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      }),
      putObject: vi.fn(),
      listChildPrefixes: vi.fn(async () => []),
    } as unknown as ArtifactStorage;
    expect(computePlaybackPlanSignature(req, null)).toBe(legacySignature);
    const result = await resolveAndPersistTtsPlaybackPlan({ request: { ...req, planObjectKey: key }, storage, s3Prefix: 'test' });
    expect(result.plannedSegments).toEqual([segment]);
    expect(storage.putObject).not.toHaveBeenCalled();
    expect(storage.listChildPrefixes).not.toHaveBeenCalled();
    expect(storage.readObject).not.toHaveBeenCalledWith(documentSourceKey({ documentId: req.documentId, namespace: null, prefix: 'test' }));
  });

  test('new EPUB omission metadata round-trips in an immutable plan and is not recomputed when reopened', async () => {
    const req = request();
    const sourceKey = documentSourceKey({ documentId: req.documentId, namespace: null, prefix: 'test' });
    const objects = new Map<string, Buffer>([[sourceKey, Buffer.from(await epubBytes('これは<ruby>身体<rt>からだ</rt></ruby>です。'))]]);
    const storage = {
      readObject: vi.fn(async (key: string) => {
        const body = objects.get(key);
        if (!body) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      }),
      putObject: vi.fn(async (key: string, bytes: Buffer) => { objects.set(key, Buffer.from(bytes)); }),
      listChildPrefixes: vi.fn(async () => []),
    } as unknown as ArtifactStorage;
    const initial = await resolveAndPersistTtsPlaybackPlan({ request: req, storage, s3Prefix: 'test' });
    expect(speech(initial.plannedSegments)).toBe('これはからだです。');
    expect(initial.plannedSegments[0].rubyOmittedRanges).toEqual([[3, 5]]);
    const original = objects.get(initial.planObjectKey);
    const fromArtifact = await readPersistedTtsPlaybackPlanSegments(storage, initial.planObjectKey);
    expect(fromArtifact).toEqual(initial.plannedSegments);
    vi.mocked(storage.readObject).mockClear();
    vi.mocked(storage.putObject).mockClear();
    const resumed = await resolveAndPersistTtsPlaybackPlan({
      request: { ...req, planObjectKey: initial.planObjectKey }, storage, s3Prefix: 'test',
    });
    expect(resumed.plannedSegments).toEqual(initial.plannedSegments);
    expect(storage.readObject).not.toHaveBeenCalledWith(sourceKey);
    expect(storage.putObject).not.toHaveBeenCalled();
    expect(objects.get(initial.planObjectKey)).toBe(original);
  });

  test('Markdown uses the same speech mapping while literal TXT has no ruby interpretation', async () => {
    const text = 'これは<ruby>漢字<rt>かんじ</rt></ruby>です。';
    const bytes = new TextEncoder().encode(text).buffer;
    const req = { ...request(), readerType: 'html' as const };
    const storage = { readObject: async () => bytes };
    const markdownUnits = await resolvePlaybackSourceUnits(req, storage, 'test');
    const markdownSegments = planTtsPlaybackSegments(req, markdownUnits);
    expect(markdownSegments[0].text).toBe('これは漢字かんじです。');
    expect(speech(markdownSegments)).toBe('これはかんじです。');
    const txtReq = { ...req, planning: { ...req.planning, documentSource: {
      ...req.planning.documentSource, isPlainText: true,
    } } };
    const textUnits = await resolvePlaybackSourceUnits(txtReq, storage, 'test');
    expect(textUnits[0].text).toBe(text);
    expect(textUnits[0].rubyOmittedRanges).toBeUndefined();
  });
});
