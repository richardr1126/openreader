import { and, eq, lte } from 'drizzle-orm';
import { db } from '@openreader/database';
import { userDocumentProgress } from '@openreader/database/schema';
import { NextRequest, NextResponse } from 'next/server';
import { readApiJson } from '@/lib/server/api/body';
import { apiRequest } from '@/lib/server/api/request';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { isValidDocumentId } from '@/lib/server/documents/blobstore';
import { resolveUserDocumentScope } from '@/lib/server/tts/segments-auth';
import { parseReadingPositionInput } from '@/lib/shared/reading-position';
import { coerceTimestampMs, nowTimestampMs } from '@/lib/shared/timestamps';
import type { DocumentProgressRecord } from '@/types/user-state';

export const dynamic = 'force-dynamic';

const MAX_CLIENT_CLOCK_LEAD_MS = 5 * 60_000;

type Route = { params: Promise<{ id: string }> };

const progressSelection = {
  documentId: userDocumentProgress.documentId,
  segmentKey: userDocumentProgress.segmentKey,
  segmentOrdinal: userDocumentProgress.segmentOrdinal,
  progress: userDocumentProgress.progress,
  clientUpdatedAtMs: userDocumentProgress.clientUpdatedAtMs,
  updatedAt: userDocumentProgress.updatedAt,
};

type ProgressRow = Pick<typeof userDocumentProgress.$inferSelect, keyof typeof progressSelection>;

function toProgressRecord(row: ProgressRow): DocumentProgressRecord {
  return {
    documentId: row.documentId,
    segmentKey: row.segmentKey,
    segmentOrdinal: Number(row.segmentOrdinal),
    progress: row.progress == null ? null : Number(row.progress),
    clientUpdatedAtMs: Number(row.clientUpdatedAtMs),
    updatedAtMs: coerceTimestampMs(row.updatedAt, nowTimestampMs()),
  };
}

function handle(request: NextRequest, context: Route, editing: boolean) {
  return apiRequest(request, editing ? 'documents:write' : 'documents:read', async principal => {
    const documentId = (await context.params).id.trim().toLowerCase();
    if (!isValidDocumentId(documentId)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid document ID.');
    const owner = await resolveUserDocumentScope(principal, documentId);
    if (!owner) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    const userId = owner.userId;
    const where = and(eq(userDocumentProgress.userId, userId), eq(userDocumentProgress.documentId, documentId));
    const read = async () => (await db.select(progressSelection).from(userDocumentProgress).where(where).limit(1))[0];

    if (!editing) {
      const row = await read();
      return NextResponse.json({ progress: row ? toProgressRecord(row) : null });
    }

    const body = await readApiJson(request, 4 * 1024);
    const position = parseReadingPositionInput(body);
    if (!position) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'A segment key and a valid segment ordinal are required.');
    }
    if (body.progress != null && (typeof body.progress !== 'number' || !Number.isFinite(body.progress))) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'Progress must be a number or null.');
    }
    const updatedAt = nowTimestampMs();
    const clientUpdatedAtMs = body.clientUpdatedAtMs === undefined ? updatedAt : body.clientUpdatedAtMs;
    if (typeof clientUpdatedAtMs !== 'number' || !Number.isSafeInteger(clientUpdatedAtMs) || clientUpdatedAtMs <= 0) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'clientUpdatedAtMs must be a positive integer timestamp in milliseconds.');
    }
    if (clientUpdatedAtMs > updatedAt + MAX_CLIENT_CLOCK_LEAD_MS) {
      return apiErrorResponse(400, 'REQUEST_INVALID', 'clientUpdatedAtMs cannot be more than five minutes ahead of server time.');
    }
    const progress = typeof body.progress === 'number' ? Math.max(0, Math.min(1, body.progress)) : null;
    const delta = { ...position, progress, clientUpdatedAtMs, updatedAt };

    // Decide and report whether the write won in the same statement. A newer
    // concurrent save between a separate read and upsert must not be reported
    // as applied. Equal client times remain writable, as in the old reader.
    const [written] = await db.insert(userDocumentProgress).values({ userId, documentId, ...delta })
      .onConflictDoUpdate({
        target: [userDocumentProgress.userId, userDocumentProgress.documentId],
        set: delta,
        setWhere: lte(userDocumentProgress.clientUpdatedAtMs, clientUpdatedAtMs),
      }).returning(progressSelection);
    if (written) return NextResponse.json({ progress: toProgressRecord(written), applied: true });

    const current = await read();
    if (!current) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    return NextResponse.json({ progress: toProgressRecord(current), applied: false });
  });
}

export function GET(request: NextRequest, context: Route) { return handle(request, context, false); }
export function PUT(request: NextRequest, context: Route) { return handle(request, context, true); }
