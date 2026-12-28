import { isKokoroModel } from './kokoro';
import { OPENROUTER_DEFAULT_MODEL, openRouterCapabilities, type OpenRouterSpeechModel } from './openrouter';
import { TRUSTEDROUTER_DEFAULT_MODEL, TRUSTEDROUTER_DEFAULT_VOICES, trustedRouterSupportsSpeed, type TrustedRouterSpeechModel } from './trustedrouter';

export type TtsProviderId = 'custom-openai' | 'replicate' | 'google-ai-studio' | 'openai' | 'fish-audio' | 'openrouter' | 'trustedrouter' | 'kokoro-local';
export type TtsProviderType = TtsProviderId | 'unknown';
export type TtsVoiceSource = 'static' | 'custom-openai-api' | 'replicate-api';
export type ReplicateVoiceInputKey = 'voice' | 'voice_id' | 'speaker';

export interface SharedProviderTypeResolverEntry {
  slug: string;
  providerType: TtsProviderId;
  defaultModel?: string | null;
  defaultInstructions?: string | null;
}

export interface TtsModelDefinition {
  id: string;
  name: string;
}

/**
 * `local` engines run inside the compute worker from downloaded weights and
 * need no account; `external` providers are remote services.
 */
export type TtsProviderKind = 'local' | 'external';

export interface TtsProviderDefinition {
  id: TtsProviderId;
  name: string;
  kind: TtsProviderKind;
  supportsCustomModel: boolean;
  models: (context?: ResolveProviderModelsContext) => TtsModelDefinition[];
}

export interface ResolveProviderModelsContext {
  apiKey?: string;
  openRouterModels?: OpenRouterSpeechModel[];
  trustedRouterModels?: TrustedRouterSpeechModel[];
}

export interface ResolveVoicesOptions {
  provider: TtsProviderId;
  model: string;
  apiKey?: string;
  baseUrl?: string;
}

const OPENAI_MODELS: TtsModelDefinition[] = [
  { id: 'tts-1', name: 'TTS-1' },
  { id: 'tts-1-hd', name: 'TTS-1 HD' },
  { id: 'gpt-4o-mini-tts', name: 'GPT-4o Mini TTS' },
];

// Unknown Fish model headers fall back to paid S3 Pro upstream. Offer only
// explicit supported IDs and reject unknown saved values before execution.
export const FISH_AUDIO_MODELS: TtsModelDefinition[] = [
  { id: 's3-pro-free', name: 'S3 Pro Free' },
  { id: 's3-pro', name: 'S3 Pro' },
  { id: 's2.1-pro-free', name: 'S2.1 Pro Free' },
  { id: 's2.1-pro', name: 'S2.1 Pro' },
  { id: 's2-pro', name: 'S2 Pro' },
  { id: 'drama-3', name: 'Drama 3' },
];

// Public voice references shared by Fish's hosted models. Persist/send the ID;
// names are presentation only and must never become audio/cache identities.
export const FISH_AUDIO_VOICES = [
  { id: '933563129e564b19a115bedd57b7406a', name: 'Sarah' },
  { id: '802e3bc2b27e49c2995d23ef70e6ac89', name: 'Energetic Male' },
  { id: 'bf322df2096a46f18c579d0baa36f41d', name: 'Adrian' },
  { id: 'c70cfb98867a4bfb9ae20d2401257b92', name: 'Delia' },
  { id: 'f3a2b90078d54a65af4b95f63bc7798e', name: 'Sheila' },
] as const;

export function catalogVoiceName(voice: string): string {
  return FISH_AUDIO_VOICES.find(({ id }) => id === voice)?.name ?? voice;
}

const CUSTOM_OPENAI_MODELS: TtsModelDefinition[] = [
  { id: 'kokoro', name: 'Kokoro' },
  { id: 'kitten-tts', name: 'KittenTTS' },
  { id: 'orpheus', name: 'Orpheus' },
  { id: 'custom', name: 'Other' },
];

export const GOOGLE_AI_STUDIO_MODELS: TtsModelDefinition[] = [
  { id: 'gemini-3.8-flash-tts', name: 'Gemini 3.8 Flash TTS' },
  { id: 'gemini-3.8-flash-lite-tts', name: 'Gemini 3.8 Flash-Lite TTS' },
];

/** Retain saved IDs for audio identity, but never submit this retired model. */
export function isRetiredReplicateModel(model: string): boolean {
  return model.trim().split(':', 1)[0] === 'alphanumericuser/kokoro-82m';
}

/** Saved v5 settings and audio keys keep their original model string. Only
 * upstream execution/metadata follows Replicate's renamed model. */
export function replicateExecutionModel(model: string): string {
  return model === 'inworld/tts-1.5-mini' ? 'inworld/realtime-tts-1.5-mini' : model;
}

const REPLICATE_MODELS: TtsModelDefinition[] = [
  { id: 'google/gemini-3.1-flash-tts', name: 'google/gemini-3.1-flash-tts' },
  { id: 'minimax/speech-2.8-turbo', name: 'minimax/speech-2.8-turbo' },
  { id: 'qwen/qwen3-tts', name: 'qwen/qwen3-tts' },
  { id: 'inworld/realtime-tts-1.5-mini', name: 'inworld/realtime-tts-1.5-mini' },
  { id: 'custom', name: 'Other' },
];

/**
 * Kokoro-82M run inside the compute worker on onnxruntime-node. There is no
 * remote service and no key; the worker downloads and verifies the weights on
 * first use. One model, so no custom-model entry.
 */
export const KOKORO_LOCAL_MODEL = 'kokoro-82m' as const;
const KOKORO_LOCAL_MODELS: TtsModelDefinition[] = [{ id: KOKORO_LOCAL_MODEL, name: 'Kokoro-82M' }];

const DEFAULT_MODELS: TtsModelDefinition[] = [{ id: 'tts-1', name: 'TTS-1' }];

export const OPENAI_DEFAULT_VOICES = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'] as const;
export const GPT4O_MINI_DEFAULT_VOICES = ['alloy', 'ash', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer'] as const;
export const KOKORO_DEFAULT_VOICES = [
  'af_alloy', 'af_aoede', 'af_bella', 'af_heart', 'af_jessica', 'af_kore', 'af_nicole', 'af_nova',
  'af_river', 'af_sarah', 'af_sky', 'am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam',
  'am_michael', 'am_onyx', 'am_puck', 'am_santa', 'bf_alice', 'bf_emma', 'bf_isabella', 'bf_lily',
  'bm_daniel', 'bm_fable', 'bm_george', 'bm_lewis', 'ef_dora', 'em_alex', 'em_santa', 'ff_siwis',
  'hf_alpha', 'hf_beta', 'hm_omega', 'hm_psi', 'if_sara', 'im_nicola', 'jf_alpha', 'jf_gongitsune',
  'jf_nezumi', 'jf_tebukuro', 'jm_kumo', 'pf_dora', 'pm_alex', 'pm_santa', 'zf_xiaobei', 'zf_xiaoni',
  'zf_xiaoxiao', 'zf_xiaoyi', 'zm_yunjian', 'zm_yunxi', 'zm_yunxia', 'zm_yunyang',
] as const;
/**
 * The voices the local engine downloads: English (American `a*`, British
 * `b*`), Spanish `e*`, Hindi `h*`, Italian `i*` and Brazilian Portuguese `p*`.
 */
export const KOKORO_LOCAL_VOICES = KOKORO_DEFAULT_VOICES.filter((voice) => /^[abehip][fm]_/.test(voice));

// Replicate model voices
export const GEMINI_FLASH_TTS_VOICES = [
  'Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede',
  'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algenib',
  'Despina', 'Erinome', 'Laomedeia', 'Achernar', 'Algieba', 'Schedar',
  'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix',
  'Sadachbia', 'Sadaltager', 'Sulafat', 'Alnilam', 'Rasalgethi',
] as const;
export const MINIMAX_SPEECH_VOICES = [
  'Deep_Voice_Man', 'Imposing_Manner', 'Elegant_Man', 'Casual_Guy',
  'Friendly_Person', 'Decent_Boy', 'Lively_Girl', 'Exuberant_Girl',
  'Inspirational_girl', 'Young_Knight', 'Abbess', 'Wise_Woman',
] as const;
export const QWEN3_TTS_VOICES = ['Aiden', 'Dylan'] as const;
export const INWORLD_TTS_VOICES = ['Ashley', 'Dennis', 'Alex', 'Darlene'] as const;

const REPLICATE_DEFAULT_VOICES_BY_MODEL: Record<string, readonly string[]> = {
  'google/gemini-3.1-flash-tts': GEMINI_FLASH_TTS_VOICES,
  'minimax/speech-2.8-turbo': MINIMAX_SPEECH_VOICES,
  'qwen/qwen3-tts': QWEN3_TTS_VOICES,
  'inworld/realtime-tts-1.5-mini': INWORLD_TTS_VOICES,
};

export const TTS_PROVIDER_DEFINITIONS: TtsProviderDefinition[] = [
  {
    id: 'openrouter', kind: 'external', name: 'OpenRouter', supportsCustomModel: true,
    models: (context) => [...(context?.openRouterModels ?? [{ id: OPENROUTER_DEFAULT_MODEL, name: 'Fish Audio: S2.1 Pro Free (free)' }]), { id: 'custom', name: 'Other' }],
  },
  {
    id: 'fish-audio',
    kind: 'external',
    name: 'Fish Audio',
    supportsCustomModel: false,
    models: () => FISH_AUDIO_MODELS,
  },
  {
    id: 'custom-openai',
    kind: 'external',
    name: 'OpenAI-compatible server',
    supportsCustomModel: true,
    models: () => CUSTOM_OPENAI_MODELS,
  },
  {
    id: 'replicate',
    kind: 'external',
    name: 'Replicate',
    supportsCustomModel: true,
    models: () => REPLICATE_MODELS,
  },
  {
    id: 'google-ai-studio',
    kind: 'external',
    name: 'Google AI Studio',
    supportsCustomModel: false,
    models: () => GOOGLE_AI_STUDIO_MODELS,
  },
  {
    id: 'trustedrouter', kind: 'external', name: 'TrustedRouter', supportsCustomModel: true,
    models: (context) => [...(context?.trustedRouterModels ?? [{ id: TRUSTEDROUTER_DEFAULT_MODEL, name: 'xAI: Grok Voice TTS 1.0' }]), { id: 'custom', name: 'Other' }],
  },
  {
    id: 'openai',
    kind: 'external',
    name: 'OpenAI',
    supportsCustomModel: false,
    models: () => OPENAI_MODELS,
  },
  {
    id: 'kokoro-local',
    kind: 'local',
    name: 'Kokoro (local)',
    supportsCustomModel: false,
    models: () => KOKORO_LOCAL_MODELS,
  },
];

const BUILT_IN_PROVIDER_ID_SET: ReadonlySet<TtsProviderId> = new Set(
  TTS_PROVIDER_DEFINITIONS.map((definition) => definition.id),
);
const TTS_PROVIDER_TYPE_SET: ReadonlySet<TtsProviderType> = new Set([
  ...TTS_PROVIDER_DEFINITIONS.map((definition) => definition.id),
  'unknown',
]);

const MODELS_WITH_INSTRUCTIONS = new Set([
  's3-pro',
  's3-pro-free',
  's2-pro',
  's2.1-pro',
  's2.1-pro-free',
  'drama-3',
  'gpt-4o-mini-tts',
  'google/gemini-3.1-flash-tts',
  'qwen/qwen3-tts',
]);

const REPLICATE_MODELS_WITHOUT_NATIVE_SPEED = new Set([
  'google/gemini-3.1-flash-tts',
  'qwen/qwen3-tts',
]);

export function supportsTtsInstructions(model: string | null | undefined, provider?: string): boolean {
  if (provider === 'google-ai-studio') return GOOGLE_AI_STUDIO_MODELS.some(({ id }) => id === model);
  if (provider === 'trustedrouter') return false;
  return !!model && (provider === 'openrouter' ? openRouterCapabilities(model).instructions : MODELS_WITH_INSTRUCTIONS.has(model));
}

export function isBuiltInTtsProviderId(value: string | null | undefined): value is TtsProviderId {
  return typeof value === 'string' && BUILT_IN_PROVIDER_ID_SET.has(value as TtsProviderId);
}

export function isLocalTtsProviderType(value: string | null | undefined): boolean {
  return getProviderDefinition(value)?.kind === 'local';
}

export function isTtsProviderType(value: unknown): value is TtsProviderType {
  return typeof value === 'string' && TTS_PROVIDER_TYPE_SET.has(value as TtsProviderType);
}

export function resolveProviderType(
  providerRef: string | null | undefined,
  sharedProviders: readonly SharedProviderTypeResolverEntry[] = [],
): TtsProviderType {
  if (isBuiltInTtsProviderId(providerRef)) {
    return providerRef;
  }

  if (!providerRef) {
    return 'unknown';
  }

  const shared = sharedProviders.find((entry) => entry.slug === providerRef);
  return shared ? shared.providerType : 'unknown';
}

export function supportsNativeModelSpeed(provider: TtsProviderId, model: string | null | undefined): boolean {
  if (provider === 'google-ai-studio') return false;
  if (provider === 'openrouter') return openRouterCapabilities(model || '').nativeSpeed;
  if (provider === 'trustedrouter') return trustedRouterSupportsSpeed(model || '');
  if (!model) {
    return true;
  }

  if (provider === 'replicate') {
    return !REPLICATE_MODELS_WITHOUT_NATIVE_SPEED.has(model);
  }

  return true;
}

export function getProviderDefinition(provider: string | null | undefined): TtsProviderDefinition | undefined {
  return isBuiltInTtsProviderId(provider)
    ? TTS_PROVIDER_DEFINITIONS.find((definition) => definition.id === provider)
    : undefined;
}

export function resolveProviderModels(provider: TtsProviderId, context?: ResolveProviderModelsContext): TtsModelDefinition[] {
  return getProviderDefinition(provider)?.models(context) ?? DEFAULT_MODELS;
}

export function providerSupportsCustomModel(provider: TtsProviderId): boolean {
  return getProviderDefinition(provider)?.supportsCustomModel ?? false;
}

export function getDefaultVoices(provider: TtsProviderId, model: string): string[] {
  if (provider === 'openrouter') return model.startsWith('fish-audio/')
    ? [...FISH_AUDIO_VOICES.map(({ id }) => id), 'default']
    : openRouterCapabilities(model).automaticVoice ? ['default'] : [];
  if (provider === 'trustedrouter') return model === TRUSTEDROUTER_DEFAULT_MODEL ? [...TRUSTEDROUTER_DEFAULT_VOICES] : [];
  if (provider === 'fish-audio') return FISH_AUDIO_MODELS.some(({ id }) => id === model)
    ? [...FISH_AUDIO_VOICES.map(({ id }) => id), 'default'] : [];
  if (provider === 'openai') {
    return supportsTtsInstructions(model) ? [...GPT4O_MINI_DEFAULT_VOICES] : [...OPENAI_DEFAULT_VOICES];
  }

  if (provider === 'custom-openai') {
    // Kokoro models get the kokoro voice set; any other OpenAI-compatible model
    // falls back to the canonical OpenAI six, which such servers generally accept.
    return isKokoroModel(model) ? [...KOKORO_DEFAULT_VOICES] : [...OPENAI_DEFAULT_VOICES];
  }

  if (provider === 'replicate') {
    const executionModel = replicateExecutionModel(model);
    if (isRetiredReplicateModel(model)) return [];
    return REPLICATE_DEFAULT_VOICES_BY_MODEL[executionModel] ? [...REPLICATE_DEFAULT_VOICES_BY_MODEL[executionModel]] : ['default'];
  }

  if (provider === 'google-ai-studio') return GOOGLE_AI_STUDIO_MODELS.some(({ id }) => id === model) ? [...GEMINI_FLASH_TTS_VOICES] : [];

  if (provider === 'kokoro-local') {
    return [...KOKORO_LOCAL_VOICES];
  }

  return [...OPENAI_DEFAULT_VOICES];
}

function parseReplicateModelIdentifier(model: string): {
  owner: string;
  name: string;
  version?: string;
} | null {
  const [ref, version] = model.split(':', 2);
  const segments = ref.split('/');
  if (segments.length !== 2 || !segments[0] || !segments[1]) {
    return null;
  }

  const parsed = {
    owner: segments[0],
    name: segments[1],
  };

  return version
    ? { ...parsed, version }
    : parsed;
}

export function resolveVoiceSource(provider: TtsProviderId, model: string): TtsVoiceSource {
  if (provider === 'replicate' && isRetiredReplicateModel(model)) return 'static';
  if (provider === 'replicate' && parseReplicateModelIdentifier(model) !== null) {
    return 'replicate-api';
  }

  if (provider === 'custom-openai') {
    return 'custom-openai-api';
  }

  return 'static';
}
