'use client';

import type { Query, QueryClient } from '@tanstack/react-query';
import { putDocumentSettings, type DocumentAppearancePatch } from '@/lib/client/api/documents';
import { queryKeys } from '@/lib/client/query-keys';
import type { DocumentSettings } from '@/types/document-settings';
import type { ReaderBootstrapResult } from '@/types/reader-bootstrap';

type SettingsCommits = {
  latest: DocumentSettings | null;
  bootstrapStart: DocumentSettings | null;
};

// Reconciliation metadata follows the exact account/book Query's lifetime,
// not the mounted reader: no lasting entry for every book ever opened.
const settingsCommits = new WeakMap<Query, SettingsCommits>();

export function commitsForQuery(queryClient: QueryClient, key: ReturnType<typeof queryKeys.readerBootstrap>) {
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
  if (!query) return undefined;
  let commits = settingsCommits.get(query);
  if (!commits) {
    commits = { latest: null, bootstrapStart: null };
    settingsCommits.set(query, commits);
  }
  return commits;
}

// A single writer owns both partial appearance/EQ PATCHes and complete speech
// PUTs. A reader can be replaced while a response is in flight; the next
// reader for this account/book must wait for its predecessor's acknowledgement.
// Independent books and accounts do not block one another. Retain only tails
// of active writes, and release them even if a request is refused.
const writerTails = new WeakMap<QueryClient, Map<string, Promise<void>>>();

export function writeReaderSettings(
  queryClient: QueryClient,
  accountId: string,
  documentId: string,
  settings: DocumentSettings | DocumentAppearancePatch,
  options?: { appearanceOnly?: true; onAcknowledged?: (value: DocumentSettings) => void },
) {
  const key = queryKeys.readerBootstrap(accountId, documentId);
  const owner = JSON.stringify(key);
  let tails = writerTails.get(queryClient);
  if (!tails) {
    tails = new Map();
    writerTails.set(queryClient, tails);
  }
  const write = (tails.get(owner) ?? Promise.resolve()).then(async () => {
    const saved = await putDocumentSettings(documentId, settings, {
      ...(options?.appearanceOnly ? { appearanceOnly: true } : {}),
      expectedOwnerUserId: accountId,
    });
    // Publish to the current Query, even if the original reader unmounted.
    // Do this before allowing the next writer to send its request.
    const commits = commitsForQuery(queryClient, key);
    if (commits) commits.latest = saved.settings;
    if (options?.appearanceOnly) {
      queryClient.setQueryData<ReaderBootstrapResult>(key, latest => latest?.status === 'ready'
        ? { ...latest, payload: { ...latest.payload, settings: saved.settings } }
        : latest);
    }
    options?.onAcknowledged?.(saved.settings);
    return saved;
  });
  const tail = write.then(() => undefined, () => undefined);
  tails.set(owner, tail);
  const activeTails = tails;
  void tail.then(() => {
    if (activeTails.get(owner) === tail) activeTails.delete(owner);
  });
  return write;
}
