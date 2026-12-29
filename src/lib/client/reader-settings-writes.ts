'use client';

import type { Query, QueryClient } from '@tanstack/react-query';
import { putDocumentSettings, type DocumentAppearancePatch } from '@/lib/client/api/documents';
import { ApiError } from '@/lib/client/api/http';
import { queryKeys } from '@/lib/client/query-keys';
import type { DocumentSettings } from '@/types/document-settings';
import type { ReaderBootstrapResult } from '@/types/reader-bootstrap';

type SettingsCommits = {
  latest: DocumentSettings | null;
  bootstrapStart: DocumentSettings | null;
  lastWriteMs: number;
};

// Reconciliation metadata follows the exact account/book Query's lifetime,
// not the mounted reader: no lasting entry for every book ever opened.
const settingsCommits = new WeakMap<Query, SettingsCommits>();

export function commitsForQuery(queryClient: QueryClient, key: ReturnType<typeof queryKeys.readerBootstrap>) {
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
  if (!query) return undefined;
  let commits = settingsCommits.get(query);
  if (!commits) {
    commits = { latest: null, bootstrapStart: null, lastWriteMs: 0 };
    settingsCommits.set(query, commits);
  }
  return commits;
}

// A single writer owns both partial appearance/EQ PATCHes and complete speech
// PUTs. A reader can be replaced while a response is in flight; the next
// reader for this account/book must wait for its predecessor's acknowledgement.
// Independent books and accounts do not block one another. Retain only tails
// of active writes, and release them even if a request is refused.
type Writer = { tail: Promise<void>; lastWriteMs: number };
const writers = new WeakMap<QueryClient, Map<string, Writer>>();
const SETTINGS_WRITE_TIMEOUT_MS = 30_000;

export class ReaderSettingsUncertainError extends Error {
  constructor(cause: unknown) {
    super('Could not confirm saved reader settings. Reopen the book to check them.', { cause });
  }
}

async function persistSettings(
  accountId: string,
  documentId: string,
  settings: DocumentSettings | DocumentAppearancePatch,
  clientUpdatedAtMs: number,
  appearanceOnly?: true,
) {
  const send = (signal: AbortSignal) => putDocumentSettings(documentId, settings, {
    ...(appearanceOnly ? { appearanceOnly: true } : {}),
    expectedOwnerUserId: accountId,
    clientUpdatedAtMs,
    signal,
  });
  const deadline = AbortSignal.timeout(SETTINGS_WRITE_TIMEOUT_MS);
  try {
    return await send(deadline);
  } catch (error) {
    if (!deadline.aborted || error instanceof ApiError) throw error;
    // A timed-out request might have committed. Replay once to obtain the
    // authoritative result without giving it a newer revision.
    try {
      return await send(AbortSignal.timeout(SETTINGS_WRITE_TIMEOUT_MS));
    } catch (cause) {
      throw new ReaderSettingsUncertainError(cause);
    }
  }
}

export function writeReaderSettings(
  queryClient: QueryClient,
  accountId: string,
  documentId: string,
  settings: DocumentSettings | DocumentAppearancePatch,
  options?: { appearanceOnly?: true; onAcknowledged?: (value: DocumentSettings) => void },
) {
  const key = queryKeys.readerBootstrap(accountId, documentId);
  const owner = JSON.stringify(key);
  let active = writers.get(queryClient);
  if (!active) {
    active = new Map();
    writers.set(queryClient, active);
  }
  let writer = active.get(owner);
  if (!writer) {
    writer = { tail: Promise.resolve(), lastWriteMs: 0 };
    active.set(owner, writer);
  }
  const ownerWriter = writer;
  const write = ownerWriter.tail.then(async () => {
    // Allocate at dispatch, scoped to this book/account. The active queue
    // survives a remount; the live Query retains the watermark while idle.
    const before = commitsForQuery(queryClient, key);
    const snapshot = queryClient.getQueryData<ReaderBootstrapResult>(key);
    const storedRevision = snapshot?.status === 'ready' ? snapshot.payload.settingsRevision ?? 0 : 0;
    const revision = ownerWriter.lastWriteMs = Math.max(Date.now(), ownerWriter.lastWriteMs + 1, (before?.lastWriteMs ?? 0) + 1, storedRevision + 1);
    if (before) before.lastWriteMs = revision;
    const saved = await persistSettings(accountId, documentId, settings, revision, options?.appearanceOnly).finally(() => {
      const current = commitsForQuery(queryClient, key);
      if (current) current.lastWriteMs = Math.max(revision, current.lastWriteMs);
    });
    // Publish to the current Query, even if the original reader unmounted.
    // Do this before allowing the next writer to send its request.
    const commits = commitsForQuery(queryClient, key);
    const acknowledgedRevision = Math.max(revision, saved.clientUpdatedAtMs ?? 0);
    ownerWriter.lastWriteMs = Math.max(ownerWriter.lastWriteMs, acknowledgedRevision);
    if (commits) {
      commits.latest = saved.settings;
      commits.lastWriteMs = Math.max(commits.lastWriteMs, acknowledgedRevision);
    }
    if (options?.appearanceOnly) {
      queryClient.setQueryData<ReaderBootstrapResult>(key, latest => latest?.status === 'ready'
        ? { ...latest, payload: { ...latest.payload, settings: saved.settings, settingsRevision: acknowledgedRevision } }
        : latest);
    }
    options?.onAcknowledged?.(saved.settings);
    return saved;
  });
  const tail = write.then(() => undefined, () => undefined);
  ownerWriter.tail = tail;
  const activeWriters = active;
  void tail.then(() => {
    if (ownerWriter.tail === tail) activeWriters.delete(owner);
  });
  return write;
}
