import { Kvm, type KV } from '@nats-io/kv';
import { NoRespondersError, RequestError, TimeoutError, type NatsConnection, type Subscription } from '@nats-io/transport-node';
import { StorageType, type JetStreamClient } from '@nats-io/jetstream';
import { z } from 'zod';

/**
 * Live reader presence: what one open OpenReader tab shows, for apps the user
 * approved. Next.js authorizes every call and hands the worker only a hashed
 * user key, so this module never sees a user ID, an OAuth token or the
 * database. Nothing here is written to object storage or logs.
 */
export const READER_PRESENCE_BUCKET = 'OPENREADER_READER_PRESENCE';
/** An open reader republishes every minute; a closed one disappears within this. */
export const READER_PRESENCE_TTL_MS = 150_000;
const READER_PRESENCE_MAX_BYTES = 16 * 1024 * 1024;
const COMMAND_DELIVERY_TIMEOUT_MS = 2_000;
/** How long a command waits for the reader to report what happened. */
const COMMAND_OUTCOME_TIMEOUT_MS = 5_000;
/** How long an app's first reader call waits for the user to answer the sharing question. */
export const READER_APPROVAL_TIMEOUT_MS = 60_000;
const REMOVE_ATTEMPTS = 3;
export const READER_SELECTION_MAX_LENGTH = 2_000;
export const READER_SENTENCE_MAX_LENGTH = 1_000;

export const readerUserKeySchema = z.string().regex(/^[a-f0-9]{64}$/);
export const readerIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const commandIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const documentIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const segmentKeySchema = z.string().min(1).max(512);

export const readerCommandOutcomeSchema = z.enum(['done', 'needs_user_gesture', 'not_found', 'failed']);

export const readerPresenceInputSchema = z.object({
  readerId: readerIdSchema,
  /** Null while the tab shows the library or another app page rather than a book. */
  documentId: documentIdSchema.nullable(),
  readerType: z.enum(['pdf', 'epub', 'html']).nullable(),
  segmentKey: segmentKeySchema.nullable(),
  segmentOrdinal: z.number().int().min(0).nullable(),
  page: z.number().int().min(1).nullable(),
  sentence: z.string().max(READER_SENTENCE_MAX_LENGTH).nullable(),
  selection: z.string().max(READER_SELECTION_MAX_LENGTH).nullable(),
  playback: z.enum(['playing', 'paused', 'preparing']),
  lastCommand: z.object({ id: commandIdSchema, outcome: readerCommandOutcomeSchema }).nullable(),
  /** A hidden tab renews its own entry but never takes one from a tab the user is looking at. */
  background: z.boolean().optional(),
}).strict();

export const readerPresenceSchema = readerPresenceInputSchema.omit({ background: true }).extend({ updatedAt: z.number().int() });

export const readerCommandSchema = z.discriminatedUnion('type', [
  z.object({
    id: commandIdSchema,
    type: z.literal('goto'),
    documentId: documentIdSchema,
    readerType: z.enum(['pdf', 'epub', 'html']),
    segmentKey: segmentKeySchema.nullable(),
    page: z.number().int().min(1).nullable(),
  }).strict(),
  // documentId is the shared document the reader must still be showing.
  z.object({ id: commandIdSchema, type: z.literal('play'), documentId: documentIdSchema }).strict(),
  z.object({ id: commandIdSchema, type: z.literal('pause'), documentId: documentIdSchema }).strict(),
]);

/** Asks every open page of the user whether to share their reader with an app. */
export const readerApprovalRequestSchema = z.object({ id: commandIdSchema, appName: z.string().min(1).max(200) }).strict();

export const readerApprovalResultSchema = z.object({
  /** False when no page was open to ask. */
  delivered: z.boolean(),
  /** True once the user chose, on any page or in settings. */
  answered: z.boolean(),
});

export const readerCommandResultSchema = z.object({
  readerId: readerIdSchema,
  /** `sent` when the reader took the command but did not report back in time. */
  outcome: z.union([readerCommandOutcomeSchema, z.literal('sent')]),
});

export type ReaderPresenceInput = z.infer<typeof readerPresenceInputSchema>;
export type ReaderPresence = z.infer<typeof readerPresenceSchema>;
export type ReaderCommand = z.infer<typeof readerCommandSchema>;
export type ReaderCommandResult = z.infer<typeof readerCommandResultSchema>;
export type ReaderApprovalRequest = z.infer<typeof readerApprovalRequestSchema>;
export type ReaderApprovalResult = z.infer<typeof readerApprovalResultSchema>;

export type ReaderStreamHandlers = {
  onCommand: (command: ReaderCommand) => Promise<boolean>;
  onApproval: (request: ReaderApprovalRequest) => Promise<boolean>;
  onAnswered: () => void;
};

export class ReaderNotOpenError extends Error {
  constructor() {
    super('No reader is open and sharing.');
  }
}

type PresenceSession = { nc: NatsConnection; js: JetStreamClient };

function commandSubject(userKey: string, readerId: string): string {
  return `openreader.reader.${userKey}.${readerId}.commands`;
}

/** Every page of the user, not one view: each shows the question, and any may answer. */
function approvalSubject(userKey: string): string {
  return `openreader.reader.${userKey}.approvals`;
}

function answeredSubject(userKey: string): string {
  return `openreader.reader.${userKey}.answered`;
}

function isUndelivered(error: unknown): boolean {
  return error instanceof NoRespondersError || error instanceof TimeoutError || error instanceof RequestError;
}

/**
 * Serves one subject's requests, replying `ok` only for what the page received.
 * `fanOut` subjects reach every page, and a request takes the first reply, so
 * a page that could not deliver stays silent there rather than outvote one
 * that did; with no page able to, the request times out as undelivered.
 */
function serve(subscription: Subscription, handle: (data: unknown) => Promise<boolean>, fanOut = false) {
  void (async () => {
    for await (const message of subscription) {
      // One bad message is rejected; the feed keeps serving the next.
      let delivered = false;
      try {
        delivered = await handle(message.json());
      } catch {
        delivered = false;
      }
      if (delivered || !fanOut) message.respond(delivered ? 'ok' : 'rejected');
    }
  })().catch(() => subscription.unsubscribe());
}

function decode(value: Uint8Array | undefined | null): ReaderPresence | null {
  if (!value || value.length === 0) return null;
  try {
    const parsed = readerPresenceSchema.safeParse(JSON.parse(new TextDecoder().decode(value)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export type ReaderPresenceBucket = { kv: KV; nc: NatsConnection };

/** Opens (or binds) the presence bucket once per NATS connection. */
export function readerPresenceBucket(getSession: () => Promise<PresenceSession>, replicas: number): () => Promise<ReaderPresenceBucket> {
  const buckets = new WeakMap<JetStreamClient, Promise<KV>>();
  return async () => {
    const session = await getSession();
    let kv = buckets.get(session.js);
    if (!kv) {
      kv = new Kvm(session.js).create(READER_PRESENCE_BUCKET, {
        replicas,
        history: 1,
        // Live reader state is never written to disk.
        storage: StorageType.Memory,
        ttl: READER_PRESENCE_TTL_MS,
        max_bytes: READER_PRESENCE_MAX_BYTES,
      });
      kv.catch(() => buckets.delete(session.js));
      buckets.set(session.js, kv);
    }
    return { kv: await kv, nc: session.nc };
  };
}

export function createReaderPresenceStore(input: {
  bucket: () => Promise<ReaderPresenceBucket>;
  now?: () => number;
}) {
  const now = input.now ?? Date.now;
  const { bucket } = input;

  const read = async (userKey: string): Promise<ReaderPresence | null> => {
    const { kv } = await bucket();
    const entry = await kv.get(userKey);
    return entry && entry.operation === 'PUT' ? decode(entry.value) : null;
  };

  return {
    read,

    /** One entry per user: the tab the user last looked at, which hidden tabs keep only while it is theirs. */
    async publish(userKey: string, { background, ...presence }: ReaderPresenceInput): Promise<void> {
      const { kv } = await bucket();
      const value = JSON.stringify({ ...presence, updatedAt: now() });
      if (!background) {
        await kv.put(userKey, value);
        return;
      }
      // Conditional on what was read, so a tab in front publishing meanwhile keeps the entry.
      const entry = await kv.get(userKey);
      const live = entry && entry.operation === 'PUT';
      if (live && decode(entry.value)?.readerId !== presence.readerId) return;
      try {
        if (live) await kv.update(userKey, value, entry.revision);
        else await kv.create(userKey, value);
      } catch (error) {
        // Another view wrote first; its newer state stands. Any other failure is real.
        const after = await kv.get(userKey);
        const conflicted = live ? after?.revision !== entry.revision : after?.operation === 'PUT';
        if (conflicted) return;
        throw error;
      }
    },

    /** Without a reader ID (sharing withdrawn), every view's entry goes. */
    async remove(userKey: string, readerId: string | null): Promise<void> {
      const { kv } = await bucket();
      // A heartbeat landing between the read and the purge moves the revision; read again.
      for (let attempt = 1; ; attempt += 1) {
        const entry = await kv.get(userKey);
        if (!entry || entry.operation !== 'PUT') return;
        if (readerId !== null && decode(entry.value)?.readerId !== readerId) return;
        try {
          await kv.purge(userKey, { previousSeq: entry.revision });
          return;
        } catch (error) {
          if (attempt >= REMOVE_ATTEMPTS) throw error;
        }
      }
    },

    /**
     * One page's feed: commands for this view, plus the user's sharing
     * question and its answer. Commands use a queue group, so a reconnecting
     * view overlaps its old stream without applying one twice.
     */
    async subscribe(userKey: string, readerId: string, handlers: ReaderStreamHandlers): Promise<{ unsubscribe: () => void; closed: Promise<unknown> }> {
      const { nc } = await bucket();
      const commands = nc.subscribe(commandSubject(userKey, readerId), { queue: 'reader' });
      const approvals = nc.subscribe(approvalSubject(userKey));
      const answered = nc.subscribe(answeredSubject(userKey));
      serve(commands, async (data) => {
        const parsed = readerCommandSchema.safeParse(data);
        return parsed.success && handlers.onCommand(parsed.data);
      });
      serve(approvals, async (data) => {
        const parsed = readerApprovalRequestSchema.safeParse(data);
        return parsed.success && handlers.onApproval(parsed.data);
      }, true);
      void (async () => {
        for await (const _ of answered) handlers.onAnswered();
      })().catch(() => undefined);
      const all = [commands, approvals, answered];
      return {
        unsubscribe: () => all.forEach(subscription => subscription.unsubscribe()),
        closed: Promise.race(all.map(subscription => subscription.closed)),
      };
    },

    /** Asks the user's open pages, then waits for an answer from any of them, or from settings. */
    async askApproval(userKey: string, request: ReaderApprovalRequest, timeoutMs = READER_APPROVAL_TIMEOUT_MS): Promise<ReaderApprovalResult> {
      const { nc } = await bucket();
      // Listening starts before the question goes out, so a quick answer is not missed.
      const answered = nc.subscribe(answeredSubject(userKey), { max: 1 });
      try {
        await nc.flush();
        try {
          const reply = await nc.request(approvalSubject(userKey), JSON.stringify(request), { timeout: COMMAND_DELIVERY_TIMEOUT_MS });
          if (reply.string() !== 'ok') return { delivered: false, answered: false };
        } catch (error) {
          if (isUndelivered(error)) return { delivered: false, answered: false };
          throw error;
        }
        const timer = setTimeout(() => answered.unsubscribe(), timeoutMs);
        try {
          for await (const _ of answered) return { delivered: true, answered: true };
        } finally {
          clearTimeout(timer);
        }
        return { delivered: true, answered: false };
      } finally {
        answered.unsubscribe();
      }
    },

    /** The user chose: waiting calls go on, and the question closes on every page. */
    async answered(userKey: string): Promise<void> {
      const { nc } = await bucket();
      nc.publish(answeredSubject(userKey), '');
      await nc.flush();
    },

    /** Sends a command to the current reader view and waits briefly for its outcome. */
    async command(userKey: string, command: ReaderCommand): Promise<ReaderCommandResult> {
      const { kv, nc } = await bucket();
      const current = await read(userKey);
      // Play and pause were authorized for the document the reader showed; a view showing another is not that reader.
      if (!current || (command.type !== 'goto' && current.documentId !== command.documentId)) throw new ReaderNotOpenError();
      const watcher = await kv.watch({ key: userKey, include: 'updates' });
      try {
        try {
          const reply = await nc.request(commandSubject(userKey, current.readerId), JSON.stringify(command), { timeout: COMMAND_DELIVERY_TIMEOUT_MS });
          if (reply.string() !== 'ok') throw new ReaderNotOpenError();
        } catch (error) {
          if (isUndelivered(error)) throw new ReaderNotOpenError();
          throw error;
        }
        const timer = setTimeout(() => watcher.stop(), COMMAND_OUTCOME_TIMEOUT_MS);
        try {
          for await (const entry of watcher) {
            const next = entry.operation === 'PUT' ? decode(entry.value) : null;
            if (next?.lastCommand?.id === command.id) return { readerId: next.readerId, outcome: next.lastCommand.outcome };
          }
        } finally {
          clearTimeout(timer);
        }
        return { readerId: current.readerId, outcome: 'sent' };
      } finally {
        watcher.stop();
      }
    },
  };
}

export type ReaderPresenceStore = ReturnType<typeof createReaderPresenceStore>;
