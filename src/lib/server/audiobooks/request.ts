import { and, eq } from 'drizzle-orm';
import type { NextRequest } from 'next/server';
import { db } from '@openreader/database';
import { documentSettings, documents, userPreferences } from '@openreader/database/schema';
import type { AudiobookCaller, AudiobookIntent } from '@/lib/server/audiobooks/audiobooks';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { ComputeWorkerClient, computeWorkerRefusal } from '@/lib/server/compute-worker/client';
import { resolveApiPrincipal, type ApiPrincipal, type ApiScope } from '@/lib/server/api/principal';
import { detectParsedPdfLanguage, ensurePdfReady, storedRecord } from '@/lib/server/reader/bootstrap';
import { findPlaybackPlanOperation, resolveDefaultPlaybackRequest } from '@/lib/server/reader/playback';
import { buildTtsPlaybackPlanningInput, parseTtsPlaybackRequestBody, resolveBlankPlaybackModel } from '@/lib/server/tts/playback-request';
import { readTtsPlaybackPlanArtifact } from '@/lib/server/tts/playback-plans';
import { getS3Config } from '@/lib/server/storage/s3';
import { resolveUserDocumentScope } from '@/lib/server/tts/segments-auth';
import { mergeDocumentSettings } from '@/lib/shared/document-settings';
import { DEFAULT_DOCUMENT_SETTINGS } from '@/types/document-settings';
import type { ParsedPdfDocument } from '@/types/parsed-pdf';

/** Authorizes a v1 audiobook request for one document. */
export async function resolveAudiobookCaller(
  request: NextRequest,
  documentId: string,
  requiredScope: ApiScope,
): Promise<AudiobookCaller | Response> {
  const principal = await resolveApiPrincipal(request, requiredScope);
  if (principal instanceof Response) return principal;
  return audiobookCaller(principal, documentId);
}

export async function audiobookCaller(principal: ApiPrincipal, documentId: string): Promise<AudiobookCaller | Response> {
  const scope = await resolveUserDocumentScope(principal, documentId);
  if (!scope) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
  return {
    scope,
    clientId: principal.clientId,
    mayGenerate: principal.scopes.includes('audio:generate'),
    subject: { userId: principal.userId, isAnonymous: principal.isAnonymous },
  };
}

export function isAudiobookFileId(artifactId: string): boolean {
  return /^[a-f0-9]{8,128}$/i.test(artifactId);
}

/** The artifact key is user/document-scoped, so the read cannot cross ownership. */
export async function findAudiobookFile(scope: AudiobookCaller['scope'], documentId: string, artifactId: string) {
  const { storageUserId } = scope;
  const artifact = await new ComputeWorkerClient().getTtsPlaybackExportArtifact({ artifactId, storageUserId, documentId });
  return artifact?.storageUserId === storageUserId ? artifact : null;
}

export type AudiobookBody = {
  record: Record<string, unknown>;
  format: 'mp3' | 'm4b';
  speed: number;
  chapterIndex: number | null;
};

/** Reads the fields every audiobook body shares. */
export function parseAudiobookBody(value: unknown): AudiobookBody | Response {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return apiErrorResponse(400, 'REQUEST_INVALID', 'Send a JSON object.');
  }
  const record = value as Record<string, unknown>;
  if (record.format !== undefined && record.format !== 'mp3' && record.format !== 'm4b') {
    return apiErrorResponse(400, 'REQUEST_INVALID', 'format must be mp3 or m4b.');
  }
  const speed = record.speed ?? 1;
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.5 || speed > 3) {
    return apiErrorResponse(400, 'REQUEST_INVALID', 'speed must be a number from 0.5 to 3.');
  }
  // JSON numbers only: `Number("")` and `Number(false)` would select chapter 0.
  const chapter = record.chapter;
  if (chapter !== undefined && chapter !== null && !(typeof chapter === 'number' && Number.isInteger(chapter) && chapter >= 0)) {
    return apiErrorResponse(400, 'REQUEST_INVALID', 'chapter must be a non-negative integer.');
  }
  return {
    record,
    format: record.format ?? 'mp3',
    // Speed is part of the request identity, so near-equal values must not multiply requests.
    speed: Math.round(speed * 100) / 100,
    chapterIndex: typeof chapter === 'number' ? chapter : null,
  };
}

/**
 * Builds the intent from explicit settings, which the web app sends so an
 * export matches the reader's plan and audio cache exactly, or from the user's
 * saved settings with an optional voice and model speed.
 */
export async function resolveAudiobookIntent(
  caller: AudiobookCaller,
  documentId: string,
  body: AudiobookBody,
  options: { observeOnly?: boolean } = {},
): Promise<AudiobookIntent | Response> {
  const { record, format, speed, chapterIndex } = body;
  const base = { format, speed, chapterIndex };
  if (record.settings !== undefined) {
    const parsed = parseTtsPlaybackRequestBody({
      documentId,
      settings: record.settings,
      ...(record.planning === undefined ? {} : { planning: record.planning }),
      ...(record.planObjectKey === undefined ? {} : { planObjectKey: record.planObjectKey }),
    });
    if (!parsed) return apiErrorResponse(400, 'REQUEST_INVALID', 'settings or planning is invalid.');
    if (parsed.planObjectKey) {
      // The key comes from the caller, so only this document's plans are ever read.
      const planPrefix = `${getS3Config().prefix}/tts_playback_plan_v1/${documentId}/${caller.scope.documentVersion}/${caller.scope.readerType}/`;
      const signature = parsed.planObjectKey.startsWith(planPrefix) ? parsed.planObjectKey.slice(planPrefix.length) : '';
      if (!/^[a-f0-9]{8,64}\.json$/i.test(signature)) {
        return apiErrorResponse(403, 'PLAN_FORBIDDEN', 'The reading plan does not belong to this document.');
      }
      const read = await readTtsPlaybackPlanArtifact(parsed.planObjectKey).catch((error: unknown) => {
        const missing = error as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (missing.name === 'NoSuchKey' || missing.name === 'NotFound' || missing.$metadata?.httpStatusCode === 404) return null;
        throw error;
      });
      if (!read) {
        // A layout redo removes old plans. A cold app cannot authorize their
        // missing artifact from a cached copy, but the scoped worker can still
        // prove that the held plan is stale and return the normal reload state.
        const resolved = await resolveBlankPlaybackModel(parsed);
        const planningInput = await buildTtsPlaybackPlanningInput(resolved, caller.scope);
        try {
          await findPlaybackPlanOperation({ parsed: resolved, scope: caller.scope, planningInput });
        } catch (error) {
          if (computeWorkerRefusal(error)?.code !== 'PLAN_LAYOUT_CHANGED') throw error;
          if (options.observeOnly) return { ...base, parsed: resolved, observedLayoutRefusal: true };
          return apiErrorResponse(409, 'PLAN_LAYOUT_CHANGED', 'The document layout changed. Reload the document.');
        }
        return apiErrorResponse(409, 'PLAN_CACHE_MISSING', 'The reading plan is missing. Reload the document.');
      }
      const { artifact } = read;
      if (artifact.documentId !== documentId || artifact.documentVersion !== caller.scope.documentVersion
        || artifact.readerType !== caller.scope.readerType
        || (artifact.storageUserId !== undefined && artifact.storageUserId !== caller.scope.storageUserId)
        || (caller.clientId !== undefined && artifact.storageUserId !== caller.scope.storageUserId)) {
        return apiErrorResponse(403, 'PLAN_FORBIDDEN', 'The reading plan does not belong to this document.');
      }
    }
    return { ...base, parsed: await resolveBlankPlaybackModel(parsed) };
  }
  if (record.voice !== undefined && (typeof record.voice !== 'string' || !record.voice.trim())) {
    return apiErrorResponse(400, 'REQUEST_INVALID', 'voice must be a voice ID.');
  }
  if (record.provider !== undefined && (typeof record.provider !== 'string' || !record.provider.trim() || record.provider.length > 200)) {
    return apiErrorResponse(400, 'REQUEST_INVALID', 'provider must be a speech provider ID.');
  }
  if (record.model !== undefined && (typeof record.model !== 'string' || !record.model.trim() || record.model.length > 512)) {
    return apiErrorResponse(400, 'REQUEST_INVALID', 'model must be a speech model ID.');
  }
  const modelSpeed = record.modelSpeed;
  if (modelSpeed !== undefined && (typeof modelSpeed !== 'number' || !Number.isFinite(modelSpeed) || modelSpeed < 0.5 || modelSpeed > 3)) {
    return apiErrorResponse(400, 'REQUEST_INVALID', 'modelSpeed must be a number from 0.5 to 3.');
  }

  const saved = await loadSavedPlayback(caller, documentId, options);
  if (saved instanceof Response) return saved;
  const parsed = await resolveDefaultPlaybackRequest(
    documentId,
    caller.scope,
    saved.settings,
    saved.preferences,
    saved.language,
    {
      provider: typeof record.provider === 'string' ? record.provider.trim() : undefined,
      model: typeof record.model === 'string' ? record.model.trim() : undefined,
      voice: typeof record.voice === 'string' ? record.voice.trim() : undefined,
      // Rounded like speed, so near-equal rates share one cache.
      modelSpeed: typeof modelSpeed === 'number' ? Math.round(modelSpeed * 100) / 100 : undefined,
      checkVoice: true,
    },
  );
  if ('error' in parsed && parsed.invalid) return apiErrorResponse(400, 'REQUEST_INVALID', parsed.error);
  if ('error' in parsed) return apiErrorResponse(503, 'PROVIDER_UNAVAILABLE', parsed.error, { retryAfterMs: 5_000 });
  return {
    ...base,
    parsed,
  };
}

/**
 * The saved document settings, preferences and language a default request is
 * built from. Saved settings depend on a PDF's detected language, so a PDF must
 * finish parsing first; a start begins the parse, while a lookup only reports it.
 */
export async function loadSavedPlayback(
  caller: AudiobookCaller,
  documentId: string,
  options: { observeOnly?: boolean } = {},
): Promise<{ settings: ReturnType<typeof mergeDocumentSettings>; preferences: Record<string, unknown>; language: string | null } | Response> {
  const { scope } = caller;
  let parsedPdf: ParsedPdfDocument | null = null;
  if (scope.readerType === 'pdf') {
    const pdf = await ensurePdfReady(documentId, scope, {
      observeOnly: options.observeOnly,
      throwAdmissionLimit: true,
    });
    if ('result' in pdf) {
      return pdf.result.status === 'error' && !pdf.result.retryable
        ? apiErrorResponse(422, 'DOCUMENT_UNAVAILABLE', pdf.result.message)
        : apiErrorResponse(409, 'DOCUMENT_PREPARING', 'This PDF is still being prepared.', { retryAfterMs: 5_000 });
    }
    parsedPdf = pdf.parsedDocument;
  }
  const [documentRows, settingsRows, preferenceRows] = await Promise.all([
    db.select({ language: documents.language }).from(documents).where(and(
      eq(documents.id, documentId),
      eq(documents.userId, scope.storageUserId),
    )).limit(1),
    db.select({ dataJson: documentSettings.dataJson }).from(documentSettings).where(and(
      eq(documentSettings.documentId, documentId),
      eq(documentSettings.userId, scope.storageUserId),
    )).limit(1),
    db.select({ dataJson: userPreferences.dataJson }).from(userPreferences)
      .where(eq(userPreferences.userId, scope.userId)).limit(1),
  ]);
  const savedLanguage = (documentRows[0] as { language: string | null } | undefined)?.language ?? null;
  return {
    settings: mergeDocumentSettings(DEFAULT_DOCUMENT_SETTINGS, storedRecord(settingsRows[0]?.dataJson)),
    preferences: storedRecord(preferenceRows[0]?.dataJson),
    language: savedLanguage || (parsedPdf ? detectParsedPdfLanguage(parsedPdf) : null),
  };
}
