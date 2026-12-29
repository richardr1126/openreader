import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, test, vi } from 'vitest';
import { useTtsPlaybackSettings } from '@/hooks/audio/useTtsPlaybackSettings';
import { DEFAULT_DOCUMENT_SETTINGS, type DocumentVoiceOverride } from '@/types/document-settings';

const { save } = vi.hoisted(() => ({ save: vi.fn(async (_id: string, change?: {
  override: DocumentVoiceOverride | null; expectedOverride: DocumentVoiceOverride | null;
}) => ({ override: change?.override ?? null })) }));
vi.mock('@/lib/client/api/documents', () => ({ documentPlaybackVoice: save }));
vi.mock('@/hooks/useAuthSession', () => ({ useAuthSession: () => ({ data: { user: { id: 'account' } } }) }));

test('changing only native speed preserves the saved book voice and leaves account defaults alone', async () => {
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const queryClient = new QueryClient();
  const root = createRoot(document.querySelector('#root') as unknown as HTMLElement);
  const voiceOverride = { scope: 'document' as const, voice: 'adrian', providerRef: 'fish', ttsModel: 's2.1-pro-free' };
  const input: Parameters<typeof useTtsPlaybackSettings>[0] = {
    documentId: 'book', readerSettings: { ...DEFAULT_DOCUMENT_SETTINGS, voiceOverride },
    isPlaying: false, playbackIntentRef: { current: 0 }, sentenceAlignmentCacheRef: { current: new Map() },
    abortAudio: vi.fn(), resetPlaybackPlan: vi.fn(), setAudioSpeed: vi.fn(), setCurrentSentenceAlignment: vi.fn(),
    setCurrentWordIndex: vi.fn(), setIsPlaying: vi.fn(), setIsProcessing: vi.fn(), setReaderSettings: vi.fn(),
    providerRef: 'fish', providerType: 'fish-audio', ttsModel: 's2.1-pro-free', ttsInstructions: '', ttsModelOptions: '',
    // Preserve an omitted field even if it happens to equal the current fallback.
    defaultVoice: 'adrian', defaultVoiceSpeed: 1, updateConfigKey: vi.fn(), updateConfig: vi.fn(),
    reacquirePlaybackPlan: vi.fn(async () => undefined),
  };
  let controls!: ReturnType<typeof useTtsPlaybackSettings>;
  function Probe() { controls = useTtsPlaybackSettings(input); return null; }
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))));
    await act(async () => controls.setBookVoiceAndRestart({ nativeSpeed: 1.25 }));
    expect(save.mock.lastCall?.[1]).toEqual({ override: { ...voiceOverride, voiceSpeed: 1.25 }, expectedOverride: voiceOverride });
    expect(input.updateConfig).not.toHaveBeenCalled();
    await act(async () => controls.setBookVoiceAndRestart({ voice: null, nativeSpeed: null }));
    expect(save.mock.lastCall?.[1]?.override).toBeNull();
    expect(input.updateConfig).not.toHaveBeenCalled();

    let unblock!: () => void;
    const blocked = new Promise<void>(resolve => { unblock = resolve; });
    save.mockImplementationOnce(async (_id, change) => { await blocked; return { override: change?.override ?? null }; });
    const before = save.mock.calls.length;
    await act(async () => {
      controls.setBookVoiceAndRestart({ voice: 'sarah' });
      controls.setBookVoiceAndRestart({ voice: 'other' });
    });
    expect(save.mock.calls).toHaveLength(before + 1);
    await act(async () => { unblock(); await blocked; });
    expect(save.mock.lastCall?.[1]?.override?.voice).toBe('sarah');
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    vi.unstubAllGlobals();
  }
});
