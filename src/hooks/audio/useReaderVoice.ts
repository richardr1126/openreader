import type { TtsProviderType } from '@openreader/tts/provider-catalog';
import type { TtsPlaybackPlanPayload } from '@/lib/client/api/tts';
import type { DocumentVoiceOverride } from '@/types/document-settings';
import { resolveBookVoice } from '@/lib/shared/document-settings';
import { useDefaultVoice } from './useDefaultVoice';
import { useVoiceManagement } from './useVoiceManagement';

export function useReaderVoice(
  override: DocumentVoiceOverride | undefined,
  settings: TtsPlaybackPlanPayload['settings'] | undefined,
  config: {
    providerRef: string; providerType: TtsProviderType; ttsModel: string;
    configVoice: string; voiceSpeed: number; configIsLoading: boolean;
  },
) {
  // The adopted server plan has already checked the provider and model
  // against current policy. A saved override alone is not authoritative.
  const scoped = override?.scope === 'document' ? settings : undefined;
  const providerRef = scoped?.providerRef ?? config.providerRef;
  const providerType = (scoped?.providerType ?? config.providerType) as TtsProviderType;
  const ttsModel = scoped?.ttsModel ?? config.ttsModel;
  const { availableVoices } = useVoiceManagement(providerRef, providerType, ttsModel);
  const usesAccountVoice = providerRef === config.providerRef && ttsModel === config.ttsModel;
  const { voice: defaultVoice, speed } = useDefaultVoice({
    configIsLoading: config.configIsLoading, voiceSpeed: config.voiceSpeed,
    configVoice: usesAccountVoice ? config.configVoice : '', availableVoices, providerRef, providerType, ttsModel,
  });
  const bookVoice = resolveBookVoice({ override, providerRef, ttsModel, defaultVoice, defaultVoiceSpeed: speed });
  return { providerRef, providerType, ttsModel, availableVoices, defaultVoice, speed, bookVoice, bookProviderScoped: Boolean(scoped) };
}
