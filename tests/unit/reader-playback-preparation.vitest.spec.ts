import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createAdmittedPlaybackPlanOperation, resolveDefaultPlaybackRequest, resolveReaderPlaybackPlan, resolveSpeechSettings } from '@/lib/server/reader/playback';
import { buildTtsPlaybackPlanningInput } from '@/lib/server/tts/playback-request';
import type { ResolvedSegmentDocumentScope } from '@/lib/server/tts/segments-auth';
import { DEFAULT_DOCUMENT_SETTINGS, PDF_TABLE_TEXT_ADDED_AT_MS } from '@/types/document-settings';

const mocks = vi.hoisted(() => ({
  providers: vi.fn(), voices: vi.fn(), credentials: vi.fn(), completed: vi.fn(), enqueue: vi.fn(), readPlan: vi.fn(), resolvePlan: vi.fn(),
  createdAt: vi.fn(), voiceEditable: true, defaultProvider: 'kitten', layoutRevision: null as string | null,
}));
vi.mock('@/lib/server/pdf-parse/layout-pin', () => ({
  resolvePinnedPdfLayout: async () => ({
    artifact: { objectKey: 'parsed.json', layoutRevision: mocks.layoutRevision, parserVersion: 'parser@1' },
    currentParserVersion: 'parser@1',
    operation: null,
    updateAvailable: false,
  }),
}));
vi.mock('@/lib/server/tts/document-skip-kinds', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/server/tts/document-skip-kinds')>(),
  documentCreatedAtMs: mocks.createdAt,
}));
vi.mock('@openreader/tts/voice-resolution', () => ({ resolveVoices: mocks.voices }));
vi.mock('@/lib/server/admin/resolve-credentials', () => ({ resolveTtsCredentials: mocks.credentials }));
vi.mock('@/lib/server/admin/providers', () => ({
  listAdminProviders: mocks.providers,
}));
vi.mock('@/lib/server/runtime-config', () => ({
  getResolvedRuntimeConfig: async () => ({ defaultTtsProvider: mocks.defaultProvider, enableTtsProvidersTab: mocks.voiceEditable, showAllProviderModels: true, computeLimitPolicies: {} }),
}));
vi.mock('@/lib/server/compute-limits/run-admitted', () => ({
  ComputeAdmissionLimitedError: class extends Error {},
  createAdmittedComputeOperation: async (input: { create: () => Promise<unknown> }) => input.create(),
}));
vi.mock('@/lib/server/compute-worker/client', () => ({
  isComputeWorkerAvailable: () => true,
  ComputeWorkerClient: class { createTtsPlaybackPlanOperation = mocks.enqueue; resolveTtsPlaybackPlanOperation = mocks.resolvePlan; },
  getComputeWorkerClient: () => ({ listTtsPlaybackScopeCompletedSegments: mocks.completed }),
}));
vi.mock('@/lib/server/tts/playback-plans', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/server/tts/playback-plans')>(),
  readTtsPlaybackPlanArtifact: mocks.readPlan,
}));

const documentId = 'a'.repeat(64);
const scope = {
  userId: 'user', storageUserId: 'owner', documentId, documentVersion: 1,
  documentName: 'fixture.txt', readerType: 'html', isAnonymousUser: true,
} as ResolvedSegmentDocumentScope;
const preferences = { providerRef: 'kitten', providerType: 'custom-openai', ttsModel: 'KittenTTS', voice: '' };
const request = new NextRequest(`http://localhost/api/documents/${documentId}/reader-bootstrap`);
function plan(segments = [0, 1], readerType = 'html') {
  const artifact = {
    schemaVersion: 1, storageUserId: 'owner', documentId, documentVersion: 1,
    readerType, settingsHash: 'shared-plan-settings',
    segments: segments.map((ordinal) => ({ ordinal, segmentKey: `segment-${ordinal}`,
      text: `This is readable sentence number ${ordinal}.`, locator: readerType === 'pdf' ? { readerType: 'pdf', page: 1 } : { readerType: 'html', location: '1' } })),
  };
  return { artifact, body: JSON.stringify(artifact) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.voiceEditable = true;
  mocks.defaultProvider = 'kitten';
  mocks.resolvePlan.mockResolvedValue(null);
  mocks.createdAt.mockResolvedValue(null);
  mocks.providers.mockResolvedValue([{ slug: 'kitten', providerType: 'custom-openai', defaultModel: 'KittenTTS', enabled: true }]);
  mocks.voices.mockResolvedValue({ voices: ['Bella', 'Jasper'], status: 'listed' });
  mocks.credentials.mockResolvedValue({ provider: 'custom-openai', apiKey: 'credential-sentinel', baseUrl: 'http://provider.invalid/v1' });
  mocks.enqueue.mockResolvedValue({
    opId: 'plan', status: 'succeeded', result: { planObjectKey: 'plans/fixture.json', planSignature: 'signature', startOrdinal: 0, plannedCount: 2 },
  });
  mocks.readPlan.mockResolvedValue(plan());
  mocks.completed.mockResolvedValue({ segments: [{ ordinal: 0, durationMs: 6_000 }] });
});

async function resolveReaderPlayback(...args: Parameters<typeof resolveReaderPlaybackPlan>) {
  const plan = await resolveReaderPlaybackPlan(...args);
  if ('result' in plan) return plan;
  return { plan: plan.plan, playback: { request: plan.request, seekLayout: await plan.loadInitialTimeline() } };
}

describe('bootstrap playback preparation', () => {
  test('playback EQ does not change the worker request or cache identity', async () => {
    const original = await resolveReaderPlayback(request, documentId, scope, DEFAULT_DOCUMENT_SETTINGS, preferences);
    const originalHash = mocks.enqueue.mock.calls.at(-1)?.[0].settingsHash;
    const adjusted = await resolveReaderPlayback(request, documentId, scope,
      { ...DEFAULT_DOCUMENT_SETTINGS, playbackEq: { enabled: true, highDb: -4 } }, preferences);
    expect(adjusted).toEqual(original);
    expect(mocks.enqueue.mock.calls.at(-1)?.[0].settingsHash).toBe(originalHash);
  });
  test('surfaces a missing cached plan as a terminal repairable state without re-enqueueing', async () => {
    const failed = { opId: 'lost-plan', updatedAt: 100, status: 'failed', error: { code: 'PLAN_CACHE_MISSING', message: 'Clear the document cache.' } };
    mocks.resolvePlan.mockResolvedValue(failed);
    const prepared = await resolveReaderPlaybackPlan(request, documentId, scope, DEFAULT_DOCUMENT_SETTINGS, preferences);
    expect(prepared).toEqual({ result: { status: 'error', code: 'PLAN_CACHE_MISSING', message: 'Clear the document cache.', retryable: false } });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    mocks.resolvePlan.mockResolvedValue({ ...failed, error: { code: 'TTS_PLAYBACK_CACHE_CLEARED', message: 'Cache cleared' } });
    await resolveReaderPlaybackPlan(request, documentId, scope, DEFAULT_DOCUMENT_SETTINGS, preferences);
    expect(mocks.enqueue).toHaveBeenCalledOnce();
  });
  test('reads a failed plan without re-enqueueing it during audiobook advancement', async () => {
    const parsed = await resolveDefaultPlaybackRequest(documentId, scope, DEFAULT_DOCUMENT_SETTINGS, preferences);
    if ('error' in parsed) throw new Error(parsed.error);
    const failed = { opId: 'failed-plan', status: 'failed', error: { message: 'bad document' } };
    mocks.resolvePlan.mockResolvedValue(failed);
    const operation = await createAdmittedPlaybackPlanOperation({ parsed, scope,
      planningInput: await buildTtsPlaybackPlanningInput(parsed, scope), policy: {} as never, retryFailed: false });
    expect(operation).toBe(failed);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  test('resolves the requested voice before deriving an automatic language', async () => {
    const parsed = await resolveDefaultPlaybackRequest(documentId, scope, DEFAULT_DOCUMENT_SETTINGS,
      { ...preferences, voice: 'af_heart' }, 'tr', { voice: 'jf_alpha' });
    expect(parsed).toMatchObject({ settings: { voice: 'jf_alpha', language: 'ja' }, language: 'ja' });
  });

  test('a named provider starts from its own voice and instructions, keeping the saved model speed', async () => {
    mocks.providers.mockResolvedValue([
      { slug: 'kitten', providerType: 'custom-openai', defaultModel: 'KittenTTS', enabled: true },
      { slug: 'fish', providerType: 'fish-audio', defaultModel: 's2.1-pro-free', enabled: true },
      { slug: 'off', providerType: 'openai', defaultModel: 'tts-1', enabled: false },
    ]);
    const saved = { ...preferences, voice: 'expr-voice-2-f', voiceSpeed: 1.5, ttsInstructions: 'Whisper' };
    const select = (selection: { provider?: string; model?: string; voice?: string }) =>
      resolveDefaultPlaybackRequest(documentId, scope, DEFAULT_DOCUMENT_SETTINGS, saved, 'en', selection);

    const fish = await select({ provider: 'fish' });
    expect(fish).toMatchObject({ settings: { providerRef: 'fish', providerType: 'fish-audio', ttsModel: 's2.1-pro-free',
      voice: '933563129e564b19a115bedd57b7406a', nativeSpeed: 1.5 } });
    expect(fish).not.toHaveProperty('settings.ttsInstructions');
    expect(await select({ provider: 'fish', voice: 'bf322df2096a46f18c579d0baa36f41d' }))
      .toMatchObject({ settings: { voice: 'bf322df2096a46f18c579d0baa36f41d' } });
    expect(await select({ voice: 'expr-voice-3-m' })).toMatchObject({ settings: { providerRef: 'kitten', ttsModel: 'KittenTTS', voice: 'expr-voice-3-m' } });

    expect(await select({ provider: 'off' })).toMatchObject({ invalid: true });
    expect(await select({ provider: 'missing' })).toMatchObject({ invalid: true });
    expect(await select({ provider: 'fish', voice: 'Sarah' })).toMatchObject({ invalid: true });
  });

  test('uses a document-scoped provider/model without switching account defaults or old book voice rules', async () => {
    const kitten = { slug: 'kitten', providerType: 'custom-openai', defaultModel: 'KittenTTS', enabled: true };
    const fish = { slug: 'fish', providerType: 'fish-audio', defaultModel: 's2.1-pro-free', enabled: true };
    const voiceOverride = { providerRef: 'fish', ttsModel: 's2.1-pro-free', voice: 'bf322df2096a46f18c579d0baa36f41d' };
    const pinned = { ...DEFAULT_DOCUMENT_SETTINGS, voiceOverride: { ...voiceOverride, scope: 'document' as const } };
    const resolve = (settings = DEFAULT_DOCUMENT_SETTINGS) => resolveDefaultPlaybackRequest(documentId, scope, settings, preferences);
    mocks.providers.mockResolvedValue([kitten, fish]);
    expect(await resolve(pinned)).toMatchObject({ settings: { providerRef: 'fish', ttsModel: fish.defaultModel, voice: voiceOverride.voice } });
    expect(await resolve({ ...DEFAULT_DOCUMENT_SETTINGS, voiceOverride })).toMatchObject({ settings: { providerRef: 'kitten' } });
    expect(await resolve()).toMatchObject({ settings: { providerRef: 'kitten' } });
    mocks.voiceEditable = false;
    expect(await resolve(pinned)).toMatchObject({ settings: { providerRef: 'kitten' } });
    mocks.voiceEditable = true;
  mocks.defaultProvider = 'kitten';
    mocks.providers.mockResolvedValue([kitten, { ...fish, enabled: false }]);
    expect(await resolve(pinned)).toMatchObject({ settings: { providerRef: 'kitten' } });
  });

  test('a request that names its audio checks the voice with the provider and takes a model speed', async () => {
    mocks.providers.mockResolvedValue([{ slug: 'kitten', providerType: 'custom-openai', defaultModel: 'KittenTTS', enabled: true }]);
    const saved = { ...preferences, voiceSpeed: 1.2 };
    const ask = (selection: { voice?: string; modelSpeed?: number }) =>
      resolveDefaultPlaybackRequest(documentId, scope, DEFAULT_DOCUMENT_SETTINGS, saved, 'en', { checkVoice: true, ...selection });

    expect(await ask({ voice: 'Bella', modelSpeed: 0.9 })).toMatchObject({ settings: { voice: 'Bella', nativeSpeed: 0.9 } });
    expect(await ask({ voice: 'Bella(2)+Jasper' })).toMatchObject({ settings: { voice: 'Bella(2)+Jasper', nativeSpeed: 1.2 } });
    expect(await ask({ voice: 'Nobody' })).toMatchObject({ invalid: true });
    mocks.voices.mockResolvedValueOnce({ voices: ['Bella'], status: 'unreachable' });
    expect(await ask({ voice: 'Bella' })).toEqual({ error: expect.stringContaining('can\'t be reached') });
  });

  test('uses global PDF skip and segment defaults, then applies independent book overrides', async () => {
    mocks.readPlan.mockResolvedValue(plan([0, 1], 'pdf'));
    const prepare = (settings = DEFAULT_DOCUMENT_SETTINGS) => resolveReaderPlayback(request, documentId,
      { ...scope, readerType: 'pdf' }, settings,
      { ...preferences, ttsSegmentMaxBlockLength: 600, pdfSkipBlockKinds: ['header', 'footer'] });
    await prepare();
    expect(mocks.enqueue.mock.calls.at(-1)?.[0].planning).toMatchObject({ maxBlockLength: 600,
      documentSource: { skipBlockKinds: ['header', 'footer'] } });
    const inheritedHash = mocks.enqueue.mock.calls.at(-1)?.[0].settingsHash;
    await prepare({ ...DEFAULT_DOCUMENT_SETTINGS, playback: { maxSegmentLength: 300 }, pdf: { skipBlockKinds: [] } });
    expect(mocks.enqueue.mock.calls.at(-1)?.[0].planning).toMatchObject({ maxBlockLength: 300,
      documentSource: { skipBlockKinds: [] } });
    expect(mocks.enqueue.mock.calls.at(-1)?.[0].settingsHash).not.toBe(inheritedHash);
    await prepare({ ...DEFAULT_DOCUMENT_SETTINGS, playback: {}, pdf: {} });
    expect(mocks.enqueue.mock.calls.at(-1)?.[0].settingsHash).toBe(inheritedHash);
  });
  test('a reparsed PDF layout names new audio and the plan it is recorded against', async () => {
    mocks.readPlan.mockResolvedValue(plan([0, 1], 'pdf'));
    const prepare = () => resolveReaderPlayback(request, documentId, { ...scope, readerType: 'pdf' },
      DEFAULT_DOCUMENT_SETTINGS, preferences);
    mocks.layoutRevision = null;
    await prepare();
    const firstLayout = mocks.enqueue.mock.calls.at(-1)?.[0];
    expect(firstLayout.planning.documentSource.layoutRevision).toBeNull();
    mocks.layoutRevision = 'reparse-op';
    try {
      await prepare();
    } finally {
      mocks.layoutRevision = null;
    }
    const reparsed = mocks.enqueue.mock.calls.at(-1)?.[0];
    expect(reparsed.planning.documentSource.layoutRevision).toBe('reparse-op');
    expect(reparsed.settingsHash).not.toBe(firstLayout.settingsHash);
    // A PDF on its first layout keeps the audio it already has.
    await prepare();
    expect(mocks.enqueue.mock.calls.at(-1)?.[0].settingsHash).toBe(firstLayout.settingsHash);
  });
  test('a PDF added before table and chart text was kept keeps its earlier skip list', async () => {
    const pdfScope = { ...scope, readerType: 'pdf' } as ResolvedSegmentDocumentScope;
    const skipped = async (createdAt: number | null, settings = DEFAULT_DOCUMENT_SETTINGS, saved: Record<string, unknown> = preferences) => {
      mocks.createdAt.mockResolvedValue(createdAt);
      const parsed = await resolveDefaultPlaybackRequest(documentId, pdfScope, settings, saved);
      if ('error' in parsed) throw new Error(parsed.error);
      return parsed.skipBlockKinds;
    };
    const earlier = ['header', 'footer', 'footnote', 'vision_footnote'];

    expect(await skipped(null)).toEqual(earlier);
    expect(await skipped(PDF_TABLE_TEXT_ADDED_AT_MS - 1)).toEqual(earlier);
    expect(await skipped(PDF_TABLE_TEXT_ADDED_AT_MS)).toEqual([...earlier, 'table', 'chart']);
    // A saved preference and a book's own list apply whenever the PDF was added.
    expect(await skipped(PDF_TABLE_TEXT_ADDED_AT_MS, DEFAULT_DOCUMENT_SETTINGS, { ...preferences, pdfSkipBlockKinds: ['header'] })).toEqual(['header']);
    expect(await skipped(null, { ...DEFAULT_DOCUMENT_SETTINGS, pdf: { skipBlockKinds: ['chart'] } })).toEqual(['chart']);
  });

  test.each([
    ['auto', 'tr-TR', 'F1', 'tr-TR'],
    ['auto', 'de-DE', 'F1', 'de-DE'],
    ['auto', 'en-US', 'F1', 'en'],
    ['auto', 'tr', 'jf_alpha', 'ja'],
    ['de', 'tr', 'jf_alpha', 'de'],
  ])('prepares %s / %s / %s consistently for planning, audio, and export', async (configured, metadata, voice, expected) => {
    const result = await resolveReaderPlayback(request, documentId, scope,
      { ...DEFAULT_DOCUMENT_SETTINGS, language: configured }, { ...preferences, voice }, metadata);
    expect(result).toMatchObject({ playback: { request: {
      settings: { language: expected }, planning: { language: expected },
    } } });
    const workerRequest = mocks.enqueue.mock.calls[0]?.[0];
    expect(workerRequest.planning.language).toBe(expected);
    expect(JSON.parse(workerRequest.settingsJson).language).toBe(expected);
  });

  test('preserves English cache scope but separates corrected non-English audio', async () => {
    const prepare = (language?: string) => resolveReaderPlayback(request, documentId, scope,
      DEFAULT_DOCUMENT_SETTINGS, { ...preferences, voice: 'F1' }, language);
    await prepare();
    const originalHash = mocks.completed.mock.calls.at(-1)?.[0].settingsHash;
    await prepare('en-GB');
    expect(mocks.completed.mock.calls.at(-1)?.[0].settingsHash).toBe(originalHash);
    await prepare('tr-TR');
    expect(mocks.completed.mock.calls.at(-1)?.[0].settingsHash).not.toBe(originalHash);
  });
  test('an unconfigured installation can read with a complete estimated timeline', async () => {
    mocks.providers.mockResolvedValueOnce([]);
    mocks.completed.mockResolvedValueOnce({ segments: [] });
    const result = await resolveReaderPlayback(request, documentId, scope, DEFAULT_DOCUMENT_SETTINGS, {});
    expect(result).toMatchObject({ playback: { seekLayout: { segments: [
      { ordinal: 0, generated: false, estimated: true }, { ordinal: 1, generated: false, estimated: true },
    ] } } });
    if (!('playback' in result)) throw new Error('Expected prepared reading timeline');
    expect(result.playback.seekLayout.durationMs).toBeGreaterThan(0);
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.voices).not.toHaveBeenCalled();
  });

  test('legacy built-in fallback refuses direct generation before any voice or credential lookup', async () => {
    mocks.defaultProvider = 'custom-openai';
    mocks.providers.mockResolvedValue([{ slug: 'default-openai', providerType: 'openai', baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'tts-1', enabled: true }]);
    const retired = await resolveSpeechSettings('user', DEFAULT_DOCUMENT_SETTINGS, {}, 'en', { generationOnly: true });
    expect(retired).toMatchObject({ retired: true, error: expect.stringContaining('OpenAI speech is retired') });
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.voices).not.toHaveBeenCalled();
    // A genuine compatible endpoint with the exact same legacy alias remains usable.
    mocks.providers.mockResolvedValue([{ slug: 'default-openai', providerType: 'custom-openai', baseUrl: 'https://compatible.test/v1',
      defaultModel: 'tts-1', enabled: true }]);
    const compatible = await resolveSpeechSettings('user', DEFAULT_DOCUMENT_SETTINGS, {}, 'en', { generationOnly: true });
    expect(compatible).toMatchObject({ settings: { providerRef: 'custom-openai' } });
  });

  test('a static voice catalogue does not require provider credentials for reading', async () => {
    mocks.providers.mockResolvedValueOnce([{ slug: 'openai-service', providerType: 'openai', defaultModel: 'tts-1', enabled: true }]);
    const result = await resolveReaderPlayback(request, documentId, scope, DEFAULT_DOCUMENT_SETTINGS, {
      providerRef: 'openai-service', providerType: 'openai', ttsModel: 'tts-1', voice: '',
    });
    expect(result).toMatchObject({ playback: { request: { settings: { voice: 'alloy' } } } });
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.voices).not.toHaveBeenCalled();
  });

  test('session start can resolve the plan without scanning its cached audio', async () => {
    const prepared = await resolveReaderPlaybackPlan(request, documentId, scope, DEFAULT_DOCUMENT_SETTINGS, preferences);
    expect(prepared).toMatchObject({ plan: { planId: 'plan' }, request: { settings: { voice: 'Bella' } } });
    expect(mocks.completed).not.toHaveBeenCalled();
  });

  test('waits for the matching voice cache before returning a ready timeline', async () => {
    let release!: (value: { segments: Array<{ ordinal: number; durationMs: number }> }) => void;
    mocks.completed.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    let settled = false;
    const preparation = resolveReaderPlayback(request, documentId, scope, DEFAULT_DOCUMENT_SETTINGS, preferences)
      .then((result) => { settled = true; return result; });
    await vi.waitFor(() => expect(mocks.completed).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);
    release({ segments: [{ ordinal: 0, durationMs: 6_000 }] });
    const result = await preparation;
    expect('playback' in result).toBe(true);
    if (!('playback' in result)) throw new Error('Expected prepared playback');
    expect(result.playback.request.settings.voice).toBe('Bella');
    expect(result.playback.seekLayout).toMatchObject({ planId: 'plan', segments: [
      { ordinal: 0, generated: true, durationMs: 6_000 }, { ordinal: 1, generated: false },
    ] });
    const parsed = await buildTtsPlaybackPlanningInput({
      documentId, settings: result.playback.request.settings, startLocation: {},
      maxBlockLength: result.playback.request.planning?.maxBlockLength,
      language: result.playback.request.planning?.language,
    }, scope);
    expect(mocks.completed).toHaveBeenCalledWith(expect.objectContaining({
      documentId, storageUserId: 'owner', settingsHash: parsed.settingsHash,
    }));
    expect(JSON.stringify(result)).not.toContain('credential-sentinel');
    expect(JSON.stringify(result)).not.toContain('provider.invalid');
  });

  test('does not turn a failed cache read into an empty successful layout', async () => {
    mocks.completed.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(resolveReaderPlayback(request, documentId, scope, DEFAULT_DOCUMENT_SETTINGS, preferences))
      .rejects.toThrow('storage unavailable');
  });

  test('uses a saved voice without waiting for another voice catalogue', async () => {
    const result = await resolveReaderPlayback(request, documentId, scope, DEFAULT_DOCUMENT_SETTINGS, { ...preferences, voice: 'Jasper' });
    expect(result).toMatchObject({ playback: { request: { settings: { voice: 'Jasper' } } } });
    expect(mocks.voices).not.toHaveBeenCalled();
    expect(mocks.credentials).not.toHaveBeenCalled();
  });

  test('an empty authoritative plan requires no audio cache request', async () => {
    mocks.enqueue.mockResolvedValueOnce({
      opId: 'plan', status: 'succeeded', result: { planObjectKey: 'plans/fixture.json', planSignature: 'signature', startOrdinal: 0, plannedCount: 0 },
    });
    mocks.readPlan.mockResolvedValueOnce(plan([]));
    const result = await resolveReaderPlayback(request, documentId, scope, DEFAULT_DOCUMENT_SETTINGS, preferences);
    expect(result).toMatchObject({ playback: { seekLayout: { durationMs: 0, segments: [] } } });
    expect(mocks.completed).not.toHaveBeenCalled();
  });
});
