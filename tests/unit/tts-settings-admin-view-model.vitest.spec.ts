import { describe, expect, test } from 'vitest';

import { cachedVoiceChange } from '../../src/components/player/CachedVoiceList';
import { resolveTtsSettingsViewModel } from '../../src/lib/client/settings/tts-settings';
import type { SharedProviderEntry } from '../../src/hooks/useSharedProviders';

const SHARED: SharedProviderEntry[] = [
  {
    slug: 'shared-openai',
    displayName: 'OpenAI Shared',
    providerType: 'openai',
    defaultModel: 'gpt-4o-mini-tts',
    defaultInstructions: 'Default shared instructions',
    defaultModelOptions: null,
  },
  {
    slug: 'shared-replicate',
    displayName: 'Replicate Shared',
    providerType: 'replicate',
    defaultModel: 'owner/model:ver',
    defaultInstructions: null,
    defaultModelOptions: null,
  },
];

describe('resolveTtsSettingsViewModel (admin/shared modes)', () => {
  test('keeps default-openai selection when that shared provider exists', () => {
    const vm = resolveTtsSettingsViewModel({
      providerRef: 'default-openai',
      providerType: 'unknown',
      modelValue: 'kokoro',
      customModelInput: '',
      showAllProviderModels: true,
      sharedProviders: [
        {
          slug: 'default-openai',
          displayName: 'Default OpenAI',
          providerType: 'openai',
          defaultModel: 'gpt-4o-mini-tts',
          defaultInstructions: null,
          defaultModelOptions: null,
        },
        ...SHARED,
      ],
    });

    expect(vm.selectedProviderRef).toBe('default-openai');
    expect(vm.selectedSharedProvider?.slug).toBe('default-openai');
    expect(vm.selectedModelId).toBe('gpt-4o-mini-tts');
  });

  test('retains a saved retired selection without offering it to other users', () => {
    const providers: SharedProviderEntry[] = [{ ...SHARED[0], retired: true }, SHARED[1]];
    const input = { providerType: 'unknown' as const, modelValue: 'gpt-4o-mini-tts',
      customModelInput: '', showAllProviderModels: true, sharedProviders: providers };
    const existing = resolveTtsSettingsViewModel({ ...input, providerRef: 'shared-openai' });
    expect(existing.selectedProviderRef).toBe('shared-openai');
    expect(existing.selectedModelId).toBe('gpt-4o-mini-tts');
    expect(existing.providers[0].name).toContain('retired');
    const other = resolveTtsSettingsViewModel({ ...input, providerRef: 'shared-replicate' });
    expect(other.providers.map(provider => provider.id)).toEqual(['shared-replicate']);
    // The book's existing Cached list still permits an explicit return to
    // old audio without reopening this provider for new selections.
    expect(cachedVoiceChange({ provider: 'shared-openai', model: 'gpt-4o-mini-tts',
      voice: 'alloy', name: 'Alloy', modelSpeed: 1, segments: 10, durationMs: 30_000, updatedAt: 1 }, providers))
      .toEqual({ voice: 'alloy', nativeSpeed: 1, target: {
        providerRef: 'shared-openai', providerType: 'openai', ttsModel: 'gpt-4o-mini-tts',
      } });

  });

  test('legacy built-in default keeps its retired cached identity visible', () => {
    const legacy: SharedProviderEntry = { ...SHARED[0], slug: 'default-openai', retired: true };
    const vm = resolveTtsSettingsViewModel({ providerRef: 'custom-openai', providerType: 'custom-openai',
      modelValue: 'gpt-4o-mini-tts', customModelInput: 'gpt-4o-mini-tts',
      showAllProviderModels: true, sharedProviders: [legacy] });
    expect(vm.selectedProviderRef).toBe('custom-openai');
    expect(vm.selectedSharedProvider).toBe(legacy);
    expect(vm.providers).toMatchObject([{ id: 'custom-openai', name: expect.stringContaining('retired') }]);
    expect(vm.canSubmit).toBe(true);
  });

  test('legacy retired provider alias keeps a nonstandard locked shared model', () => {
    const legacy: SharedProviderEntry = { ...SHARED[0], slug: 'old-openai', defaultModel: 'tts-1-hd', retired: true };
    const vm = resolveTtsSettingsViewModel({ providerRef: 'openai', providerType: 'openai',
      modelValue: 'tts-1-hd', customModelInput: '', showAllProviderModels: false, sharedProviders: [legacy] });
    expect(vm.selectedProviderRef).toBe('openai');
    expect(vm.selectedModelId).toBe('tts-1-hd');
  });

  test('exposes only shared providers', () => {
    const vm = resolveTtsSettingsViewModel({
      providerRef: 'shared-openai',
      providerType: 'unknown',
      modelValue: 'gpt-4o-mini-tts',
      customModelInput: '',
      showAllProviderModels: true,
      sharedProviders: SHARED,
    });

    expect(vm.providers.map((p) => p.id)).toEqual(['shared-openai', 'shared-replicate']);
  });

  test('invalid provider falls back to first available option', () => {
    const vm = resolveTtsSettingsViewModel({
      providerRef: 'missing-provider',
      providerType: 'unknown',
      modelValue: 'kokoro',
      customModelInput: '',
      showAllProviderModels: true,
      sharedProviders: SHARED,
    });

    expect(vm.selectedSharedProvider?.slug).toBe('shared-openai');
    expect(vm.selectedModelId).toBe('gpt-4o-mini-tts');
  });

  test('custom-model capable providers use custom mode for unknown model ids', () => {
    const vm = resolveTtsSettingsViewModel({
      providerRef: 'shared-replicate',
      providerType: 'unknown',
      modelValue: 'my-custom-model',
      customModelInput: '',
      showAllProviderModels: true,
      sharedProviders: SHARED,
    });

    expect(vm.supportsCustomModel).toBe(true);
    expect(vm.selectedModelId).toBe('custom');
    expect(vm.canSubmit).toBe(false);
  });

  test('non-custom providers fall back to preset model selection', () => {
    const vm = resolveTtsSettingsViewModel({
      providerRef: 'shared-openai',
      providerType: 'unknown',
      modelValue: 'not-in-presets',
      customModelInput: '',
      showAllProviderModels: true,
      sharedProviders: SHARED,
    });

    expect(vm.supportsCustomModel).toBe(false);
    expect(vm.selectedModelId).not.toBe('custom');
    expect(vm.models.length).toBeGreaterThan(0);
  });

  test('legacy default-openai provider ref normalizes to first shared provider', () => {
    const vm = resolveTtsSettingsViewModel({
      providerRef: 'default-openai',
      providerType: 'unknown',
      modelValue: 'kokoro',
      customModelInput: '',
      showAllProviderModels: true,
      sharedProviders: SHARED,
    });

    expect(vm.selectedProviderRef).toBe('shared-openai');
    expect(vm.selectedModelId).toBe('gpt-4o-mini-tts');
  });

  test('showAllProviderModels=false locks model picker to provider default', () => {
    const vm = resolveTtsSettingsViewModel({
      providerRef: 'shared-replicate',
      providerType: 'unknown',
      modelValue: 'my-custom-model',
      customModelInput: 'my-custom-model',
      showAllProviderModels: false,
      sharedProviders: SHARED,
    });

    expect(vm.models).toEqual([{ id: 'owner/model:ver', name: 'owner/model:ver' }]);
    expect(vm.supportsCustomModel).toBe(false);
    expect(vm.selectedModelId).toBe('owner/model:ver');
    expect(vm.canSubmit).toBe(true);
  });
});
