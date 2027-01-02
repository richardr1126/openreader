import {
  isBuiltInTtsProviderId,
  TTS_PROVIDER_DEFINITIONS,
  resolveProviderModels,
  type TtsModelDefinition,
  type TtsProviderDefinition,
  type TtsProviderId,
  type TtsProviderType,
} from '@openreader/tts/provider-catalog';
import {
  resolveEffectiveProviderType,
  resolveProviderDefaults,
  resolveTtsModelForProvider,
  resolveTtsProviderModelPolicy,
} from '@openreader/tts/provider-policy';
import { resolvePreferredSharedProviderSlug } from '@/lib/shared/shared-provider-selection';
import type { SharedProviderEntry } from '@/hooks/useSharedProviders';
import type { OpenRouterSpeechModel } from '@openreader/tts/openrouter';

export interface ResolveTtsSettingsViewModelOptions {
  providerRef: string;
  providerType: TtsProviderType;
  modelValue: string;
  customModelInput: string;
  showAllProviderModels: boolean;
  sharedProviders?: SharedProviderEntry[];
  openRouterModels?: OpenRouterSpeechModel[];
}

export interface ProviderPickerOption {
  id: string;
  name: string;
  /** Underlying provider type mapped from the admin-managed shared instance. */
  providerType: TtsProviderId;
}

export interface TtsSettingsViewModel {
  providers: ProviderPickerOption[];
  models: TtsModelDefinition[];
  supportsCustomModel: boolean;
  selectedModelId: string;
  canSubmit: boolean;
  /** The matched shared provider entry, if the current selection is a shared slug. */
  selectedSharedProvider: SharedProviderEntry | null;
  selectedProviderRef: string;
  selectedProviderType: TtsProviderType;
}

const BUILT_IN_DEFINITION_BY_ID: Map<string, TtsProviderDefinition> = new Map(
  TTS_PROVIDER_DEFINITIONS.map((def) => [def.id, def]),
);

export function resolveTtsSettingsViewModel({
  providerRef,
  providerType,
  modelValue,
  customModelInput,
  showAllProviderModels,
  sharedProviders = [],
  openRouterModels,
}: ResolveTtsSettingsViewModelOptions): TtsSettingsViewModel {
  const normalizedInputProviderRef = providerRef.trim();
  // Legacy built-in defaults resolve through the same preferred shared slug as
  // the broker. Keep that alias for the already-selected retired row, so
  // saving unrelated settings neither changes its cache identity nor loses it.
  const legacyRetired = isBuiltInTtsProviderId(normalizedInputProviderRef)
    ? sharedProviders.find(entry => entry.retired && entry.slug === resolvePreferredSharedProviderSlug({ providers: sharedProviders }))
    : undefined;
  const sharedOptions: ProviderPickerOption[] = sharedProviders.filter((entry) => !entry.retired || entry.slug === normalizedInputProviderRef || entry === legacyRetired).map((entry) => ({
    id: entry === legacyRetired ? normalizedInputProviderRef : entry.slug,
    name: entry.retired ? `${entry.displayName} (retired)` : entry.displayName,
    providerType: entry.providerType,
  }));
  const providers = sharedOptions;
  const selectedProviderRef = providers.some((opt) => opt.id === normalizedInputProviderRef)
    ? normalizedInputProviderRef
    : providers[0]?.id ?? '';
  const providerSelectionChanged = selectedProviderRef !== normalizedInputProviderRef;

  const selectedShared = legacyRetired ?? sharedProviders.find((p) => p.slug === selectedProviderRef) ?? null;
  const modelPolicyProviderRef = legacyRetired?.slug ?? selectedProviderRef;
  const selectedProviderType = resolveEffectiveProviderType({
    providerRef: modelPolicyProviderRef,
    providerType,
    sharedProviders,
  });
  const effectiveProviderType = selectedProviderType;
  const knownProviderType = isBuiltInTtsProviderId(effectiveProviderType)
    ? effectiveProviderType
    : null;

  const catalogModels = resolveProviderModels(knownProviderType ?? 'custom-openai', { openRouterModels });
  const providerDefaults = resolveProviderDefaults({
    providerRef: modelPolicyProviderRef,
    providerType: selectedProviderType,
    sharedProviders,
  });
  const defaultModel = resolveTtsModelForProvider({
    providerRef: modelPolicyProviderRef,
    providerType: selectedProviderType,
    model: providerDefaults.defaultModel,
    sharedProviders,
    showAllProviderModels: false,
  });
  const models = (!showAllProviderModels && defaultModel)
    ? [{
      id: defaultModel,
      name: catalogModels.find((model) => model.id === defaultModel)?.name ?? defaultModel,
    }]
    : catalogModels;
  const supportsCustomModel = showAllProviderModels && knownProviderType
    ? BUILT_IN_DEFINITION_BY_ID.has(knownProviderType) && resolveTtsProviderModelPolicy({
      providerRef: modelPolicyProviderRef,
      providerType: knownProviderType,
      model: modelValue,
      sharedProviders,
    }).supportsCustomModel
    : false;
  const normalizedModelValue = (() => {
    if (!showAllProviderModels) {
      return defaultModel;
    }
    const trimmedModel = modelValue.trim();
    const sharedDefault = selectedShared?.defaultModel?.trim() || providerDefaults.defaultModel;
    if (!sharedDefault) return trimmedModel;
    if (!trimmedModel) return sharedDefault;
    if ((providerSelectionChanged || normalizedInputProviderRef === 'default-openai') && trimmedModel === 'kokoro') {
      return sharedDefault;
    }
    return trimmedModel;
  })();
  const isPreset = models.some((model) => model.id === normalizedModelValue);
  const selectedModelId = isPreset
    ? normalizedModelValue
    : supportsCustomModel
      ? 'custom'
      : models[0]?.id ?? '';
  const canSubmit = providers.length > 0 && (
    selectedModelId !== 'custom' ||
    (supportsCustomModel && customModelInput.trim().length > 0)
  );

  return {
    providers,
    models,
    supportsCustomModel,
    selectedModelId,
    canSubmit,
    selectedSharedProvider: selectedShared,
    selectedProviderRef,
    selectedProviderType,
  };
}
