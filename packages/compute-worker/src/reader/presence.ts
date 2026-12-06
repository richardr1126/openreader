import { randomBytes } from 'node:crypto';
import { NoRespondersError, RequestError, TimeoutError, type NatsConnection, type Subscription } from '@nats-io/transport-node';
import { z } from 'zod';

/**
 * Live reader presence: what one open OpenReader tab shows, for apps the user
 * approved. The tab itself is the state: a question goes out over NATS to the
 * user's open tabs, and whoever answers is read. Nothing is stored, in NATS or
 * here. Next.js authorizes every call and hands the worker only a hashed user
 * key, so this module never sees a user ID, an OAuth token or the database.
 */
const DELIVERY_TIMEOUT_MS = 2_000;
/** How long a question waits for the open tabs; a sleeping tab never answers. */
const QUERY_TIMEOUT_MS = 2_500;
/** How long other tabs have to acknowledge the question once one has. */
const QUERY_SETTLE_MS = 250;
/** How long a command waits for the reader to report what happened. */
const COMMAND_OUTCOME_TIMEOUT_MS = 5_000;
/** How long an app's first reader call waits for the user to answer the sharing question. */
export const READER_APPROVAL_TIMEOUT_MS = 60_000;
export const READER_SELECTION_MAX_LENGTH = 2_000;
export const READER_SENTENCE_MAX_LENGTH = 1_000;

export const readerUserKeySchema = z.string().regex(/^[a-f0-9]{64}$/);
export const readerIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const messageIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const documentIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const segmentKeySchema = z.string().min(1).max(512);

export const readerCommandOutcomeSchema = z.enum(['done', 'needs_user_gesture', 'not_found', 'failed']);

const readerStateSchema = z.object({
  /** Null while the tab shows the library or another app page rather than a book. */
  documentId: documentIdSchema.nullable(),
  readerType: z.enum(['pdf', 'epub', 'html']).nullable(),
  segmentKey: segmentKeySchema.nullable(),
  segmentOrdinal: z.number().int().min(0).nullable(),
  page: z.number().int().min(1).nullable(),
  sentence: z.string().max(READER_SENTENCE_MAX_LENGTH).nullable(),
  selection: z.string().max(READER_SELECTION_MAX_LENGTH).nullable(),
  playback: z.enum(['playing', 'paused', 'preparing']),
  /** How long ago the user last looked at or played in this tab. A duration, as devices' clocks differ. */
  idleMs: z.number().int().min(0),
}).strict();

/** One tab's answer. Null state: the tab is open but shares nothing, so nobody waits for it. */
export const readerAnswerSchema = z.object({ readerId: readerIdSchema, state: readerStateSchema.nullable() }).strict();

export const readerPresenceSchema = readerStateSchema.omit({ idleMs: true }).extend({ readerId: readerIdSchema, updatedAt: z.number().int() });

export const readerOutcomeSchema = z.object({ outcome: readerCommandOutcomeSchema }).strict();

export const readerCommandSchema = z.discriminatedUnion('type', [
  z.object({
    id: messageIdSchema,
    type: z.literal('goto'),
    documentId: documentIdSchema,
    readerType: z.enum(['pdf', 'epub', 'html']),
    segmentKey: segmentKeySchema.nullable(),
    page: z.number().int().min(1).nullable(),
  }).strict(),
  // documentId is the shared document the reader must still be showing.
  z.object({ id: messageIdSchema, type: z.literal('play'), documentId: documentIdSchema }).strict(),
  z.object({ id: messageIdSchema, type: z.literal('pause'), documentId: documentIdSchema }).strict(),
]);

/** Asks every open page of the user whether to share their reader with an app. */
export const readerApprovalRequestSchema = z.object({ id: messageIdSchema, appName: z.string().min(1).max(200) }).strict();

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

export type ReaderAnswer = z.infer<typeof readerAnswerSchema>;
export type ReaderCommandOutcome = z.infer<typeof readerCommandOutcomeSchema>;
export type ReaderPresence = z.infer<typeof readerPresenceSchema>;
export type ReaderCommand = z.infer<typeof readerCommandSchema>;
export type ReaderCommandResult = z.infer<typeof readerCommandResultSchema>;
export type ReaderApprovalRequest = z.infer<typeof readerApprovalRequestSchema>;
export type ReaderApprovalResult = z.infer<typeof readerApprovalResultSchema>;

const readerQuerySchema = z.object({ id: messageIdSchema }).strict();
export type ReaderQuery = z.infer<typeof readerQuerySchema>;

export type ReaderStreamHandlers = {
  onQuery: (query: ReaderQuery) => Promise<boolean>;
  onCommand: (command: ReaderCommand) => Promise<boolean>;
  onApproval: (request: ReaderApprovalRequest) => Promise<boolean>;
  onAnswered: () => void;
};

export class ReaderNotOpenError extends Error {
  constructor() {
    super('No reader is open and sharing.');
  }
}

function commandSubject(userKey: string, readerId: string): string {
  return `openreader.reader.${userKey}.${readerId}.commands`;
}

/** Every open tab of the user; each replies on the query's own answer subject. */
function querySubject(userKey: string): string {
  return `openreader.reader.${userKey}.queries`;
}

function answerSubject(userKey: string, queryId: string): string {
  return `openreader.reader.${userKey}.answers.${queryId}`;
}

function outcomeSubject(userKey: string, commandId: string): string {
  return `openreader.reader.${userKey}.outcomes.${commandId}`;
}

/** Every page of the user, not one view: each shows the question, and any may answer. */
function approvalSubject(userKey: string): string {
  return `openreader.reader.${userKey}.approvals`;
}

function answeredSubject(userKey: string): string {
  return `openreader.reader.${userKey}.answered`;
}

function changedSubject(userKey: string): string {
  return `openreader.reader.${userKey}.changed`;
}

function isUndelivered(error: unknown): boolean {
  return error instanceof NoRespondersError || error instanceof TimeoutError || error instanceof RequestError;
}

function parseMessage<T>(schema: z.ZodType<T>, message: { json: () => unknown }): T | null {
  try {
    const parsed = schema.safeParse(message.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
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

type SharingAnswer = { readerId: string; state: NonNullable<ReaderAnswer['state']> };

/** The tab the user is looking at or playing in, else the one they left last; playing settles a tie. */
function mostRecent(answers: Iterable<ReaderAnswer>): SharingAnswer | null {
  let best: SharingAnswer | null = null;
  for (const { readerId, state } of answers) {
    if (!state) continue;
    const closer = !best || state.idleMs < best.state.idleMs
      || (state.idleMs === best.state.idleMs && state.playback === 'playing' && best.state.playback !== 'playing');
    if (closer) best = { readerId, state };
  }
  return best;
}

export function createReaderPresenceStore(input: {
  connection: () => Promise<NatsConnection>;
  now?: () => number;
}) {
  const now = input.now ?? Date.now;
  const { connection } = input;

  return {
    /**
     * Asks every open tab of the user what it shows and returns the most
     * recently used one that shares. Each tab's stream acknowledges the
     * question, so this ends once every tab that got it has answered.
     */
    async read(userKey: string): Promise<ReaderPresence | null> {
      const nc = await connection();
      const id = randomBytes(12).toString('base64url');
      const answers = new Map<string, ReaderAnswer>();
      let received = 0;
      let settled = false;
      let finish!: () => void;
      let fail!: (error: Error) => void;
      const finished = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
      const check = () => { if (settled && answers.size >= received) finish(); };
      let settle: ReturnType<typeof setTimeout> | undefined;

      const receiptSubject = `${answerSubject(userKey, id)}.received`;
      const receipts = nc.subscribe(receiptSubject, {
        callback: (error, message) => {
          if (error) return fail(error);
          // NATS answers at once that no tab is open.
          if (message.headers?.code === 503) return finish();
          if (message.string() !== 'ok') return;
          received += 1;
          settle ??= setTimeout(() => {
            settled = true;
            check();
          }, QUERY_SETTLE_MS);
        },
      });
      const incoming = nc.subscribe(answerSubject(userKey, id), {
        callback: (error, message) => {
          if (error) return fail(error);
          const answer = parseMessage(readerAnswerSchema, message);
          if (!answer) return;
          answers.set(answer.readerId, answer);
          check();
        },
      });
      const deadline = setTimeout(finish, QUERY_TIMEOUT_MS);
      try {
        // Same connection, so NATS has the subscriptions first. No flush: it would not obey the deadline.
        nc.publish(querySubject(userKey), JSON.stringify({ id }), { reply: receiptSubject });
        await finished;
      } finally {
        clearTimeout(deadline);
        clearTimeout(settle);
        receipts.unsubscribe();
        incoming.unsubscribe();
      }
      const best = mostRecent(answers.values());
      if (!best) return null;
      return readerPresenceSchema.strip().parse({ ...best.state, readerId: best.readerId, updatedAt: now() });
    },

    /** Payload-free invalidation. No document or playback state is persisted. */
    async changed(userKey: string): Promise<void> {
      const nc = await connection();
      nc.publish(changedSubject(userKey), '');
      await nc.flush();
    },

    async watchChanges(userKey: string, onChanged: () => void) {
      const nc = await connection();
      const feed = nc.subscribe(changedSubject(userKey));
      try {
        await nc.flush();
        if (feed.isClosed()) throw new Error('NATS refused reader changes');
      } catch (error) {
        feed.unsubscribe();
        throw error;
      }
      void (async () => {
        for await (const _ of feed) onChanged();
      })().catch(() => feed.unsubscribe());
      return { unsubscribe: () => feed.unsubscribe(), closed: feed.closed };
    },

    /** One tab's answer to a question, wherever the worker that asked runs. */
    async answer(userKey: string, queryId: string, answer: ReaderAnswer): Promise<void> {
      const nc = await connection();
      nc.publish(answerSubject(userKey, queryId), JSON.stringify(answer));
      await nc.flush();
    },

    /** What a tab did with a command. */
    async outcome(userKey: string, commandId: string, outcome: ReaderCommandOutcome): Promise<void> {
      const nc = await connection();
      nc.publish(outcomeSubject(userKey, commandId), JSON.stringify({ outcome }));
      await nc.flush();
    },

    /**
     * One page's feed: questions and commands for this view, plus the user's
     * sharing question and its answer. Questions and commands use a queue group
     * per view, so a reconnecting view overlaps its old stream without getting
     * one twice.
     */
    async subscribe(userKey: string, readerId: string, handlers: ReaderStreamHandlers): Promise<{ unsubscribe: () => void; closed: Promise<unknown> }> {
      const nc = await connection();
      const queries = nc.subscribe(querySubject(userKey), { queue: `reader-${readerId}` });
      const commands = nc.subscribe(commandSubject(userKey, readerId), { queue: 'reader' });
      const approvals = nc.subscribe(approvalSubject(userKey));
      const answered = nc.subscribe(answeredSubject(userKey));
      serve(queries, async (data) => {
        const parsed = readerQuerySchema.safeParse(data);
        return parsed.success && handlers.onQuery(parsed.data);
      }, true);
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
      const all = [queries, commands, approvals, answered];
      const unsubscribe = () => all.forEach(subscription => subscription.unsubscribe());
      try {
        // A stream reported ready is one NATS already routes to. A refused subscription is closed by then.
        await nc.flush();
        if (all.some(subscription => subscription.isClosed())) throw new Error('NATS refused a reader subscription');
      } catch (error) {
        unsubscribe();
        throw error;
      }
      return {
        unsubscribe,
        closed: Promise.race(all.map(subscription => subscription.closed)),
      };
    },

    /** Asks the user's open pages, then waits for an answer from any of them, or from settings. */
    async askApproval(userKey: string, request: ReaderApprovalRequest, timeoutMs = READER_APPROVAL_TIMEOUT_MS): Promise<ReaderApprovalResult> {
      const nc = await connection();
      // Listening starts before the question goes out, so a quick answer is not missed.
      const answered = nc.subscribe(answeredSubject(userKey), { max: 1 });
      try {
        await nc.flush();
        try {
          const reply = await nc.request(approvalSubject(userKey), JSON.stringify(request), { timeout: DELIVERY_TIMEOUT_MS });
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
      const nc = await connection();
      nc.publish(answeredSubject(userKey), '');
      await nc.flush();
    },

    /**
     * Sends a command to one reader view and waits briefly for its outcome. The
     * view checks that it still shows the document the command names.
     */
    async command(userKey: string, readerId: string, command: ReaderCommand): Promise<ReaderCommandResult> {
      const nc = await connection();
      const outcomes = nc.subscribe(outcomeSubject(userKey, command.id), { max: 1 });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await nc.flush();
        try {
          const reply = await nc.request(commandSubject(userKey, readerId), JSON.stringify(command), { timeout: DELIVERY_TIMEOUT_MS });
          if (reply.string() !== 'ok') throw new ReaderNotOpenError();
        } catch (error) {
          if (isUndelivered(error)) throw new ReaderNotOpenError();
          throw error;
        }
        timer = setTimeout(() => outcomes.unsubscribe(), COMMAND_OUTCOME_TIMEOUT_MS);
        for await (const message of outcomes) {
          const reported = parseMessage(readerOutcomeSchema, message);
          if (reported) return { readerId, outcome: reported.outcome };
        }
        return { readerId, outcome: 'sent' };
      } finally {
        clearTimeout(timer);
        outcomes.unsubscribe();
      }
    },
  };
}

export type ReaderPresenceStore = ReturnType<typeof createReaderPresenceStore>;
