import { describe, expect, test } from 'vitest';
import {
  buildTtsPlaybackSegmentAudioKey,
  buildTtsPlaybackSettingsHash,
  buildTtsPlaybackAudioContentHash,
  buildTtsSegmentSettingsJson,
  buildTtsSegmentSettingsHash,
  locatorFingerprint,
  normalizeLocator,
  normalizeSegmentText,
  projectSegmentLocator,
} from '@openreader/tts/segments';

describe('tts segment helpers', () => {
  test('builds playback-owned segment audio key', () => {
    expect(buildTtsPlaybackSegmentAudioKey({
      storagePrefix: 'openreader',
      namespace: 'test-ns',
      userId: 'user/name',
      documentId: 'doc-id',
      documentVersion: 7,
      settingsHash: 'settings',
      audioContentHash: 'content-hash',
    })).toBe('openreader/tts_playback_segments_audio_v1/ns/test-ns/users/user%2Fname/docs/doc-id/7/settings/content-hash.mp3');
  });

  test('builds stable settings hash', () => {
    const a = buildTtsSegmentSettingsHash({
      providerRef: 'openai',
      providerType: 'openai',
      ttsModel: 'gpt-4o-mini-tts',
      voice: 'alloy',
      nativeSpeed: 1,
      ttsInstructions: 'calm',
    });
    const b = buildTtsSegmentSettingsHash({
      providerRef: 'openai',
      providerType: 'openai',
      ttsModel: 'gpt-4o-mini-tts',
      voice: 'alloy',
      nativeSpeed: 1,
      ttsInstructions: 'calm',
    });
    expect(a).toBe(b);
  });

  test('playback settings hash changes when segmentation settings change', () => {
    const settings = {
      providerRef: 'openai',
      providerType: 'openai' as const,
      ttsModel: 'gpt-4o-mini-tts',
      voice: 'alloy',
      nativeSpeed: 1,
      ttsInstructions: 'calm',
      language: 'en',
    };
    const baseSegmentation = {
      maxBlockLength: 1200,
      language: 'en',
      enforceSourceBoundaries: true,
      skipBlockKinds: ['header'],
      isPlainText: false,
      namespace: null,
    };
    const base = buildTtsPlaybackSettingsHash(settings, baseSegmentation);
    expect(buildTtsPlaybackSettingsHash(settings, {
      ...baseSegmentation,
      skipBlockKinds: ['header', 'footer'],
    })).not.toBe(base);
    expect(buildTtsPlaybackSettingsHash(settings, {
      ...baseSegmentation,
      maxBlockLength: 800,
    })).not.toBe(base);
    expect(buildTtsPlaybackSettingsHash({ ...settings, voice: 'verse' }, baseSegmentation)).not.toBe(base);
    expect(buildTtsPlaybackSettingsHash({ ...settings, audioStorageFormat: 'mp3' }, baseSegmentation)).toBe(base);
    expect(buildTtsPlaybackSettingsHash({ ...settings, audioStorageFormat: 'flac' }, baseSegmentation)).not.toBe(base);
    expect(buildTtsSegmentSettingsJson({ ...settings, audioStorageFormat: 'mp3' })).toEqual(buildTtsSegmentSettingsJson(settings));
  });

  test('keeps the legacy MP3 object address and separates the FLAC extension', () => {
    const key = {
      storagePrefix: 'openreader', namespace: null, userId: 'user', documentId: 'doc',
      documentVersion: 1, settingsHash: 'settings', audioContentHash: 'content',
    };
    const implicit = buildTtsPlaybackSegmentAudioKey(key);
    expect(buildTtsPlaybackSegmentAudioKey({ ...key, audioFormat: 'mp3' })).toBe(implicit);
    expect(implicit).toBe('openreader/tts_playback_segments_audio_v1/users/user/docs/doc/1/settings/content.mp3');
    expect(buildTtsPlaybackSegmentAudioKey({ ...key, audioFormat: 'flac' })).toBe(implicit.replace(/\.mp3$/, '.flac'));
  });

  test('builds SQLite settings JSON with worker-readable keys', () => {
    const previousPostgresUrl = process.env.POSTGRES_URL;
    delete process.env.POSTGRES_URL;
    try {
      const json = buildTtsSegmentSettingsJson({
        providerRef: 'supertonic',
        providerType: 'custom-openai',
        ttsModel: 'sonic',
        voice: 'narrator',
        nativeSpeed: 1,
        ttsInstructions: 'calm',
        language: 'en',
      });
      expect(typeof json).toBe('string');
      const parsed = JSON.parse(json as string);
      expect(parsed).toMatchObject({
        providerRef: 'supertonic',
        providerType: 'custom-openai',
        ttsModel: 'sonic',
        voice: 'narrator',
        nativeSpeed: 1,
        ttsInstructions: 'calm',
        language: 'en',
      });
      expect(parsed).not.toHaveProperty('model');
      expect(parsed).not.toHaveProperty('speed');
    } finally {
      if (previousPostgresUrl === undefined) {
        delete process.env.POSTGRES_URL;
      } else {
        process.env.POSTGRES_URL = previousPostgresUrl;
      }
    }
  });

  test('builds deterministic playback audio content hash', () => {
    const id1 = buildTtsPlaybackAudioContentHash({
      documentId: 'doc',
      documentVersion: 1,
      settingsHash: 'abc',
      ordinal: 2,
      normalizedText: 'hello world',
      locatorFingerprint: 'loc',
    });
    const id2 = buildTtsPlaybackAudioContentHash({
      documentId: 'doc',
      documentVersion: 1,
      settingsHash: 'abc',
      ordinal: 2,
      normalizedText: 'hello world',
      locatorFingerprint: 'loc',
    });
    const id3 = buildTtsPlaybackAudioContentHash({
      documentId: 'doc',
      documentVersion: 1,
      settingsHash: 'abc',
      ordinal: 3,
      normalizedText: 'hello world',
      locatorFingerprint: 'loc',
    });
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
  });

  test('canonical segment key makes playback audio content hash independent of locator and ordinal', () => {
    const id1 = buildTtsPlaybackAudioContentHash({
      documentId: 'doc',
      documentVersion: 1,
      settingsHash: 'abc',
      ordinal: 2,
      segmentKey: 'doc:v1:segment-a',
      normalizedText: 'hello world',
      locatorFingerprint: 'loc-a',
    });
    const id2 = buildTtsPlaybackAudioContentHash({
      documentId: 'doc',
      documentVersion: 1,
      settingsHash: 'abc',
      ordinal: 99,
      segmentKey: 'doc:v1:segment-a',
      normalizedText: 'hello world',
      locatorFingerprint: 'loc-b',
    });
    const id3 = buildTtsPlaybackAudioContentHash({
      documentId: 'doc',
      documentVersion: 1,
      settingsHash: 'abc',
      ordinal: 2,
      segmentKey: 'doc:v1:segment-b',
      normalizedText: 'hello world',
      locatorFingerprint: 'loc-a',
    });
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
  });

  test('normalizes PDF locators and creates fingerprints', () => {
    const locator = normalizeLocator({ readerType: 'pdf', page: 2.9 });
    if (!locator) throw new Error('expected normalized pdf locator');
    expect(locator).toEqual({ readerType: 'pdf', page: 2 });
    expect(locatorFingerprint(locator)).toHaveLength(64);
    expect(projectSegmentLocator(locator)).toMatchObject({
      locatorReaderRank: 1,
      locatorReaderType: 'pdf',
      locatorPage: 2,
      locatorIdentityKey: 'pdf:2',
    });
  });

  test('normalizes stable EPUB locators and rejects legacy CFI-only drafts', () => {
    // Stable shape: passes through with floors and trims applied.
    const stable = normalizeLocator({
      readerType: 'epub',
      spineHref: '  OEBPS/ch02.xhtml  ',
      spineIndex: 2.7,
      charOffset: 128.4,
      cfi: '  epubcfi(/6/4!/4:0)  ',
    });
    if (!stable) throw new Error('expected normalized epub locator');
    expect(stable).toEqual({
      readerType: 'epub',
      spineHref: 'OEBPS/ch02.xhtml',
      spineIndex: 2,
      charOffset: 128,
      cfi: 'epubcfi(/6/4!/4:0)',
    });
    expect(locatorFingerprint(stable)).toHaveLength(64);
    expect(projectSegmentLocator(stable)).toMatchObject({
      locatorReaderRank: 0,
      locatorReaderType: 'epub',
      locatorSpineIndex: 2,
      locatorCharOffset: 128,
      locatorSpineHref: 'OEBPS/ch02.xhtml',
      locatorIdentityKey: 'epub:2:OEBPS/ch02.xhtml:128',
    });

    // Legacy/draft EPUB shape (CFI in `location` but no spine coords) is
    // rejected so we never persist viewport-dependent locators.
    const legacy = normalizeLocator({ readerType: 'epub', location: 'epubcfi(/6/4!/4:0)' });
    expect(legacy).toBeNull();
  });

  test('projects html locators into stable manifest sort fields', () => {
    expect(projectSegmentLocator({ readerType: 'html', location: '#intro' })).toMatchObject({
      locatorReaderRank: 2,
      locatorReaderType: 'html',
      locatorLocation: '#intro',
      locatorIdentityKey: 'html:#intro',
    });
  });

});
