import { getMaxVoicesForProvider, isKokoroModel } from './kokoro';
import { OPENROUTER_BASE_URL, OPENROUTER_DEFAULT_MODEL } from './openrouter';
import {
  getDefaultVoices,
  isBuiltInTtsProviderId,
  providerSupportsCustomModel,
  resolveProviderType,
  resolveVoiceSource,
  supportsNativeModelSpeed,
  supportsTtsInstructions,
  KOKORO_LOCAL_MODEL,
  FISH_AUDIO_VOICES,
  type SharedProviderTypeResolverEntry,
  type TtsProviderId,
  type TtsProviderType,
  type TtsVoiceSource,
} from './provider-catalog';

export interface ResolveTtsPolicyInput {
  providerRef: string | null | undefined;
  providerType?: TtsProviderType | null | undefined;
  model: string | null | undefined;
  sharedProviders?: readonly SharedProviderTypeResolverEntry[];
}

export interface ProviderDefaultResolverEntry extends SharedProviderTypeResolverEntry {
  defaultModel?: string | null;
  defaultInstructions?: string | null;
  defaultModelOptions?: string | null;
}

export interface TtsProviderModelPolicy {
  providerRef: string;
  providerType: TtsProviderType;
  isResolvedProviderType: boolean;
  model: string;
  isKokoroModel: boolean;
  maxVoices: number;
  supportsNativeModelSpeed: boolean;
  /** The fastest model speed the provider accepts; a faster request would be sent at this speed. */
  maxNativeModelSpeed: number;
  supportsInstructions: boolean;
  supportsCustomModel: boolean;
  defaultVoices: string[];
  voiceSource: TtsVoiceSource;
}

export interface ResolvedProviderDefaults {
  providerRef: string;
  providerType: TtsProviderType;
  defaultModel: string;
  defaultVoice: string;
  defaultInstructions: string;
  defaultModelOptions: string;
}

export interface ResolveTtsModelForProviderInput {
  providerRef: string | null | undefined;
  providerType?: TtsProviderType | null | undefined;
  model: string | null | undefined;
  sharedProviders?: readonly ProviderDefaultResolverEntry[];
  fallbackProviderRef?: string | null | undefined;
  showAllProviderModels?: boolean;
}

export const OPENAI_SPEECH_RETIRED_MESSAGE = 'OpenAI speech is retired. Choose another provider or voice. Cached audio is still available.';

/** Only the official Speech API is retired. IDs and display names of compatible
 * servers are arbitrary; inspect the actual endpoint. A missing URL used to
 * fall through to the SDK's official endpoint, so it is not a safe custom server. */
export function isRetiredOpenAiSpeech(providerType: string, baseUrl?: string | null): boolean {
  if (providerType !== 'openai' && providerType !== 'custom-openai') return false;
  if (!baseUrl?.trim()) return true;
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase().replace(/\.+$/, '') === 'api.openai.com';
  } catch {
    return false;
  }
}

export class RetiredOpenAiSpeechError extends Error {
  readonly status = 422;
  readonly retryable = false;
  readonly code = 'OPENAI_SPEECH_RETIRED';

  constructor() {
    super(OPENAI_SPEECH_RETIRED_MESSAGE);
    this.name = 'RetiredOpenAiSpeechError';
  }
}

export function assertSpeechProviderAvailable(providerType: string, baseUrl?: string | null): void {
  if (isRetiredOpenAiSpeech(providerType, baseUrl)) {
    throw new RetiredOpenAiSpeechError();
  }
}

export function defaultModelForProviderType(providerType: TtsProviderId): string {
  if (providerType === 'openrouter') return OPENROUTER_DEFAULT_MODEL;
  if (providerType === 'fish-audio') return 's3-pro-free';
  if (providerType === 'openai') return 'tts-1';
  if (providerType === 'google-ai-studio') return 'gemini-3.8-flash-tts';
  if (providerType === 'replicate') return 'google/gemini-3.1-flash-tts';
  if (providerType === 'kokoro-local') return KOKORO_LOCAL_MODEL;
  return 'kokoro';
}

export function defaultBaseUrlForProviderType(providerType: TtsProviderId): string {
  if (providerType === 'openrouter') return OPENROUTER_BASE_URL;
  if (providerType === 'fish-audio') return 'https://api.fish.audio';
  if (providerType === 'openai') return 'https://api.openai.com/v1';
  if (providerType === 'google-ai-studio') return 'https://generativelanguage.googleapis.com/v1beta';
  return '';
}

export function defaultVoiceForProviderType(providerType: TtsProviderId): string {
  if (providerType === 'openrouter') return FISH_AUDIO_VOICES[0].id;
  if (providerType === 'fish-audio') return FISH_AUDIO_VOICES[0].id;
  if (providerType === 'replicate') return 'Zephyr';
  if (providerType === 'openai') return 'alloy';
  if (providerType === 'google-ai-studio') return 'Zephyr';
  if (providerType === 'kokoro-local') return 'af_heart';
  return 'af_sarah';
}

export function resolveProviderDefaults(input: {
  providerRef: string | null | undefined;
  providerType?: TtsProviderType | null | undefined;
  sharedProviders?: readonly ProviderDefaultResolverEntry[];
  fallbackProviderRef?: string | null | undefined;
}): ResolvedProviderDefaults {
  const sharedProviders = input.sharedProviders ?? [];
  const rawProviderRef = typeof input.providerRef === 'string' ? input.providerRef.trim() : '';
  // The legacy 'default-openai' sentinel meant "use the default" only when no
  // real shared provider has that slug (the env-seeded provider does), matching
  // the server's preference sanitizer.
  const isStaleSentinel = rawProviderRef === 'default-openai'
    && !sharedProviders.some((entry) => entry.slug === rawProviderRef);
  const fallbackRef = typeof input.fallbackProviderRef === 'string' ? input.fallbackProviderRef.trim() : '';
  const providerRef = (isStaleSentinel && fallbackRef ? '' : rawProviderRef) || fallbackRef;
  const providerType = resolveEffectiveProviderType({
    providerRef,
    providerType: input.providerType,
    sharedProviders,
  });
  const shared = sharedProviders.find((entry) => entry.slug === providerRef);
  const sharedDefaultModel = typeof shared?.defaultModel === 'string'
    ? shared.defaultModel.trim()
    : '';
  const sharedDefaultInstructions = typeof shared?.defaultInstructions === 'string'
    ? shared.defaultInstructions
    : '';

  return {
    providerRef,
    providerType,
    defaultModel: sharedDefaultModel || (isBuiltInTtsProviderId(providerType) ? defaultModelForProviderType(providerType) : ''),
    defaultVoice: isBuiltInTtsProviderId(providerType) ? defaultVoiceForProviderType(providerType) : '',
    defaultInstructions: sharedDefaultInstructions,
    defaultModelOptions: shared?.defaultModelOptions ?? '',
  };
}

export function resolveEffectiveProviderType(input: {
  providerRef: string | null | undefined;
  providerType?: TtsProviderType | null | undefined;
  sharedProviders?: readonly SharedProviderTypeResolverEntry[];
}): TtsProviderType {
  const fromRef = resolveProviderType(input.providerRef, input.sharedProviders ?? []);
  if (fromRef !== 'unknown') return fromRef;
  return isBuiltInTtsProviderId(input.providerType) ? input.providerType : 'unknown';
}

export function resolveTtsModelForProvider(input: ResolveTtsModelForProviderInput): string {
  const providerDefaults = resolveProviderDefaults({
    providerRef: input.providerRef,
    providerType: input.providerType,
    sharedProviders: input.sharedProviders,
    fallbackProviderRef: input.fallbackProviderRef,
  });
  const requested = typeof input.model === 'string' ? input.model.trim() : '';
  if (input.showAllProviderModels === false) {
    return providerDefaults.defaultModel || requested;
  }
  return requested || providerDefaults.defaultModel;
}

export function resolveTtsProviderModelPolicy(input: ResolveTtsPolicyInput): TtsProviderModelPolicy {
  const providerRef = input.providerRef || '';
  const providerType = resolveEffectiveProviderType({
    providerRef,
    providerType: input.providerType,
    sharedProviders: input.sharedProviders,
  });
  const model = input.model || '';
  const isResolvedProviderType = isBuiltInTtsProviderId(providerType);
  const isKokoro = providerType !== 'openrouter' && isKokoroModel(model);
  const maxVoices = isResolvedProviderType ? getMaxVoicesForProvider(providerType, model) : 1;

  return {
    providerRef,
    providerType,
    isResolvedProviderType,
    model,
    isKokoroModel: isKokoro,
    maxVoices,
    supportsNativeModelSpeed: isResolvedProviderType
      ? supportsNativeModelSpeed(providerType, model)
      : false,
    maxNativeModelSpeed: providerType === 'fish-audio' || providerType === 'openrouter'
      || (providerType === 'replicate' && model === 'minimax/speech-2.8-turbo') ? 2 : 3,
    supportsInstructions: supportsTtsInstructions(model, providerType),
    supportsCustomModel: isResolvedProviderType
      ? providerSupportsCustomModel(providerType)
      : false,
    defaultVoices: isResolvedProviderType ? getDefaultVoices(providerType, model) : [],
    voiceSource: isResolvedProviderType ? resolveVoiceSource(providerType, model) : 'static',
  };
}
