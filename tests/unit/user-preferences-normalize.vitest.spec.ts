import { describe, expect, test } from 'vitest';

import {
  sanitizePreferencesPatch,
  sanitizeSavedVoices,
  type PreferenceNormalizationContext,
} from '../../src/lib/server/user/preferences-normalize';

function makeContext(overrides: Partial<PreferenceNormalizationContext> = {}): PreferenceNormalizationContext {
  return {
    showAllProviderModels: true,
    sharedProviders: [
      { slug: 'shared-a', providerType: 'openai', defaultModel: 'gpt-4o-mini-tts', defaultInstructions: 'hi' },
      { slug: 'shared-b', providerType: 'custom-openai', defaultModel: 'kokoro', defaultInstructions: null },
    ],
    ...overrides,
  };
}

describe('sanitizePreferencesPatch — inherit-by-default provider model', () => {
  test('preserves an empty providerRef as "inherit" rather than collapsing to a concrete provider', () => {
    const { patch, migrated } = sanitizePreferencesPatch(
      { providerRef: '', voiceSpeed: 1.5 },
      makeContext(),
      { fillMissingProvider: true },
    );
    expect(patch.providerRef).toBe('');
    expect(patch.providerType).toBe('unknown');
    expect(patch.ttsModel).toBe('');
    expect(patch.voiceSpeed).toBe(1.5);
    expect(migrated).toBe(false);
  });

  test('migrates a stale built-in (custom-openai) selection to inherit', () => {
    const { patch, migrated } = sanitizePreferencesPatch(
      { providerRef: 'custom-openai', providerType: 'custom-openai', ttsModel: 'kokoro' },
      makeContext(),
      { fillMissingProvider: true },
    );
    expect(patch.providerRef).toBe('');
    expect(patch.providerType).toBe('unknown');
    expect(patch.ttsModel).toBe('');
    expect(migrated).toBe(true);
  });

  test('migrates every explicit built-in selection to inherit', () => {
    const { patch, migrated } = sanitizePreferencesPatch(
      { providerRef: 'openai', providerType: 'openai', ttsModel: 'tts-1' },
      makeContext(),
      { fillMissingProvider: false },
    );
    expect(patch.providerRef).toBe('');
    expect(patch.providerType).toBe('unknown');
    expect(patch.ttsModel).toBe('');
    expect(migrated).toBe(true);
  });

  test('preserves an explicit shared-provider selection and resolves its type', () => {
    const { patch } = sanitizePreferencesPatch(
      { providerRef: 'shared-b', ttsModel: 'my-model' },
      makeContext(),
      { fillMissingProvider: false },
    );
    expect(patch.providerRef).toBe('shared-b');
    expect(patch.providerType).toBe('custom-openai');
    expect(patch.ttsModel).toBe('my-model');
  });

  test('locks the model to the shared provider default when showAllProviderModels is false', () => {
    const { patch } = sanitizePreferencesPatch(
      { providerRef: 'shared-a', ttsModel: 'something-else' },
      makeContext({ showAllProviderModels: false }),
      { fillMissingProvider: false },
    );
    expect(patch.providerRef).toBe('shared-a');
    expect(patch.ttsModel).toBe('gpt-4o-mini-tts');
  });

  test('treats the legacy "default-openai" sentinel as inherit when it is not a real shared provider', () => {
    const { patch, migrated } = sanitizePreferencesPatch(
      { providerRef: 'default-openai' },
      makeContext(),
      { fillMissingProvider: true },
    );
    expect(patch.providerRef).toBe('');
    expect(migrated).toBe(true);
  });

  test('does not force provider fields on a partial PUT patch that omits them', () => {
    const { patch } = sanitizePreferencesPatch(
      { voice: 'af_sarah' },
      makeContext(),
      { fillMissingProvider: false },
    );
    expect(patch.voice).toBe('af_sarah');
    expect('providerRef' in patch).toBe(false);
    expect('providerType' in patch).toBe(false);
    expect('ttsModel' in patch).toBe(false);
  });

  test('rejects arrays where preference records are expected', () => {
    expect(sanitizePreferencesPatch(['voice'], makeContext(), { fillMissingProvider: false })).toEqual({
      patch: {},
      migrated: false,
    });
    expect(sanitizeSavedVoices(['af_sarah'])).toEqual({});
  });

  test('accepts old document-list preferences without retaining obsolete fields', () => {
    const { patch } = sanitizePreferencesPatch({
      documentListState: {
        sortBy: 'name',
        sortDirection: 'asc',
        showHint: true,
        iosBetaBannerDismissed: true,
        iosBannerDismissed: true,
        folders: [{ id: 'legacy-folder' }],
        collapsedFolders: ['legacy-folder'],
      },
    }, makeContext(), { fillMissingProvider: false });

    expect(patch.documentListState).toEqual({
      sortBy: 'name',
      sortDirection: 'asc',
      iosBannerDismissed: true,
    });
  });
});

test('the reader sharing default keeps only its three states', () => {
  for (const readerSharing of ['ask', 'share', 'private']) {
    expect(sanitizePreferencesPatch({ readerSharing }, makeContext(), { fillMissingProvider: false }).patch.readerSharing).toBe(readerSharing);
  }
  for (const readerSharing of [true, 'on', null]) {
    expect(sanitizePreferencesPatch({ readerSharing }, makeContext(), { fillMissingProvider: false }).patch).not.toHaveProperty('readerSharing');
  }
});

describe('Playback EQ preferences', () => {
  test('keeps EQ separate from the stored narration format', () => {
    const { patch } = sanitizePreferencesPatch({
      audioStorageFormat: 'opus',
      playbackEq: { enabled: true, deess: true, lowDb: -20, midDb: 3, highDb: '9', newCodec: 'flac' },
    }, makeContext(), { fillMissingProvider: false });
    expect(patch.audioStorageFormat).toBe('opus');
    expect(patch.playbackEq).toEqual({ enabled: true, deess: true, lowDb: -9, midDb: 3, highDb: 0 });
  });

  test('does not manufacture an EQ preference when one is absent or invalid', () => {
    expect(sanitizePreferencesPatch({}, makeContext(), { fillMissingProvider: false }).patch).not.toHaveProperty('playbackEq');
    expect(sanitizePreferencesPatch({ playbackEq: [] }, makeContext(), { fillMissingProvider: false }).patch).not.toHaveProperty('playbackEq');
  });
});
