import { and, eq } from 'drizzle-orm';
import { db } from '@openreader/database';
import { documentSettings, userPreferences } from '@openreader/database/schema';
import { NextRequest, NextResponse } from 'next/server';
import { catalogVoiceName } from '@openreader/tts/provider-catalog';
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
import { mergeDocumentSettings } from '@/lib/shared/document-settings';
import { DEFAULT_DOCUMENT_SETTINGS } from '@/types/document-settings';

export const dynamic = 'force-dynamic';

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
    if (editing) {
      if (!runtime.enableTtsProvidersTab) return apiErrorResponse(403, 'VOICE_SETTINGS_DISABLED', 'This instance doesn’t allow changing the playback voice.');
      const { selection } = await readApiJson(request, 4096);
      let choice: { providerRef: string; ttsModel: string; voice: string } | null = null;
      if (selection !== null) {
        if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
          return apiErrorResponse(400, 'REQUEST_INVALID', 'Send a provider, model and voice, or null to reset.');
        }
        const { provider, model, voice } = selection as Record<string, unknown>;
        if (typeof provider !== 'string' || !provider.trim() || provider.length > 200
          || typeof model !== 'string' || !model.trim() || model.length > 512
          || typeof voice !== 'string' || !voice.trim() || voice.length > 512) {
          return apiErrorResponse(400, 'REQUEST_INVALID', 'A valid provider, model and voice are required.');
        }
        const result = await resolveSpeechSettings(scope.userId, settings, preferences, null, {
          provider: provider.trim(), model: model.trim(), voice: voice.trim(), checkVoice: true,
        });
        if ('error' in result) return apiErrorResponse(result.invalid ? 400 : 503, 'VOICE_SETTINGS_UNAVAILABLE', result.error);
        if (result.settings.ttsModel !== model.trim()) {
          return apiErrorResponse(400, 'REQUEST_INVALID', 'This model isn’t enabled for the selected provider.');
        }
        choice = { providerRef: result.settings.providerRef, ttsModel: result.settings.ttsModel, voice: result.settings.voice };
      }
      const defaults = await resolveSpeechSettings(scope.userId, { ...settings, voiceOverride: undefined }, preferences);
      if ('error' in defaults && !choice) return apiErrorResponse(503, 'VOICE_SETTINGS_UNAVAILABLE', defaults.error);
      const defaultChoice = 'settings' in defaults ? defaults.settings : null;
      await updateDocumentSettingsRow({ documentId, userId: scope.storageUserId }, (current) => {
        const previous = parseSettings(current?.data);
        const old = previous.voiceOverride;
        const baseline = choice ?? defaultChoice;
        const speed = old && baseline && old.providerRef === baseline.providerRef && old.ttsModel === baseline.ttsModel ? old.voiceSpeed : undefined;
        const ownVoice = choice && (choice.providerRef !== defaultChoice?.providerRef
          || choice.ttsModel !== defaultChoice?.ttsModel || choice.voice !== defaultChoice?.voice);
        const override = ownVoice && choice
          ? { scope: 'document' as const, ...choice, ...(speed !== undefined ? { voiceSpeed: speed } : {}) }
          : speed !== undefined && baseline ? { providerRef: baseline.providerRef, ttsModel: baseline.ttsModel, voiceSpeed: speed } : undefined;
        settings = { ...previous, voiceOverride: override };
        if (JSON.stringify(old) === JSON.stringify(override)) return null;
        // Patch this one field rather than replacing the reader's appearance,
        // sharing, layout and other settings from an older snapshot.
        const data = { ...current?.data, voiceOverride: override };
        // Advance from the last acknowledged client clock; server wall time
        // would reject subsequent edits from a browser whose clock is behind.
        return { data, clientUpdatedAtMs: (current?.clientUpdatedAtMs ?? 0) + 1 };
      });
    }
    const effective = await resolveSpeechSettings(scope.userId, settings, preferences);
    if ('error' in effective) return apiErrorResponse(503, 'VOICE_SETTINGS_UNAVAILABLE', effective.error);
    const { providerRef, ttsModel, voice } = effective.settings;
    const clone = voice.startsWith('clone:') ? (await listClonedVoices(scope.userId).catch(() => [])).find(entry => entry.id === voice) : undefined;
    return NextResponse.json({
      title: scope.documentName, provider: providerRef, model: ttsModel, voice,
      voiceName: clone?.name ?? catalogVoiceName(voice), editable: runtime.enableTtsProvidersTab,
      overridden: Boolean(settings.voiceOverride?.voice || settings.voiceOverride?.scope === 'document'),
    });
  });
}

export function GET(request: NextRequest, context: Route) { return handle(request, context, false); }
export function PUT(request: NextRequest, context: Route) { return handle(request, context, true); }
