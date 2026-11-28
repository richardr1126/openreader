import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { db } from '@openreader/database';
import { documentSettings, documents, userDocumentProgress } from '@openreader/database/schema';
import type { ApiPrincipal } from '@/lib/server/api/principal';
import { ApiRequestError } from '@/lib/server/api/responses';
import { listConnectedApps } from '@/lib/server/auth/connected-apps';
import { getComputeWorkerClient, isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import type { ReaderCommand, ReaderPresence } from '@/lib/server/compute-worker/protocol';
import { documentId as parseDocumentId } from '@/lib/server/documents/resources';
import { readerPositionUrl } from '@/lib/server/documents/search';
import { storedRecord } from '@/lib/server/reader/bootstrap';
import { READING_POSITION_SEGMENT_KEY_MAX_LENGTH } from '@/lib/shared/reading-position';
import type { DocumentType } from '@/types/documents';

/**
 * Reader context for connected apps. A reader view publishes its live state
 * only while an app the user approved holds a reader scope; the worker keeps
 * it briefly in NATS under a hash of the user ID, never in SQL. A document
 * whose `shareWithApps` setting is off never appears here and can't be steered.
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

const settingsJoin = and(eq(documentSettings.userId, documents.userId), eq(documentSettings.documentId, documents.id));

function sharedWithApps(dataJson: unknown): boolean {
  return storedRecord(dataJson).shareWithApps !== false;
}

/** A document the user owns, and whether it is shared with connected apps. */
export async function sharedDocument(userId: string, documentId: string) {
  const [row] = await db.select({ id: documents.id, name: documents.name, type: documents.type, settings: documentSettings.dataJson })
    .from(documents).leftJoin(documentSettings, settingsJoin)
    .where(and(eq(documents.userId, userId), eq(documents.id, documentId))).limit(1);
  if (!row) return null;
  return { id: row.id, name: row.name, type: row.type as DocumentType, shared: sharedWithApps(row.settings) };
}

/** How many recently opened documents the saved fallback reads at a time while looking for one that is shared. */
const SAVED_FALLBACK_PAGE = 50;

/** The most recently opened document that is shared, with its saved position. Sharing lives in JSON, so it is filtered here. */
async function lastSharedOpened(userId: string) {
  for (let offset = 0; ; offset += SAVED_FALLBACK_PAGE) {
    const page = await db.select({ id: documents.id, name: documents.name, type: documents.type, settings: documentSettings.dataJson,
      segmentKey: userDocumentProgress.segmentKey, segmentOrdinal: userDocumentProgress.segmentOrdinal,
      progress: userDocumentProgress.progress, updatedAt: userDocumentProgress.updatedAt })
      .from(documents)
      .leftJoin(userDocumentProgress, and(eq(userDocumentProgress.userId, documents.userId), eq(userDocumentProgress.documentId, documents.id)))
      .leftJoin(documentSettings, settingsJoin)
      .where(and(eq(documents.userId, userId), isNotNull(documents.recentlyOpenedAt)))
      .orderBy(desc(documents.recentlyOpenedAt), documents.id).limit(SAVED_FALLBACK_PAGE).offset(offset);
    const row = page.find((entry: { settings: unknown }) => sharedWithApps(entry.settings));
    if (row || page.length < SAVED_FALLBACK_PAGE) return row ?? null;
  }
}

export async function readLiveReader(userId: string): Promise<ReaderPresence | null> {
  if (!isComputeWorkerAvailable()) return null;
  return getComputeWorkerClient().getReaderPresence(readerUserKey(userId));
}

/** The open reader view's state when one is sharing, else the last-opened document's saved position. */
export async function readReaderContext(principal: ApiPrincipal): Promise<ReaderContext | null> {
  const live = await readLiveReader(principal.userId);
  if (live) {
    const found = await sharedDocument(principal.userId, live.documentId);
    if (found?.shared) {
      const document = { id: found.id, name: found.name, type: found.type };
      return { source: 'live', document, segmentKey: live.segmentKey, segmentOrdinal: live.segmentOrdinal, page: live.page,
        sentence: live.sentence, selection: live.selection, playback: live.playback, progress: null, updatedAt: live.updatedAt,
        webUrl: readerPositionUrl(document, live.segmentKey, live.page) };
    }
  }
  const row = await lastSharedOpened(principal.userId);
  if (!row) return null;
  const document = { id: row.id, name: row.name, type: row.type as DocumentType };
  return { source: 'saved', document, segmentKey: row.segmentKey ?? null, segmentOrdinal: row.segmentOrdinal ?? null, page: null,
    sentence: null, selection: null, playback: null, progress: row.progress ?? null, updatedAt: row.updatedAt ?? null,
    webUrl: readerPositionUrl(document, row.segmentKey ?? null) };
}

export type ReaderCommandInput =
  | { type: 'goto'; documentId: string; segmentKey: string | null; page: number | null }
  | { type: 'play' }
  | { type: 'pause' };

export type ReaderCommandOutcome = {
  /**
   * What the open reader did. `sent` means the command reached its stream but
   * the reader did not report back in time; `not_open` means no reader view is
   * sharing.
   */
  outcome: 'done' | 'sent' | 'needs_user_gesture' | 'not_found' | 'failed' | 'not_open';
  /** For goto, opens the reader there, whether or not a view was open to move. */
  webUrl: string | null;
};

const PAGE_MAX = 999_999;

export function parseReaderCommand(record: Record<string, unknown>): ReaderCommandInput {
  const invalid = (message: string) => new ApiRequestError(400, 'REQUEST_INVALID', message);
  if (record.type === 'play' || record.type === 'pause') return { type: record.type };
  if (record.type !== 'goto') throw invalid('type must be goto, play or pause.');
  if (typeof record.documentId !== 'string') throw invalid('goto needs a documentId.');
  const segmentKey = record.at ?? null;
  if (segmentKey !== null && (typeof segmentKey !== 'string' || !segmentKey || segmentKey.length > READING_POSITION_SEGMENT_KEY_MAX_LENGTH)) {
    throw invalid('at must be a sentence key from search or the reader.');
  }
  const page = record.page ?? null;
  if (page !== null && (!Number.isInteger(page) || (page as number) < 1 || (page as number) > PAGE_MAX)) throw invalid('page must be a page number.');
  return { type: 'goto', documentId: parseDocumentId(record.documentId), segmentKey: segmentKey as string | null, page: page as number | null };
}

/** Moves, plays or pauses the reader view that is sharing. Playing can generate speech, so it needs audio:generate too. */
export async function commandReader(principal: ApiPrincipal, input: ReaderCommandInput): Promise<ReaderCommandOutcome> {
  if (input.type === 'play' && !principal.scopes.includes('audio:generate')) {
    throw new ApiRequestError(403, 'INSUFFICIENT_SCOPE', 'Playing needs the audio:generate scope.');
  }
  let webUrl: string | null = null;
  let command: ReaderCommand;
  const id = randomBytes(12).toString('base64url');
  if (input.type === 'goto') {
    const document = await sharedDocument(principal.userId, input.documentId);
    if (!document) throw new ApiRequestError(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    if (!document.shared) throw new ApiRequestError(403, 'DOCUMENT_NOT_SHARED', 'The user keeps this document from connected apps.');
    webUrl = readerPositionUrl(document, input.segmentKey, input.page);
    const readerType = document.type === 'pdf' || document.type === 'epub' ? document.type : 'html';
    command = { id, type: 'goto', documentId: document.id, readerType, segmentKey: input.segmentKey, page: document.type === 'pdf' ? input.page : null };
  } else {
    // Only the reader showing a shared document plays or pauses; the worker
    // refuses the command if that view has moved to another document since.
    const live = await readLiveReader(principal.userId);
    if (!live || !(await sharedDocument(principal.userId, live.documentId))?.shared) return { outcome: 'not_open', webUrl };
    command = { id, type: input.type, documentId: live.documentId };
  }
  if (!isComputeWorkerAvailable()) return { outcome: 'not_open', webUrl };
  const result = await getComputeWorkerClient().sendReaderCommand(readerUserKey(principal.userId), command);
  return { outcome: result?.outcome ?? 'not_open', webUrl };
}
