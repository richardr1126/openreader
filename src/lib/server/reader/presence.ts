import { createHash } from 'node:crypto';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { db } from '@openreader/database';
import { documents, userDocumentProgress } from '@openreader/database/schema';
import type { ApiPrincipal } from '@/lib/server/api/principal';
import { listConnectedApps } from '@/lib/server/auth/connected-apps';
import { getComputeWorkerClient, isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import type { ReaderPresence } from '@/lib/server/compute-worker/protocol';
import { readerPositionUrl } from '@/lib/server/documents/search';
import type { DocumentType } from '@/types/documents';

/**
 * Reader context for connected apps. A reader view publishes its live state
 * only while an app the user approved holds a reader scope; the worker keeps
 * it briefly in NATS under a hash of the user ID, never in SQL.
 */
const READER_SCOPES = ['reader:read', 'reader:control'];

export function readerUserKey(userId: string): string {
  return createHash('sha256').update(`openreader-reader:${userId}`).digest('hex');
}

export type ReaderSharingApp = { id: string; name: string; scopes: string[] };

/** The connected apps that can see or control the user's reader. */
export async function readerSharingApps(userId: string): Promise<ReaderSharingApp[]> {
  if (!isComputeWorkerAvailable()) return [];
  const { data } = await listConnectedApps(userId);
  return data.filter(app => app.scopes.some(scope => READER_SCOPES.includes(scope)))
    .map(app => ({ id: app.id, name: app.name, scopes: app.scopes.filter(scope => READER_SCOPES.includes(scope)) }));
}

export type ReaderContext = {
  /** `live` comes from an open reader view; `saved` is where the user last left off. */
  source: 'live' | 'saved';
  document: { id: string; name: string; type: DocumentType };
  segmentKey: string | null;
  segmentOrdinal: number | null;
  page: number | null;
  sentence: string | null;
  selection: string | null;
  playback: 'playing' | 'paused' | 'preparing' | null;
  progress: number | null;
  updatedAt: number | null;
  /** Opens the reader at this position. */
  webUrl: string;
};

async function ownedDocument(userId: string, documentId: string) {
  const [row] = await db.select({ id: documents.id, name: documents.name, type: documents.type }).from(documents)
    .where(and(eq(documents.userId, userId), eq(documents.id, documentId))).limit(1);
  return row ? { id: row.id, name: row.name, type: row.type as DocumentType } : null;
}

export async function readLiveReader(userId: string): Promise<ReaderPresence | null> {
  if (!isComputeWorkerAvailable()) return null;
  return getComputeWorkerClient().getReaderPresence(readerUserKey(userId));
}

/** The open reader view's state when one is sharing, else the last-opened document's saved position. */
export async function readReaderContext(principal: ApiPrincipal): Promise<ReaderContext | null> {
  const live = await readLiveReader(principal.userId);
  if (live) {
    const document = await ownedDocument(principal.userId, live.documentId);
    if (document) {
      return { source: 'live', document, segmentKey: live.segmentKey, segmentOrdinal: live.segmentOrdinal, page: live.page,
        sentence: live.sentence, selection: live.selection, playback: live.playback, progress: null, updatedAt: live.updatedAt,
        webUrl: readerPositionUrl(document, live.segmentKey, live.page) };
    }
  }
  const [row] = await db.select({ id: documents.id, name: documents.name, type: documents.type,
    segmentKey: userDocumentProgress.segmentKey, segmentOrdinal: userDocumentProgress.segmentOrdinal,
    progress: userDocumentProgress.progress, updatedAt: userDocumentProgress.updatedAt })
    .from(documents)
    .leftJoin(userDocumentProgress, and(eq(userDocumentProgress.userId, documents.userId), eq(userDocumentProgress.documentId, documents.id)))
    .where(and(eq(documents.userId, principal.userId), isNotNull(documents.recentlyOpenedAt)))
    .orderBy(desc(documents.recentlyOpenedAt)).limit(1);
  if (!row) return null;
  const document = { id: row.id, name: row.name, type: row.type as DocumentType };
  return { source: 'saved', document, segmentKey: row.segmentKey ?? null, segmentOrdinal: row.segmentOrdinal ?? null, page: null,
    sentence: null, selection: null, playback: null, progress: row.progress ?? null, updatedAt: row.updatedAt ?? null,
    webUrl: readerPositionUrl(document, row.segmentKey ?? null) };
}
