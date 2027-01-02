import { intentionalSilenceOrdinals } from '@openreader/tts/speech-text';
import type { TTSSegmentSettings } from '@openreader/tts/types';
import { NextResponse } from 'next/server';
import { apiErrorResponse } from '@/lib/server/api/responses';
import type { ServerLogger } from '@/lib/server/logger';
import type { TTSSentenceAlignment } from '@/types/tts';
import { listCompletedTtsPlaybackSegments, type TtsPlaybackSessionRow } from './playback-sessions';
import { buildPlaybackGrid, readTtsPlaybackPlanArtifact } from './playback-plans';

function parseAlignment(value: string | null): TTSSentenceAlignment | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as TTSSentenceAlignment;
  } catch {
    return null;
  }
}

/** Build the normal timeline grid for an already authorized session. */
export async function readCanonicalPlaybackTimeline(
  session: TtsPlaybackSessionRow, params: URLSearchParams, logger: ServerLogger, startedAt = Date.now(),
) {
  if (!session.planObjectKey) {
    throw new Error('TTS playback timeline requires a canonical plan artifact');
  }

  const minOrdinalRaw = params.get('minOrdinal');
  const limitRaw = params.get('limit');
  let readWindow: { minOrdinal: number; limit: number } | undefined;
  if (minOrdinalRaw !== null || limitRaw !== null) {
    const minOrdinal = Number(minOrdinalRaw);
    const limit = Number(limitRaw);
    if (!minOrdinalRaw?.trim() || !limitRaw?.trim() || !Number.isSafeInteger(minOrdinal)
      || minOrdinal < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 256) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid playback timeline window.');
    }
    readWindow = { minOrdinal, limit };
  }
  // A client holding this session's grid asks for the window rows alone and
  // merges them; a whole-grid answer would mark every cached row outside the
  // window pending. Requests without the flag still receive the whole grid.
  const windowRowsOnly = Boolean(readWindow) && params.get('rows') === 'window';
  // The foreground owner prioritizes this bounded cursor window. Unwindowed
  // reads still discover all cached chapters for the document-wide overview.
  const [{ segments, erroredOrdinals }, { artifact }] = await Promise.all([
    listCompletedTtsPlaybackSegments(session, readWindow),
    readTtsPlaybackPlanArtifact(session.planObjectKey, session.sessionInstanceId),
  ]);
  if (artifact.storageUserId && artifact.storageUserId !== session.storageUserId) {
    return apiErrorResponse(403, 'PLAYBACK_PLAN_SCOPE_MISMATCH', 'The playback plan is not available for this session.');
  }
  const completedSegments = new Map(segments.map((segment) => [segment.ordinal, {
    alignment: parseAlignment(segment.alignmentJson),
    alignmentSource: segment.alignmentSource,
    audioFormat: segment.audioFormat,
    updatedAt: segment.updatedAt,
  }]));
  const settings = (typeof session.settingsJson === 'string' ? JSON.parse(session.settingsJson) : session.settingsJson) as TTSSegmentSettings | null;
  const intentionalSilence = session.stopReason === 'provider_retired'
    ? intentionalSilenceOrdinals(artifact.segments, settings?.speechText) : null;
  const layout = buildPlaybackGrid({
    artifact,
    settingsJson: session.settingsJson,
    completedDurations: new Map(segments.map((segment) => [segment.ordinal, segment.durationMs])),
    startOrdinal: 0,
    // Preserve errors for intentionally filtered speech, not historical
    // synthesis failures. The original sidecars remain untouched.
    erroredOrdinals: intentionalSilence
      ? new Set([...erroredOrdinals].filter(ordinal => intentionalSilence.has(ordinal))) : erroredOrdinals,
    completedSegments,
  });
  const windowEnd = readWindow ? readWindow.minOrdinal + readWindow.limit : 0;
  const responseSegments = windowRowsOnly && readWindow
    ? layout.segments.filter((segment) => segment.ordinal >= readWindow.minOrdinal && segment.ordinal < windowEnd)
    : layout.segments;
  logger.info({ event: 'tts.playback.timeline_resolved', durationMs: Date.now() - startedAt, completedSegments: segments.length,
    windowed: Boolean(readWindow), sessionId: session.sessionId,
  }, 'tts.playback.timeline_resolved');

  return NextResponse.json({
    sessionId: session.sessionId,
    documentId: session.documentId,
    status: session.status,
    ...(session.stopReason === 'provider_retired' ? { stopReason: session.stopReason } : {}),
    sessionUpdatedAt: session.updatedAt,
    startOrdinal: 0,
    generationStartOrdinal: Math.max(0, Math.floor(session.generationStartOrdinal)),
    durationMs: layout.durationMs,
    segments: responseSegments,
    ...(readWindow ? { readWindow: windowRowsOnly ? { ...readWindow, rowsOnly: true } : readWindow } : {}),
  }, {
    headers: {
      'Cache-Control': 'private, no-store',
      Vary: 'Cookie, Authorization',
    },
  });
}
