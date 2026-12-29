'use client';

import { useCallback, useRef, type MutableRefObject } from 'react';
import toast from 'react-hot-toast';
import { useQueryClient } from '@tanstack/react-query';

import type { TTSSentenceAlignment } from '@/types/tts';
import type { AppConfigValues } from '@/types/config';
import type { TtsProviderType } from '@openreader/tts/provider-catalog';
import { DEFAULT_DOCUMENT_SETTINGS, type DocumentSettings, type BookSpeechSettings } from '@/types/document-settings';
import { documentPlaybackVoice } from '@/lib/client/api/documents';
import { ReaderSettingsUncertainError, writeReaderSettings } from '@/lib/client/reader-settings-writes';
import { useAuthSession } from '@/hooks/useAuthSession';
import { mergeDocumentSettings } from '@/lib/shared/document-settings';
import { queryKeys } from '@/lib/client/query-keys';

type UseTtsPlaybackSettingsInput = {
  isPlaying: boolean;
  playbackIntentRef: MutableRefObject<number>;
  sentenceAlignmentCacheRef: MutableRefObject<Map<string, TTSSentenceAlignment>>;
  abortAudio: () => void;
  resetPlaybackPlan: (options?: { resetSelection?: boolean; resetSeekLayout?: boolean }) => void;
  setAudioSpeed: (speed: number) => void;
  setCurrentSentenceAlignment: (alignment: TTSSentenceAlignment | undefined) => void;
  setCurrentWordIndex: (wordIndex: number | null) => void;
  setIsPlaying: (isPlaying: boolean) => void;
  setIsProcessing: (isProcessing: boolean) => void;
  documentId: string | null;
  readerSettings: DocumentSettings | null;
  setReaderSettings: (settings: DocumentSettings) => void;
  providerRef: string;
  providerType: TtsProviderType;
  ttsModel: string;
  /** The saved instructions and model options, restored if a provider switch has to be undone. */
  ttsInstructions: string;
  ttsModelOptions: string;
  defaultVoice: string;
  defaultVoiceSpeed: number;
  updateConfigKey: <K extends keyof AppConfigValues>(key: K, value: AppConfigValues[K]) => Promise<void>;
  updateConfig: (patch: Partial<AppConfigValues>) => Promise<void>;
  reacquirePlaybackPlan: () => Promise<void>;
};

export type BookVoiceChange = {
  voice?: string | null;
  nativeSpeed?: number | null;
  /** The provider and model the voice belongs to, when it is not the current one. */
  target?: { providerRef: string; providerType: TtsProviderType; ttsModel: string };
};

export function useTtsPlaybackSettings(input: UseTtsPlaybackSettingsInput) {
  const {
    isPlaying,
    playbackIntentRef,
    sentenceAlignmentCacheRef,
    abortAudio,
    resetPlaybackPlan,
    setAudioSpeed,
    setCurrentSentenceAlignment,
    setCurrentWordIndex,
    setIsPlaying,
    setIsProcessing,
    documentId,
    readerSettings,
    setReaderSettings,
    providerRef,
    providerType,
    ttsModel,
    ttsInstructions,
    ttsModelOptions,
    defaultVoice,
    defaultVoiceSpeed,
    updateConfigKey,
    updateConfig,
    reacquirePlaybackPlan,
  } = input;
  /** The latest book voice change; an older one that fails must not undo it. */
  const voiceChangeSeq = useRef(0);
  const voiceSaveInFlight = useRef(false);
  const queryClient = useQueryClient();
  const { data: session } = useAuthSession();
  const accountId = session?.user?.id;

  const clearSegmentCaches = useCallback(() => {
    const wasPlaying = isPlaying;
    playbackIntentRef.current += 1;
    resetPlaybackPlan({ resetSelection: false });
    abortAudio();
    sentenceAlignmentCacheRef.current.clear();
    setCurrentSentenceAlignment(undefined);
    setCurrentWordIndex(null);
    if (wasPlaying) {
      setIsProcessing(true);
      setIsPlaying(false);
    }
    void reacquirePlaybackPlan().finally(() => {
      setIsProcessing(false);
    });
  }, [
    abortAudio,
    isPlaying,
    resetPlaybackPlan,
    playbackIntentRef,
    reacquirePlaybackPlan,
    sentenceAlignmentCacheRef,
    setCurrentSentenceAlignment,
    setCurrentWordIndex,
    setIsPlaying,
    setIsProcessing,
  ]);

  // A restart resets the plan, so playback stops until the user plays again.
  const restartAfterConfigUpdate = useCallback(async (
    applyLocalState: () => void,
    update: () => Promise<void>,
  ) => {
    playbackIntentRef.current += 1;
    setIsProcessing(true);
    setIsPlaying(false);
    abortAudio();
    resetPlaybackPlan({ resetSelection: false });
    applyLocalState();
    await update();
    await reacquirePlaybackPlan();
    setIsProcessing(false);
  }, [
    abortAudio,
    playbackIntentRef,
    reacquirePlaybackPlan,
    resetPlaybackPlan,
    setIsPlaying,
    setIsProcessing,
  ]);

  /**
   * Changes this book's own voice and/or model speed as one restart: a single
   * plan reset and reacquire. `null` returns that field to the user's default,
   * and a value equal to the default is not stored as an override.
   *
   * A `target` on another provider or model first switches the saved provider
   * and model (for every book, as Settings does), then binds this book's voice
   * to it. Its values are stored as given, since the defaults belong to the
   * provider being left.
   */
  const setBookVoiceAndRestart = useCallback((change: BookVoiceChange) => {
    if (!documentId || !readerSettings || voiceSaveInFlight.current) return;
    if (change.voice === undefined && change.nativeSpeed === undefined) return;
    const switching = change.target
      && (change.target.providerRef !== providerRef || change.target.ttsModel !== ttsModel)
      ? change.target : null;
    const boundRef = switching?.providerRef ?? providerRef;
    const boundModel = switching?.ttsModel ?? ttsModel;
    const current = readerSettings.voiceOverride;
    const documentScoped = current?.scope === 'document';
    const resetProvider = !switching && change.voice === null && change.nativeSpeed === null;
    const matching = current?.providerRef === boundRef && current.ttsModel === boundModel ? current : undefined;
    const pick = <T,>(next: T | null | undefined, existing: T | undefined, fallback: T): T | undefined => {
      if (next === undefined) return existing;
      const value = next ?? undefined;
      return !switching && value === fallback ? undefined : value;
    };
    const next = mergeDocumentSettings(DEFAULT_DOCUMENT_SETTINGS, {
      ...readerSettings,
      voiceOverride: {
        ...(documentScoped && !resetProvider ? { scope: 'document' } : {}),
        providerRef: boundRef,
        ttsModel: boundModel,
        voice: pick(change.voice, matching?.voice, defaultVoice),
        voiceSpeed: pick(change.nativeSpeed, matching?.voiceSpeed, defaultVoiceSpeed),
      },
    });
    const previous = readerSettings;
    const seq = ++voiceChangeSeq.current;
    voiceSaveInFlight.current = true;
    void restartAfterConfigUpdate(
      () => setReaderSettings(next),
      async () => {
        // A failed save rolls back here instead of throwing, so the restart
        // still reacquires the plan and clears processing.
        let switched = false;
        let reconciled = false;
        try {
          if (switching && !documentScoped) {
            // The new provider's own instructions and options, as the cached-voice
            // check assumed: the ones saved for the provider being left would
            // name different audio.
            await updateConfig({ providerRef: switching.providerRef, providerType: switching.providerType, ttsModel: switching.ttsModel,
              ttsInstructions: '', ttsModelOptions: '' });
            switched = true;
          }
          let saved;
          try {
            saved = await documentPlaybackVoice(documentId, {
              override: next.voiceOverride ?? null, expectedOverride: previous.voiceOverride ?? null,
            });
          } catch (error) {
            if ((error as { status?: number } | null)?.status !== 409) throw error;
            const latest = await documentPlaybackVoice(documentId);
            if (seq !== voiceChangeSeq.current) return;
            const restored = { ...previous, voiceOverride: latest.override ?? undefined };
            setReaderSettings(restored);
            reconciled = true;
            throw error;
          }
          if (seq !== voiceChangeSeq.current) return;
          const acknowledged = { ...next, voiceOverride: saved.override ?? undefined };
          setReaderSettings(acknowledged);
        } catch (error) {
          console.error('Could not save book voice:', error);
          toast.error('Could not save this book\'s voice');
          // A newer change has already replaced this one's settings and provider.
          if (seq !== voiceChangeSeq.current) return;
          if (!reconciled) setReaderSettings(previous);
          // Other books follow the saved provider, so a switch made for this
          // book must not outlive the save it was made for.
          if (switched) {
            await updateConfig({ providerRef, providerType, ttsModel, ttsInstructions, ttsModelOptions }).catch((restoreError: unknown) => {
              console.error('Could not restore the previous provider:', restoreError);
            });
          }
        } finally {
          // Which voices reuse cached audio depends on the saved provider settings.
          if (switching) void queryClient.invalidateQueries({ queryKey: queryKeys.allCachedVoices() });
        }
      },
    ).catch((error: unknown) => {
      console.error('Could not reload playback after saving book voice:', error);
      setIsProcessing(false);
    }).finally(() => { voiceSaveInFlight.current = false; });
  }, [
    defaultVoice,
    defaultVoiceSpeed,
    documentId,
    providerRef,
    providerType,
    queryClient,
    readerSettings,
    restartAfterConfigUpdate,
    setIsProcessing,
    setReaderSettings,
    ttsInstructions,
    ttsModel,
    ttsModelOptions,
    updateConfig,
  ]);

  const setAudioPlayerSpeedAndRestart = useCallback((speed: number) => {
    // Browser playback rate is deliberately not part of the generated-audio
    // plan. Changing it must leave the active media stream, canonical session,
    // and play intent alone; aborting the stream here leaves an "is playing"
    // state with no source to resume.
    setAudioSpeed(speed);
    void updateConfigKey('audioPlayerSpeed', speed).catch((error: unknown) => {
      console.error('Could not save audio player speed preference:', error);
    });
  }, [setAudioSpeed, updateConfigKey]);

  const setBookSpeechSettings = useCallback(async (change: BookSpeechSettings): Promise<boolean> => {
    if (!documentId || !readerSettings || !accountId) return false;
    const previous = readerSettings;
    const next = { ...readerSettings, ...change };
    let saved = false;
    await restartAfterConfigUpdate(() => setReaderSettings(next), async () => {
      try {
        const result = await writeReaderSettings(queryClient, accountId, documentId, { ...next, typography: undefined,
          highlightAppearance: undefined, presentation: undefined, shareWithApps: undefined, playbackEq: undefined });
        if (result.applied === false) {
          setReaderSettings(result.settings);
          toast.error('Speech settings were changed elsewhere. Check the current settings and try again.');
          return;
        }
        saved = true;
        // Which cached audio a voice reuses depends on these settings.
        void queryClient.invalidateQueries({ queryKey: queryKeys.allCachedVoices() });
      } catch (error) {
        console.error('Could not save book speech settings:', error);
        setReaderSettings(previous);
        toast.error(error instanceof ReaderSettingsUncertainError ? error.message : 'Could not save this book’s speech settings');
      }
    });
    return saved;
  }, [accountId, documentId, queryClient, readerSettings, restartAfterConfigUpdate, setReaderSettings]);

  return {
    clearSegmentCaches,
    setAudioPlayerSpeedAndRestart,
    setBookVoiceAndRestart,
    setBookSpeechSettings,
  };
}
