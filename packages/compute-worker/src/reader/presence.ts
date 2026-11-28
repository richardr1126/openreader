import { Kvm, type KV } from '@nats-io/kv';
import { NoRespondersError, RequestError, TimeoutError, type NatsConnection, type Subscription } from '@nats-io/transport-node';
import { StorageType, type JetStreamClient } from '@nats-io/jetstream';
import { z } from 'zod';

/**
 * Live reader presence: what one open reader view shows, for apps the user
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
  documentId: documentIdSchema,
  readerType: z.enum(['pdf', 'epub', 'html']),
  segmentKey: segmentKeySchema.nullable(),
  segmentOrdinal: z.number().int().min(0).nullable(),
  page: z.number().int().min(1).nullable(),
  sentence: z.string().max(READER_SENTENCE_MAX_LENGTH).nullable(),
  selection: z.string().max(READER_SELECTION_MAX_LENGTH).nullable(),
  playback: z.enum(['playing', 'paused', 'preparing']),
  lastCommand: z.object({ id: commandIdSchema, outcome: readerCommandOutcomeSchema }).nullable(),
}).strict();

export const readerPresenceSchema = readerPresenceInputSchema.extend({ updatedAt: z.number().int() });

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

export const readerCommandResultSchema = z.object({
  readerId: readerIdSchema,
  /** `sent` when the reader took the command but did not report back in time. */
  outcome: z.union([readerCommandOutcomeSchema, z.literal('sent')]),
});

export type ReaderPresenceInput = z.infer<typeof readerPresenceInputSchema>;
export type ReaderPresence = z.infer<typeof readerPresenceSchema>;
export type ReaderCommand = z.infer<typeof readerCommandSchema>;
export type ReaderCommandResult = z.infer<typeof readerCommandResultSchema>;

export class ReaderNotOpenError extends Error {
  constructor() {
    super('No reader is open and sharing.');
  }
}

type PresenceSession = { nc: NatsConnection; js: JetStreamClient };

function commandSubject(userKey: string, readerId: string): string {
  return `openreader.reader.${userKey}.${readerId}.commands`;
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

    /** The most recently active reader view wins: one entry per user. */
    async publish(userKey: string, presence: ReaderPresenceInput): Promise<void> {
      const { kv } = await bucket();
      await kv.put(userKey, JSON.stringify({ ...presence, updatedAt: now() }));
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
     * One reader view's command feed. A queue group lets a reconnecting view
     * overlap its old stream without applying a command twice.
     */
    async subscribe(userKey: string, readerId: string, onCommand: (command: ReaderCommand) => Promise<boolean>): Promise<Subscription> {
      const { nc } = await bucket();
      const subscription = nc.subscribe(commandSubject(userKey, readerId), { queue: 'reader' });
      void (async () => {
        for await (const message of subscription) {
          // One bad message is rejected; the feed keeps serving the next.
          let delivered = false;
          try {
            const parsed = readerCommandSchema.safeParse(message.json());
            delivered = parsed.success && await onCommand(parsed.data);
          } catch {
            delivered = false;
          }
          message.respond(delivered ? 'ok' : 'rejected');
        }
      })().catch(() => subscription.unsubscribe());
      return subscription;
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
          if (error instanceof NoRespondersError || error instanceof TimeoutError || error instanceof RequestError) throw new ReaderNotOpenError();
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
