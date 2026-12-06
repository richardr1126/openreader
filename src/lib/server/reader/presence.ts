import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { db } from '@openreader/database';
import { documentSettings, documents, userDocumentProgress, userPreferences } from '@openreader/database/schema';
import type { ApiPrincipal } from '@/lib/server/api/principal';
import { ApiRequestError } from '@/lib/server/api/responses';
import { listConnectedApps } from '@/lib/server/auth/connected-apps';
import { getComputeWorkerClient, isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import type { ReaderCommand, ReaderPresence } from '@/lib/server/compute-worker/protocol';
import { documentId as parseDocumentId } from '@/lib/server/documents/resources';
import { readerPositionUrl } from '@/lib/server/documents/search';
import { storedRecord } from '@/lib/server/reader/bootstrap';
import { READING_POSITION_SEGMENT_KEY_MAX_LENGTH } from '@/lib/shared/reading-position';
import { isReaderSharingDefault, sharesWithApps, type ReaderSharingDefault } from '@/lib/shared/reader-sharing';
import type { DocumentType } from '@/types/documents';

/**
 * Reader context for connected apps. An open page holds a stream only while an
 * app the user approved holds a reader scope, and tells what it shows only when
 * an app asks; nothing keeps the answer. The worker's NATS carries it under a
 * hash of the user ID. A document
 * that is not shared (its own `shareWithApps`, else the user's `readerSharing`
 * default) never appears here and can't be steered.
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
  /** What an open OpenReader tab shows: a shared book, the library or another page, or nothing an app may see. */
  open: 'reader' | 'library' | null;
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

/** The user's sharing default; `ask` until they answer the first app that asks. */
export async function readerSharingDefault(userId: string): Promise<ReaderSharingDefault> {
  const [row] = await db.select({ dataJson: userPreferences.dataJson }).from(userPreferences)
    .where(eq(userPreferences.userId, userId)).limit(1);
  const value = storedRecord(row?.dataJson).readerSharing;
  return isReaderSharingDefault(value) ? value : 'ask';
}

/** The app's name as the user approved it, for the sharing question. */
async function appName(principal: ApiPrincipal): Promise<string> {
  const { data } = await listConnectedApps(principal.userId);
  return data.find(app => app.id === principal.clientId)?.name ?? 'A connected app';
}

/**
 * Asks the user, on every open page, whether to share their reader with this
 * app, and returns once they have. Nothing is shared meanwhile; a call the user
 * does not answer in time, or that no page could show, fails with
 * `READER_NEEDS_APPROVAL` and leaves the question for the next call.
 */
async function askReaderSharing(principal: ApiPrincipal): Promise<void> {
  let delivered = false;
  if (isComputeWorkerAvailable()) {
    ({ delivered } = await getComputeWorkerClient().askReaderApproval(readerUserKey(principal.userId),
      { id: randomBytes(12).toString('base64url'), appName: await appName(principal) }));
    if (await readerSharingDefault(principal.userId) !== 'ask') return;
  }
  throw new ApiRequestError(409, 'READER_NEEDS_APPROVAL', delivered
    ? 'OpenReader asked the user whether to share their reader with this app, and they have not answered yet. Ask them to choose there, then try again.'
    : 'The user has not chosen whether to share their reader with connected apps. Ask them to open OpenReader, then try again: OpenReader asks them there. They can also choose under Settings, Connected apps.');
}

/**
 * Evaluates a reader call under the user's sharing default. While the default
 * is still `ask`, a book the user shared one by one is enough; the user is
 * asked only when the call reaches nothing shared. The default is read after
 * `look`, which can wait on open tabs, so a choice made meanwhile counts.
 */
async function underSharingDefault<L, T>(
  principal: ApiPrincipal,
  look: () => Promise<L>,
  evaluate: (fallback: ReaderSharingDefault, looked: L) => Promise<T>,
  reachedShared: (value: T) => boolean,
): Promise<T> {
  const attempt = async () => {
    const looked = await look();
    const fallback = await readerSharingDefault(principal.userId);
    return { fallback, value: await evaluate(fallback, looked) };
  };
  const first = await attempt();
  if (first.fallback !== 'ask' || reachedShared(first.value)) return first.value;
  await askReaderSharing(principal);
  return (await attempt()).value;
}

function sharedWithApps(dataJson: unknown, fallback: ReaderSharingDefault): boolean {
  const override = storedRecord(dataJson).shareWithApps;
  return sharesWithApps(typeof override === 'boolean' ? override : undefined, fallback);
}

/** A document the user owns, and whether it is shared with connected apps. */
export async function sharedDocument(userId: string, documentId: string, fallback?: ReaderSharingDefault) {
  const [row] = await db.select({ id: documents.id, name: documents.name, type: documents.type, settings: documentSettings.dataJson })
    .from(documents).leftJoin(documentSettings, settingsJoin)
    .where(and(eq(documents.userId, userId), eq(documents.id, documentId))).limit(1);
  if (!row) return null;
  const shared = sharedWithApps(row.settings, fallback ?? await readerSharingDefault(userId));
  return { id: row.id, name: row.name, type: row.type as DocumentType, shared };
}

/** How many recently opened documents the saved fallback reads at a time while looking for one that is shared. */
const SAVED_FALLBACK_PAGE = 50;

/** The most recently opened document that is shared, with its saved position. Sharing lives in JSON, so it is filtered here. */
async function lastSharedOpened(userId: string, fallback: ReaderSharingDefault) {
  for (let offset = 0; ; offset += SAVED_FALLBACK_PAGE) {
    const page = await db.select({ id: documents.id, name: documents.name, type: documents.type, settings: documentSettings.dataJson,
      segmentKey: userDocumentProgress.segmentKey, segmentOrdinal: userDocumentProgress.segmentOrdinal,
      progress: userDocumentProgress.progress, updatedAt: userDocumentProgress.updatedAt })
      .from(documents)
      .leftJoin(userDocumentProgress, and(eq(userDocumentProgress.userId, documents.userId), eq(userDocumentProgress.documentId, documents.id)))
      .leftJoin(documentSettings, settingsJoin)
      .where(and(eq(documents.userId, userId), isNotNull(documents.recentlyOpenedAt)))
      .orderBy(desc(documents.recentlyOpenedAt), documents.id).limit(SAVED_FALLBACK_PAGE).offset(offset);
    const row = page.find((entry: { settings: unknown }) => sharedWithApps(entry.settings, fallback));
    if (row || page.length < SAVED_FALLBACK_PAGE) return row ?? null;
  }
}

export async function readLiveReader(userId: string): Promise<ReaderPresence | null> {
  if (!isComputeWorkerAvailable()) return null;
  return getComputeWorkerClient().getReaderPresence(readerUserKey(userId));
}

/** The open reader view's state when one is sharing, else the last-opened document's saved position. */
export async function readReaderContext(principal: ApiPrincipal): Promise<ReaderContext | null> {
  const found = await underSharingDefault(principal, () => readLiveReader(principal.userId), async (fallback, live) => ({ fallback,
    context: await sharedContext(principal.userId, live, fallback) }),
    ({ context }) => context !== null);
  if (!found.context && found.fallback === 'private') throw new ApiRequestError(403, 'READER_NOT_SHARED', 'The user keeps their books from connected apps.');
  return found.context;
}

/** Passive variant that includes the last authorized saved position but never prompts. */
export async function readSharedReaderContext(principal: ApiPrincipal): Promise<ReaderContext | null> {
  const live = await readLiveReader(principal.userId);
  return sharedContext(principal.userId, live, await readerSharingDefault(principal.userId));
}

/** A passive check for an already shared, open reader: never asks for consent. */
export async function readSharedLiveReaderContext(principal: ApiPrincipal): Promise<ReaderContext | null> {
  const live = await readLiveReader(principal.userId);
  if (!live?.documentId) return null;
  return sharedLiveContext(principal.userId, live, await readerSharingDefault(principal.userId));
}

async function sharedLiveContext(userId: string, live: ReaderPresence | null, fallback: ReaderSharingDefault): Promise<ReaderContext | null> {
  if (!live?.documentId) return null;
  const found = await sharedDocument(userId, live.documentId, fallback);
  if (!found?.shared) return null;
  const document = { id: found.id, name: found.name, type: found.type };
  return { source: 'live', open: 'reader', document, segmentKey: live.segmentKey, segmentOrdinal: live.segmentOrdinal, page: live.page,
    sentence: live.sentence, selection: live.selection, playback: live.playback, progress: null, updatedAt: live.updatedAt,
    webUrl: readerPositionUrl(document, live.segmentKey, live.page) };
}

async function sharedContext(userId: string, live: ReaderPresence | null, fallback: ReaderSharingDefault): Promise<ReaderContext | null> {
  // A tab away from any book answers only when the user shares by default.
  const open = live?.documentId === null && fallback === 'share' ? 'library' : null;
  const current = await sharedLiveContext(userId, live, fallback);
  if (current) return current;
  const row = await lastSharedOpened(userId, fallback);
  if (!row) return null;
  const document = { id: row.id, name: row.name, type: row.type as DocumentType };
  return { source: 'saved', open, document, segmentKey: row.segmentKey ?? null, segmentOrdinal: row.segmentOrdinal ?? null, page: null,
    sentence: null, selection: null, playback: null, progress: row.progress ?? null, updatedAt: row.updatedAt ?? null,
    webUrl: readerPositionUrl(document, row.segmentKey ?? null) };
}

export type ReaderCommandInput =
  | { type: 'goto'; documentId: string; segmentKey: string | null; page: number | null }
  | { type: 'play' | 'pause'; documentId?: string };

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
  if (record.type === 'play' || record.type === 'pause') {
    if (record.documentId === undefined) return { type: record.type };
    if (typeof record.documentId !== 'string') throw invalid('documentId must be a valid document ID.');
    return { type: record.type, documentId: parseDocumentId(record.documentId) };
  }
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
  let readerId: string | undefined;
  let command: ReaderCommand;
  const id = randomBytes(12).toString('base64url');
  if (input.type === 'goto') {
    const document = await underSharingDefault(principal, () => readLiveReader(principal.userId), async (fallback, live) => {
      readerId = live?.readerId;
      return sharedDocument(principal.userId, input.documentId, fallback);
    }, found => found === null || found.shared);
    if (!document) throw new ApiRequestError(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    if (!document.shared) throw new ApiRequestError(403, 'DOCUMENT_NOT_SHARED', 'The user keeps this document from connected apps.');
    webUrl = readerPositionUrl(document, input.segmentKey, input.page);
    const readerType = document.type === 'pdf' || document.type === 'epub' ? document.type : 'html';
    command = { id, type: 'goto', documentId: document.id, readerType, segmentKey: input.segmentKey, page: document.type === 'pdf' ? input.page : null };
  } else {
    // Only the reader showing a shared document plays or pauses; that
    // view ignores the command if it has moved to another document since.
    const target = await underSharingDefault(principal, () => readLiveReader(principal.userId), async (fallback, live) => {
      return live?.documentId && (await sharedDocument(principal.userId, live.documentId, fallback))?.shared
        ? { readerId: live.readerId, documentId: live.documentId } : null;
    }, Boolean);
    if (!target || (input.documentId !== undefined && target.documentId !== input.documentId)) return { outcome: 'not_open', webUrl };
    readerId = target.readerId;
    command = { id, type: input.type, documentId: target.documentId };
  }
  if (!readerId) return { outcome: 'not_open', webUrl };
  const result = await getComputeWorkerClient().sendReaderCommand(readerUserKey(principal.userId), readerId, command);
  return { outcome: result?.outcome ?? 'not_open', webUrl };
}
