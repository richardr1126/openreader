import type { NextRequest } from 'next/server';
import { apiRequest } from '@/lib/server/api/request';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { computeWorkerRefusal } from '@/lib/server/compute-worker/client';
import { isValidDocumentId } from '@/lib/server/documents/blobstore';
import { resolveOwnedTtsPlaybackSession, type TtsPlaybackSessionRow } from './playback-sessions';
import { resolveUserDocumentScope } from './segments-auth';

export type PublicPlaybackSessionRoute = { params: Promise<{ id: string; sessionId: string }> };

export function publicPlaybackSession(
  request: NextRequest, context: PublicPlaybackSessionRoute, run: (session: TtsPlaybackSessionRow) => Promise<Response> | Response,
) {
  return apiRequest(request, 'audio:generate', async principal => {
    if (!principal.scopes.includes('documents:read')) {
      return apiErrorResponse(403, 'INSUFFICIENT_SCOPE', 'This request also needs the documents:read scope.');
    }
    const { id, sessionId } = await context.params;
    const documentId = id.trim().toLowerCase();
    if (!isValidDocumentId(documentId) || !sessionId || sessionId.length > 160) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid playback identifier.');
    }
    const owner = await resolveUserDocumentScope(principal, documentId);
    if (!owner) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    const session = await resolveOwnedTtsPlaybackSession(principal.userId, sessionId);
    if (session instanceof Response) {
      return apiErrorResponse(session.status, 'PLAYBACK_SESSION_UNAVAILABLE', 'That playback session is unavailable.');
    }
    if (session.documentId !== documentId || session.storageUserId !== owner.storageUserId
        || session.documentVersion !== owner.documentVersion || session.readerType !== owner.readerType) {
      return apiErrorResponse(404, 'PLAYBACK_SESSION_UNAVAILABLE', 'That playback session is unavailable.');
    }
    try {
      const response = await run(session);
      if (response.status === 400) {
        const body: unknown = await response.clone().json();
        if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') {
          return apiErrorResponse(400, 'REQUEST_INVALID', body.error);
        }
      }
      return response;
    } catch (error) {
      const refusal = computeWorkerRefusal(error);
      if (refusal?.status === 404 || refusal?.status === 409) {
        return apiErrorResponse(refusal.status, 'TTS_PLAYBACK_SESSION_GONE', 'Playback session is no longer active.');
      }
      throw error;
    }
  });
}
