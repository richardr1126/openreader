import { and, eq } from 'drizzle-orm';
import { db } from '@openreader/database';
import { documentSettings, userPreferences } from '@openreader/database/schema';
import { NextRequest, NextResponse } from 'next/server';
import { resolveTtsProviderModelPolicy } from '@openreader/tts/provider-policy';
import { catalogVoiceName, type TtsProviderType } from '@openreader/tts/provider-catalog';
import { hasBearerAuthorization } from '@/lib/server/api/principal';
import { apiRequest } from '@/lib/server/api/request';
import { readApiJson } from '@/lib/server/api/body';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { isValidDocumentId } from '@/lib/server/documents/blobstore';
import { updateDocumentSettingsRow } from '@/lib/server/documents/settings-row';
import { storedRecord } from '@/lib/server/reader/bootstrap';
import { resolveSpeechSettings } from '@/lib/server/reader/playback';
import { getResolvedRuntimeConfig } from '@/lib/server/runtime-config';
import { listClonedVoices } from '@/lib/server/tts/cloned-voices';
import { resolveUserDocumentScope } from '@/lib/server/tts/segments-auth';
import { mergeDocumentSettings, MODEL_SPEED_MAX, MODEL_SPEED_MIN } from '@/lib/shared/document-settings';
import { DEFAULT_DOCUMENT_SETTINGS } from '@/types/document-settings';

export const dynamic = 'force-dynamic';

const modelPolicy = (settings: { providerRef: string; providerType: TtsProviderType; ttsModel: string }) =>
  resolveTtsProviderModelPolicy({ providerRef: settings.providerRef, providerType: settings.providerType, model: settings.ttsModel });

type Route = { params: Promise<{ id: string }> };
const parseSettings = (value: unknown) => mergeDocumentSettings(DEFAULT_DOCUMENT_SETTINGS, storedRecord(value));

function handle(request: NextRequest, context: Route, editing: boolean) {
  return apiRequest(request, editing ? 'documents:write' : 'documents:read', async principal => {
    if (editing && !principal.scopes.includes('documents:read')) {
      return apiErrorResponse(403, 'INSUFFICIENT_SCOPE', 'This request also needs the documents:read scope.');
    }
    const documentId = (await context.params).id.trim().toLowerCase();
    if (!isValidDocumentId(documentId)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid document ID.');
    const scope = await resolveUserDocumentScope(principal, documentId);
    if (!scope) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    const where = and(eq(documentSettings.documentId, documentId), eq(documentSettings.userId, scope.storageUserId));
    const [[row], [account], runtime] = await Promise.all([
      db.select({ data: documentSettings.dataJson }).from(documentSettings).where(where).limit(1),
      db.select({ data: userPreferences.dataJson }).from(userPreferences).where(eq(userPreferences.userId, scope.userId)).limit(1),
      getResolvedRuntimeConfig(),
    ]);
    const preferences = storedRecord(account?.data);
    let settings = parseSettings(row?.data);
    const bearer = hasBearerAuthorization(request);
    const editable = runtime.enableTtsProvidersTab || !bearer;
    if (editing) {
      if (!editable) return apiErrorResponse(403, 'VOICE_SETTINGS_DISABLED', 'This instance doesn’t allow changing the playback voice.');
      const { selection, modelSpeed, expectedOverride, pinProvider } = await readApiJson(request, 4096);
      if (modelSpeed !== undefined && modelSpeed !== null
        && (typeof modelSpeed !== 'number' || !Number.isFinite(modelSpeed) || modelSpeed < MODEL_SPEED_MIN || modelSpeed > MODEL_SPEED_MAX)) {
        return apiErrorResponse(400, 'REQUEST_INVALID', 'Send a finite model speed between 0.5 and 3, or null to reset it.');
      }
      if (pinProvider !== undefined && typeof pinProvider !== 'boolean') {
        return apiErrorResponse(400, 'REQUEST_INVALID', 'pinProvider must be a boolean.');
      }
      const expected = parseSettings({ voiceOverride: expectedOverride }).voiceOverride;
      if (expectedOverride !== undefined && expectedOverride !== null && !expected) {
        return apiErrorResponse(400, 'REQUEST_INVALID', 'Send the last voice override or null.');
      }
      const defaults = await resolveSpeechSettings(scope.userId, { ...settings, voiceOverride: undefined }, preferences);
      if ('error' in defaults && (selection === null || !runtime.enableTtsProvidersTab || pinProvider === false)) {
        return apiErrorResponse(503, 'VOICE_SETTINGS_UNAVAILABLE', defaults.error);
      }
      const defaultChoice = 'settings' in defaults ? defaults.settings : null;
      let choice: { providerRef: string; ttsModel: string; voice?: string } | null = null;
      let selectedSettings: Parameters<typeof modelPolicy>[0] | null = null;
      if (selection !== null) {
        if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
          return apiErrorResponse(400, 'REQUEST_INVALID', 'Send a provider, model and voice, or null to reset.');
        }
        const { provider, model, voice } = selection as Record<string, unknown>;
        if (typeof provider !== 'string' || !provider.trim() || provider.length > 200
          || typeof model !== 'string' || !model.trim() || model.length > 512
          || (voice !== null && (typeof voice !== 'string' || !voice.trim() || voice.length > 512))) {
          return apiErrorResponse(400, 'REQUEST_INVALID', 'A valid provider, model and voice are required.');
        }
        if ((!runtime.enableTtsProvidersTab || pinProvider === false)
            && (provider.trim() !== defaultChoice?.providerRef || model.trim() !== defaultChoice?.ttsModel)) {
          return apiErrorResponse(runtime.enableTtsProvidersTab ? 400 : 403, 'VOICE_PROVIDER_CHANGE_NOT_ALLOWED',
            'An inherited voice must use your current account provider and model.');
        }
        if (!runtime.enableTtsProvidersTab && pinProvider === true) {
          return apiErrorResponse(403, 'VOICE_PROVIDER_CHANGE_NOT_ALLOWED', 'This instance doesn’t allow changing the playback provider.');
        }
        const result = await resolveSpeechSettings(scope.userId, settings, preferences, null, {
          provider: provider.trim(), model: model.trim(), voice: typeof voice === 'string' ? voice.trim() : undefined,
          checkVoice: true,
        });
        if ('error' in result) return apiErrorResponse(result.invalid ? 400 : 503, 'VOICE_SETTINGS_UNAVAILABLE', result.error);
        if (result.settings.ttsModel !== model.trim()) {
          return apiErrorResponse(400, 'REQUEST_INVALID', 'This model isn’t enabled for the selected provider.');
        }
        selectedSettings = result.settings;
        choice = { providerRef: result.settings.providerRef, ttsModel: result.settings.ttsModel, ...(voice !== null ? { voice: result.settings.voice } : {}) };
      }
      const target = selectedSettings ?? defaultChoice;
      if (typeof modelSpeed === 'number' && target) {
        const policy = modelPolicy(target);
        if (!policy.supportsNativeModelSpeed || modelSpeed > policy.maxNativeModelSpeed) {
          return apiErrorResponse(400, 'MODEL_SPEED_UNAVAILABLE', policy.supportsNativeModelSpeed
            ? `This model's speed goes up to ${policy.maxNativeModelSpeed}.` : 'This model does not support model speed.');
        }
      }
      let stale = false;
      await updateDocumentSettingsRow({ documentId, userId: scope.storageUserId }, (current) => {
        const previous = parseSettings(current?.data);
        const old = previous.voiceOverride;
        if (expectedOverride !== undefined && JSON.stringify(expected) !== JSON.stringify(old)) {
          stale = true;
          return null;
        }
        const baseline = choice ?? defaultChoice;
        const speed = typeof modelSpeed === 'number' ? modelSpeed
          : modelSpeed === undefined && old && baseline && old.providerRef === baseline.providerRef && old.ttsModel === baseline.ttsModel
            ? old.voiceSpeed : undefined;
        const pinsProvider = choice && (choice.providerRef !== defaultChoice?.providerRef || choice.ttsModel !== defaultChoice?.ttsModel
          || (runtime.enableTtsProvidersTab && (pinProvider ?? (choice.voice !== undefined && choice.voice !== defaultChoice?.voice))));
        const voice = choice?.voice !== defaultChoice?.voice || pinsProvider ? choice?.voice : undefined;
        const override = baseline && (pinsProvider || voice || speed !== undefined) ? {
          ...(pinsProvider ? { scope: 'document' as const } : {}),
          providerRef: baseline.providerRef, ttsModel: baseline.ttsModel,
          ...(voice ? { voice } : {}),
          ...(speed !== undefined ? { voiceSpeed: speed } : {}),
        } : undefined;
        settings = { ...previous, voiceOverride: override };
        if (JSON.stringify(old) === JSON.stringify(override)) return null;
        // Patch this one field rather than replacing the reader's appearance,
        // sharing, layout and other settings from an older snapshot.
        const data = { ...current?.data, voiceOverride: override };
        // Advance from the last acknowledged client clock; server wall time
        // would reject subsequent edits from a browser whose clock is behind.
        return { data, clientUpdatedAtMs: (current?.clientUpdatedAtMs ?? 0) + 1 };
      });
      if (stale) return apiErrorResponse(409, 'VOICE_OVERRIDE_CHANGED', 'This document’s voice settings changed. Load them again before saving.');
    }
    const effective = await resolveSpeechSettings(scope.userId, settings, preferences);
    if ('error' in effective) return apiErrorResponse(503, 'VOICE_SETTINGS_UNAVAILABLE', effective.error);
    const { providerRef, ttsModel, voice, nativeSpeed } = effective.settings;
    const policy = modelPolicy(effective.settings);
    const clone = voice.startsWith('clone:') ? (await listClonedVoices(scope.userId).catch(() => [])).find(entry => entry.id === voice) : undefined;
    return NextResponse.json({
      title: scope.documentName, provider: providerRef, model: ttsModel, voice,
      voiceName: clone?.name ?? catalogVoiceName(voice), editable,
      modelSpeed: nativeSpeed, defaultModelSpeed: policy.supportsNativeModelSpeed
        ? Math.min(effective.preferences.voiceSpeed, policy.maxNativeModelSpeed) : 1, maxModelSpeed: policy.supportsNativeModelSpeed ? policy.maxNativeModelSpeed : null,
      overridden: Boolean(settings.voiceOverride),
      override: settings.voiceOverride ?? null,
    });
  });
}

export function GET(request: NextRequest, context: Route) { return handle(request, context, false); }
export function PUT(request: NextRequest, context: Route) { return handle(request, context, true); }
