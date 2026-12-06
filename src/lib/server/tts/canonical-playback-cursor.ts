import { NextResponse } from 'next/server';
import { getComputeWorkerClient } from '@/lib/server/compute-worker/client';
import { TTS_PLAYBACK_SESSION_TTL_MS, type TtsPlaybackSessionRow } from './playback-sessions';

function parseCursorUpdate(value: unknown): { ordinal: number; playbackActive?: boolean; sessionInstanceId: string } | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const ordinal = Number(record.ordinal);
  if (!Number.isFinite(ordinal)) return null;
  if (record.playbackActive !== undefined && typeof record.playbackActive !== 'boolean') return null;
  if (typeof record.sessionInstanceId !== 'string'
    || !record.sessionInstanceId.trim() || record.sessionInstanceId.length > 256) return null;
  return {
    ordinal: Math.max(0, Math.floor(ordinal)),
    sessionInstanceId: record.sessionInstanceId,
    ...(typeof record.playbackActive === 'boolean' ? { playbackActive: record.playbackActive } : {}),
  };
}

/** Submit a cursor from any authorized owner of a canonical playback session. */
export async function updateCanonicalPlaybackCursor(session: TtsPlaybackSessionRow, value: unknown) {
  const cursorUpdate = parseCursorUpdate(value);
  if (cursorUpdate === null) {
    return NextResponse.json({ error: 'Invalid playback cursor update' }, { status: 400 });
  }

  const now = Date.now();
  const expiresAt = now + TTS_PLAYBACK_SESSION_TTL_MS;
  const updated = await getComputeWorkerClient().updateTtsPlaybackCursor({
    sessionId: session.sessionId,
    sessionInstanceId: cursorUpdate.sessionInstanceId,
    ordinal: cursorUpdate.ordinal,
    ...(cursorUpdate.playbackActive === undefined
      ? {}
      : { playbackActive: cursorUpdate.playbackActive }),
    expiresAt,
  });

  return NextResponse.json({
    sessionId: session.sessionId,
    workerOpId: updated.workerOpId,
    cursorOrdinal: cursorUpdate.ordinal,
    playbackActive: cursorUpdate.playbackActive ?? session.playbackActive ?? true,
    expiresAt,
  });
}
