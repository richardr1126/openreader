import type { NextRequest } from 'next/server';
import { isBuiltInTtsProviderId } from '@openreader/tts/provider-catalog';
import { resolvePreferredSharedProviderSlug } from '@/lib/shared/shared-provider-selection';
import { parseLocalKokoroVoiceBlend } from '@openreader/tts/kokoro';
import { resolveTtsLanguage } from '@openreader/tts/language';
import { resolveEffectiveOpenRouterOptions } from '@openreader/tts/openrouter';
import { normalizeSpeechText } from '@openreader/tts/speech-text';
import { effectiveVoiceCustomization } from '@openreader/tts/voice-customization';
import { resolveVoices } from '@openreader/tts/voice-resolution';
import { isRetiredOpenAiSpeech, OPENAI_SPEECH_RETIRED_MESSAGE, resolveProviderDefaults, resolveTtsModelForProvider, resolveTtsProviderModelPolicy } from '@openreader/tts/provider-policy';
import type { ReaderPayload, ReaderPlaybackPreparation } from '@/types/reader-bootstrap';
import { mergeDocumentSettings, resolveBookVoice } from '@/lib/shared/document-settings';
import { assertAuthoritativePlaybackPlan, normalizePlaybackPlan } from '@/lib/shared/playback-plan';
import { listAdminProviders } from '@/lib/server/admin/providers';
import { resolveTtsCredentials } from '@/lib/server/admin/resolve-credentials';
import { ComputeWorkerClient, getComputeWorkerClient, isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import { documentCreatedAtMs, resolvePdfSkipBlockKinds } from '@/lib/server/tts/document-skip-kinds';
import type { ComputeOperation, TtsPlaybackPlanResult } from '@/lib/server/compute-worker/protocol';
import type { ComputeLimitPolicyDocument } from '@openreader/runtime-config/compute-limits';
import { getResolvedRuntimeConfig } from '@/lib/server/runtime-config';
import { ComputeAdmissionLimitedError, createAdmittedComputeOperation } from '@/lib/server/compute-limits/run-admitted';
import { buildTtsPlaybackPlanningInput, toTtsPlaybackPlanRequest, type ParsedTtsPlaybackRequestBody } from '@/lib/server/tts/playback-request';
import { buildPlaybackGrid, readTtsPlaybackPlanArtifact } from '@/lib/server/tts/playback-plans';
import type { ResolvedSegmentDocumentScope } from '@/lib/server/tts/segments-auth';
import { listClonedVoices } from '@/lib/server/tts/cloned-voices';
import { resolveSpeechPreferences } from '@/lib/server/tts/speech-preferences';
import type { ReaderBootstrapResolution } from './bootstrap';
import { getNarrationStorageCapabilities } from '@/lib/server/tts/storage-capabilities';
import { isTtsStandaloneAudioFormat } from '@openreader/tts/types';

/**
 * A caller's choice of an enabled provider, its model, a voice from it and the
 * model's speed. With `checkVoice`, a named voice is checked against the
 * provider's own list, and an unreachable provider is refused rather than guessed at.
 */
export type SpeechSelection = { provider?: string; model?: string; voice?: string; modelSpeed?: number; checkVoice?: boolean; generationOnly?: boolean };

/**
 * Resolves the playback request for a user's saved voice and document settings.
 * A selection replaces them. Saved voices and options apply only to the saved
 * provider and model, because they do not carry across them; the saved model
 * speed does, wherever the model has one.
 */
export async function resolveDefaultPlaybackRequest(
  documentId: string,
  scope: ResolvedSegmentDocumentScope,
  settings: ReturnType<typeof mergeDocumentSettings>,
  storedPreferences: Record<string, unknown>,
  documentLanguage?: string | null,
  selection: SpeechSelection = {},
): Promise<ParsedTtsPlaybackRequestBody | { error: string; invalid?: true }> {
  const speech = await resolveSpeechSettings(scope.userId, settings, storedPreferences, documentLanguage, selection);
  if ('error' in speech) return speech;
  const { preferences, language } = speech;
  return {
    documentId,
    settings: speech.settings,
    startLocation: {},
    maxBlockLength: settings.playback?.maxSegmentLength ?? preferences.ttsSegmentMaxBlockLength,
    language,
    ...(scope.readerType === 'pdf'
      ? {
        skipBlockKinds: resolvePdfSkipBlockKinds(
          settings.pdf?.skipBlockKinds,
          storedPreferences,
          await documentCreatedAtMs(documentId, scope.storageUserId),
        ),
      }
      : {}),
  };
}

/**
 * The speech settings for a user's saved voice and a document's settings, or
 * for no document at all (pass default document settings). A selection
 * replaces the saved provider, model, voice and speed.
 */
export async function resolveSpeechSettings(
  userId: string,
  settings: ReturnType<typeof mergeDocumentSettings>,
  storedPreferences: Record<string, unknown>,
  documentLanguage?: string | null,
  selection: SpeechSelection = {},
): Promise<{
  settings: ParsedTtsPlaybackRequestBody['settings'];
  language: string;
  preferences: ReturnType<typeof resolveSpeechPreferences>['preferences'];
} | { error: string; invalid?: true; retired?: true }> {
  const [runtimeConfig, providers] = await Promise.all([
    getResolvedRuntimeConfig(),
    listAdminProviders(),
  ]);
  const { normalization, preferences, provider: savedProvider } = resolveSpeechPreferences(storedPreferences, runtimeConfig, providers);
  const { sharedProviders } = normalization;
  if (selection.provider && !sharedProviders.some(({ slug }) => slug === selection.provider)) {
    return { error: 'That speech provider is not available. Use one from the list of providers.', invalid: true };
  }
  const documentSelection = runtimeConfig.enableTtsProvidersTab && settings.voiceOverride?.scope === 'document'
    && sharedProviders.some(({ slug }) => slug === settings.voiceOverride?.providerRef)
    ? settings.voiceOverride : undefined;
  const selectedProvider = selection.provider ?? documentSelection?.providerRef;
  const selectedModel = selection.model ?? (!selection.provider ? documentSelection?.ttsModel : undefined);
  const provider = selectedProvider && selectedProvider !== savedProvider.providerRef
    ? resolveProviderDefaults({ providerRef: selectedProvider, sharedProviders, fallbackProviderRef: runtimeConfig.defaultTtsProvider })
    : savedProvider;
  // Match the credential broker's built-in-ID fallback policy without changing
  // the saved playback identity. Its worker call does not supply a fallback slug.
  const generationSlug = selection.generationOnly && isBuiltInTtsProviderId(provider.providerRef)
    ? resolvePreferredSharedProviderSlug({ providers: providers.filter(entry => entry.enabled) })
    : provider.providerRef;
  const record = providers.find(entry => entry.slug === generationSlug);
  if (selection.generationOnly && record && isRetiredOpenAiSpeech(record.providerType, record.baseUrl)) {
    return { error: OPENAI_SPEECH_RETIRED_MESSAGE, retired: true };
  }
  const savedModel = preferences.ttsModel || savedProvider.defaultModel;
  const model = selectedModel
    ? resolveTtsModelForProvider({ providerRef: provider.providerRef, providerType: provider.providerType, model: selectedModel,
      sharedProviders, fallbackProviderRef: runtimeConfig.defaultTtsProvider, showAllProviderModels: runtimeConfig.showAllProviderModels })
    : provider === savedProvider ? savedModel : provider.defaultModel;
  const usesSavedSpeech = provider === savedProvider && model === savedModel;
  const policy = resolveTtsProviderModelPolicy({
    providerRef: provider.providerRef,
    providerType: provider.providerType,
    model,
  });
  const bookVoice = resolveBookVoice({
    override: settings.voiceOverride,
    providerRef: provider.providerRef,
    ttsModel: model,
    defaultVoice: usesSavedSpeech ? preferences.voice : '',
    defaultVoiceSpeed: preferences.voiceSpeed,
  });
  // Resolve the same unsaved default as the voice picker before naming the
  // audio cache. Plans may be shared by different voices; the plan's settings
  // hash therefore cannot identify the initial cached-audio view.
  if (selection.voice?.startsWith('clone:')) {
    const clones = await listClonedVoices(userId);
    if (!clones.some(({ id, providerRef, model: cloneModel }) => id === selection.voice && providerRef === provider.providerRef && cloneModel === model)) {
      return { error: 'That voice is not available for this provider and model. Use one from the list of voices.', invalid: true };
    }
  } else if (selection.voice && policy.voiceSource === 'static' && provider.providerType === 'kokoro-local') {
    try {
      parseLocalKokoroVoiceBlend(selection.voice, voice => policy.defaultVoices.includes(voice));
    } catch {
      return { error: 'Choose listed Kokoro voices with correctly formatted blend weights that add up to more than zero.', invalid: true };
    }
  } else if (selection.voice && policy.voiceSource === 'static' && !selection.voice.includes('+') && !policy.defaultVoices.includes(selection.voice)) {
    return { error: 'That voice is not available for this provider and model. Use an ID from the list of voices.', invalid: true };
  }
  // The cache is named by the speed asked for, so a speed the provider can't
  // reach must not name audio made at a slower one.
  if (policy.supportsNativeModelSpeed && selection.modelSpeed !== undefined && selection.modelSpeed > policy.maxNativeModelSpeed) {
    return { error: `This model's speed goes up to ${policy.maxNativeModelSpeed}.`, invalid: true };
  }
  let voice = selection.voice || bookVoice.voice;
  // A static catalogue needs no credentials. An unconfigured installation
  // must still support reading with an estimated timeline; only generation
  // requires a configured provider.
  const checkNamedVoice = Boolean(selection.checkVoice && selection.voice
    && !selection.voice.startsWith('clone:') && policy.voiceSource !== 'static');
  if ((!voice || checkNamedVoice) && policy.voiceSource !== 'static' && normalization.sharedProviders.length > 0) {
    const credentials = await resolveTtsCredentials({
      providerHeader: provider.providerRef,
      fallbackProvider: runtimeConfig.defaultTtsProvider,
    });
    if ('error' in credentials) {
      return { error: 'The playback provider is unavailable.' };
    }
    const listed = await resolveVoices({
      provider: credentials.provider,
      model,
      apiKey: credentials.apiKey,
      baseUrl: credentials.baseUrl,
    });
    // Standard voices stand in for a provider that did not answer; a request
    // that names its audio must not be built on that guess.
    if (selection.checkVoice && listed.status === 'unreachable') {
      return { error: 'The speech provider can\'t be reached, so its voices can\'t be checked. Try again once it is back.' };
    }
    // A blend such as `af_bella(2)+af_sky` names listed voices with weights.
    if (checkNamedVoice && listed.status === 'listed'
      && voice.split('+').some((part) => !listed.voices.includes(part.trim().replace(/\([\d.]+\)$/, '')))) {
      return { error: 'That voice is not available for this provider and model. Use an ID from the list of voices.', invalid: true };
    }
    voice ||= listed.voices[0] ?? policy.defaultVoices[0] ?? '';
  }
  voice ||= policy.defaultVoices[0] ?? '';
  const language = resolveTtsLanguage({
    configuredLanguage: settings.language || 'auto',
    documentLanguage,
    voice,
  });
  return {
    preferences,
    language,
    settings: {
      providerRef: provider.providerRef,
      providerType: provider.providerType,
      ttsModel: model,
      voice,
      nativeSpeed: policy.supportsNativeModelSpeed
        ? selection.modelSpeed ?? Math.min(bookVoice.voiceSpeed, policy.maxNativeModelSpeed) : 1,
      ...(provider.providerType === 'openrouter'
        ? { ttsModelOptions: resolveEffectiveOpenRouterOptions(model, usesSavedSpeech ? preferences.ttsModelOptions : undefined, provider.defaultModelOptions) }
        : {}),
      ...(policy.supportsInstructions && ((usesSavedSpeech && preferences.ttsInstructions) || provider.defaultInstructions)
        ? { ttsInstructions: (usesSavedSpeech && preferences.ttsInstructions) || provider.defaultInstructions }
        : {}),
      language,
      speechText: normalizeSpeechText({ ...preferences.speechText, ...settings.speechText }),
      voiceCustomization: effectiveVoiceCustomization({ ...preferences.voiceCustomization, ...settings.voiceCustomization }, provider.providerType),
    },
  };
}

/**
 * Reports the canonical plan operation for one playback request without
 * creating one. A held plan from another layout is refused by the worker with
 * PLAN_LAYOUT_CHANGED, even when nothing has planned the current layout yet.
 */
export function findPlaybackPlanOperation(input: {
  parsed: ParsedTtsPlaybackRequestBody;
  scope: ResolvedSegmentDocumentScope;
  planningInput: Awaited<ReturnType<typeof buildTtsPlaybackPlanningInput>>;
}): Promise<ComputeOperation | null> {
  return new ComputeWorkerClient().resolveTtsPlaybackPlanOperation({
    ...toTtsPlaybackPlanRequest({ parsed: input.parsed, scope: input.scope, ...input.planningInput }),
    ...(input.parsed.planObjectKey ? { planObjectKey: input.parsed.planObjectKey } : {}),
  });
}

/** Creates or reuses the canonical plan operation for one playback request. */
export async function createAdmittedPlaybackPlanOperation(input: {
  parsed: ParsedTtsPlaybackRequestBody;
  scope: ResolvedSegmentDocumentScope;
  planningInput: Awaited<ReturnType<typeof buildTtsPlaybackPlanningInput>>;
  policy: ComputeLimitPolicyDocument;
  retryFailed?: boolean;
}): Promise<ComputeOperation> {
  const { parsed, scope, planningInput } = input;
  const client = new ComputeWorkerClient();
  const request = toTtsPlaybackPlanRequest({ parsed, scope, ...planningInput });
  const existing = await client.resolveTtsPlaybackPlanOperation(request);
  if (existing && (existing.status !== 'failed' || input.retryFailed === false || existing.error?.code === 'PLAN_CACHE_MISSING')) return existing;
  return createAdmittedComputeOperation({
    policy: input.policy,
    action: 'tts_playback_plan',
    requestKey: `${parsed.documentId}:${scope.documentVersion}:${planningInput.settingsHash}`,
    subject: {
      userId: scope.userId,
      isAnonymous: scope.isAnonymousUser,
    },
    create: () => client.createTtsPlaybackPlanOperation(request),
  });
}

export type PreparedReaderPlan = {
  plan: ReaderPayload['plan'];
  request: ReaderPlaybackPreparation['request'];
  loadInitialTimeline: () => Promise<ReaderPlaybackPreparation['seekLayout']>;
};

export async function resolveReaderPlaybackPlan(
  request: NextRequest,
  documentId: string,
  scope: ResolvedSegmentDocumentScope,
  settings: ReturnType<typeof mergeDocumentSettings>,
  storedPreferences: Record<string, unknown>,
  documentLanguage?: string | null,
): Promise<ReaderBootstrapResolution | PreparedReaderPlan> {
  if (!isComputeWorkerAvailable()) {
    return {
      result: {
        status: 'error',
        message: 'The compute worker required for reader playback is unavailable.',
        retryable: true,
      },
    };
  }
  const parsed = await resolveDefaultPlaybackRequest(documentId, scope, settings, storedPreferences, documentLanguage);
  if ('error' in parsed) return { result: { status: 'error', message: parsed.error, retryable: true } };
  const runtimeConfig = await getResolvedRuntimeConfig();
  const preferredFormat = storedPreferences.audioStorageFormat;
  if (isTtsStandaloneAudioFormat(preferredFormat)
    && request.nextUrl.searchParams.getAll('audio').includes(preferredFormat)
    && (await getNarrationStorageCapabilities())[preferredFormat]) {
    parsed.settings.audioStorageFormat = preferredFormat;
  }
  const planningInput = await buildTtsPlaybackPlanningInput(parsed, scope);
  let operation;
  try {
    operation = await createAdmittedPlaybackPlanOperation({
      parsed,
      scope,
      planningInput,
      policy: runtimeConfig.computeLimitPolicies,
    });
  } catch (error) {
    if (!(error instanceof ComputeAdmissionLimitedError)) throw error;
    return {
      result: {
        status: 'error',
        message: error.message,
        retryable: true,
      },
    };
  }
  if (operation.status === 'queued' || operation.status === 'running') {
    return { result: { status: 'pending' }, operationId: operation.opId };
  }
  if (operation.status === 'failed') {
    return {
      result: {
        status: 'error',
        message: operation.error?.message || 'The reading plan could not be prepared.',
        retryable: operation.error?.code !== 'PLAN_CACHE_MISSING',
        ...(operation.error?.code === 'PLAN_CACHE_MISSING' ? { code: operation.error.code } : {}),
      },
    };
  }
  const result = operation.result as TtsPlaybackPlanResult | undefined;
  if (!result?.planObjectKey) {
    return {
      result: {
        status: 'error',
        message: 'The reading plan completed without an artifact.',
        retryable: true,
      },
    };
  }
  const read = await readTtsPlaybackPlanArtifact(result.planObjectKey, operation.opId).catch((error: unknown) => {
    const missing = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (missing.name === 'NoSuchKey' || missing.name === 'NotFound' || missing.$metadata?.httpStatusCode === 404) return null;
    throw error;
  });
  if (!read) return { result: { status: 'error', code: 'PLAN_CACHE_MISSING', retryable: false,
    message: 'The reading plan is missing. Clear the document cache in Storage to rebuild it safely.' } };
  const { artifact, body } = read;
  if (artifact.storageUserId && artifact.storageUserId !== scope.storageUserId) {
    return {
      result: {
        status: 'error',
        message: 'Reading plan scope mismatch.',
        retryable: false,
      },
    };
  }
  const plan = assertAuthoritativePlaybackPlan(normalizePlaybackPlan({
      ...JSON.parse(body) as Record<string, unknown>,
      planId: operation.opId,
      planObjectKey: result.planObjectKey,
      planSignature: result.planSignature,
      startOrdinal: result.startOrdinal,
      plannedCount: result.plannedCount,
    }), { documentId, readerType: scope.readerType });
  return {
    plan,
    request: {
      documentId,
      settings: parsed.settings,
      planning: {
        maxBlockLength: parsed.maxBlockLength,
        language: parsed.language,
        ...(scope.readerType === 'pdf' ? { skipBlockKinds: parsed.skipBlockKinds } : {}),
      },
    },
    loadInitialTimeline: async () => {
      const { segments: completed } = artifact.segments.length === 0 ? { segments: [] }
        : await getComputeWorkerClient().listTtsPlaybackScopeCompletedSegments({
          storageUserId: scope.storageUserId,
          documentId,
          documentVersion: scope.documentVersion,
          settingsHash: planningInput.settingsHash,
          planObjectKey: result.planObjectKey,
        });
      return {
        planId: operation.opId,
        startOrdinal: 0,
        generationStartOrdinal: 0,
        status: null,
        ...buildPlaybackGrid({
          artifact,
          settingsJson: parsed.settings,
          completedDurations: new Map(completed.map((segment) => [segment.ordinal, segment.durationMs])),
          startOrdinal: 0,
        }),
      };
    },
  };
}
