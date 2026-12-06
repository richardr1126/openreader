import { NextResponse } from 'next/server';
import { createOperationEventsToken, type OperationEventsTokenPayload } from '@openreader/tts/playback-token';
import { ApiRequestError, apiErrorResponse } from '@/lib/server/api/responses';
import { getComputeWorkerPublicBaseUrl } from '@/lib/server/compute-worker/client';
import type { OperationEventTicket } from '@/lib/shared/operation-events';

const TICKET_TTL_MS = 60_000;

/** Call only after authenticating the caller and authorizing this operation. */
export function issueOperationEventTicket(opId: string, view: OperationEventsTokenPayload['view'] = 'operation'): OperationEventTicket {
  const secret = process.env.TTS_PLAYBACK_TOKEN_SECRET?.trim();
  if (!secret) {
    throw new ApiRequestError(503, 'OPERATION_EVENTS_UNAVAILABLE', 'Operation streams are unavailable.');
  }
  const expiresAt = Date.now() + TICKET_TTL_MS;
  const url = new URL(`/v1/operations/${encodeURIComponent(opId)}/events`, getComputeWorkerPublicBaseUrl());
  url.searchParams.set('token', createOperationEventsToken({ opId, exp: expiresAt, view }, secret));
  return { url: url.toString(), expiresAt, operationId: opId };
}

export function operationEventTicketResponse(opId: string): NextResponse {
  try {
    return NextResponse.json(issueOperationEventTicket(opId), {
      headers: { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' },
    });
  } catch (error) {
    if (error instanceof ApiRequestError) return apiErrorResponse(error.status, error.code, error.message);
    throw error;
  }
}
