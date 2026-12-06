import { createHmac, timingSafeEqual } from 'node:crypto';

export type TtsPlaybackTokenPayload = {
  sessionId: string;
  userId: string;
  storageUserId: string;
  documentId: string;
  exp: number;
};

function base64UrlEncode(value: string | Buffer): string {
  return Buffer.from(value)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(value: string): Buffer {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(`${normalized}${padding}`, 'base64');
}

function sign(data: string, secret: string): string {
  return base64UrlEncode(createHmac('sha256', secret).update(data).digest());
}

/** Splits a token and checks its signature over `signed(body)`; the payload is returned unparsed. */
function verifiedBody(token: string, secret: string, signed: (body: string) => string): unknown {
  const normalizedSecret = secret.trim();
  if (!normalizedSecret) throw new Error('TTS playback token secret is required');
  const [body, signature, extra] = token.trim().split('.');
  if (!body || !signature || extra !== undefined) throw new Error('Invalid playback token');
  const expected = sign(signed(body), normalizedSecret);
  const actualBytes = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
    throw new Error('Invalid playback token signature');
  }
  return JSON.parse(base64UrlDecode(body).toString('utf8')) as unknown;
}

function isPayload(value: unknown): value is TtsPlaybackTokenPayload {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.sessionId === 'string'
    && typeof rec.userId === 'string'
    && typeof rec.storageUserId === 'string'
    && typeof rec.documentId === 'string'
    && Number.isFinite(Number(rec.exp));
}

export function createTtsPlaybackToken(payload: TtsPlaybackTokenPayload, secret: string): string {
  const normalizedSecret = secret.trim();
  if (!normalizedSecret) throw new Error('TTS playback token secret is required');
  const body = base64UrlEncode(JSON.stringify({
    sessionId: payload.sessionId,
    userId: payload.userId,
    storageUserId: payload.storageUserId,
    documentId: payload.documentId,
    exp: Math.floor(payload.exp),
  }));
  return `${body}.${sign(body, normalizedSecret)}`;
}

export function verifyTtsPlaybackToken(
  token: string,
  secret: string,
  options?: { nowMs?: number },
): TtsPlaybackTokenPayload {
  const parsed = verifiedBody(token, secret, (body) => body);
  if (!isPayload(parsed)) throw new Error('Invalid playback token payload');
  const exp = Math.floor(Number(parsed.exp));
  if (exp <= (options?.nowMs ?? Date.now())) throw new Error('Playback token expired');
  return {
    sessionId: parsed.sessionId,
    userId: parsed.userId,
    storageUserId: parsed.storageUserId,
    documentId: parsed.documentId,
    exp,
  };
}

/**
 * Lets one reader tab open its command stream on the worker. Signed with the
 * playback secret, but over a different message, so neither token passes as
 * the other.
 */
export type ReaderCommandsTokenPayload = {
  userKey: string;
  readerId: string;
  exp: number;
};

const readerCommandsMessage = (body: string) => `reader-commands.${body}`;

export function createReaderCommandsToken(payload: ReaderCommandsTokenPayload, secret: string): string {
  const normalizedSecret = secret.trim();
  if (!normalizedSecret) throw new Error('TTS playback token secret is required');
  const body = base64UrlEncode(JSON.stringify({
    userKey: payload.userKey,
    readerId: payload.readerId,
    exp: Math.floor(payload.exp),
  }));
  return `${body}.${sign(readerCommandsMessage(body), normalizedSecret)}`;
}

export function verifyReaderCommandsToken(
  token: string,
  secret: string,
  options?: { nowMs?: number },
): ReaderCommandsTokenPayload {
  const parsed = verifiedBody(token, secret, readerCommandsMessage) as Record<string, unknown> | null;
  if (!parsed || typeof parsed.userKey !== 'string' || typeof parsed.readerId !== 'string' || !Number.isFinite(Number(parsed.exp))) {
    throw new Error('Invalid playback token payload');
  }
  const exp = Math.floor(Number(parsed.exp));
  if (exp <= (options?.nowMs ?? Date.now())) throw new Error('Playback token expired');
  return { userKey: parsed.userKey, readerId: parsed.readerId, exp };
}

/** Separate from command and job credentials; no reader ID or document data. */
export type ReaderStateToken = { userKey: string; role: 'publish' | 'observe'; exp: number };
const readerStateMessage = (body: string) => `reader-state.${body}`;

export function createReaderStateToken(payload: ReaderStateToken, secret: string): string {
  const normalizedSecret = secret.trim();
  if (!normalizedSecret) throw new Error('TTS playback token secret is required');
  const body = base64UrlEncode(JSON.stringify(payload));
  return `${body}.${sign(readerStateMessage(body), normalizedSecret)}`;
}

export function verifyReaderStateToken(token: string, secret: string, role: ReaderStateToken['role']): ReaderStateToken {
  const parsed = verifiedBody(token, secret, readerStateMessage) as Record<string, unknown> | null;
  if (!parsed || typeof parsed.userKey !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.userKey)
    || parsed.role !== role || typeof parsed.exp !== 'number' || !Number.isSafeInteger(parsed.exp)
    || parsed.exp <= Date.now()) throw new Error('Invalid reader state token');
  return { userKey: parsed.userKey, role, exp: parsed.exp };
}

/** Read-only access to one operation's worker event stream. */
export type OperationEventsTokenPayload = { opId: string; exp: number; view: 'operation' | 'reader-bootstrap' };

const operationEventsMessage = (body: string) => `operation-events.${body}`;

export function createOperationEventsToken(payload: OperationEventsTokenPayload, secret: string): string {
  const normalizedSecret = secret.trim();
  if (!normalizedSecret) throw new Error('TTS playback token secret is required');
  const body = base64UrlEncode(JSON.stringify({ opId: payload.opId, exp: Math.floor(payload.exp), view: payload.view }));
  return `${body}.${sign(operationEventsMessage(body), normalizedSecret)}`;
}

export function verifyOperationEventsToken(
  token: string,
  secret: string,
  options?: { nowMs?: number },
): OperationEventsTokenPayload {
  const parsed = verifiedBody(token, secret, operationEventsMessage) as Record<string, unknown> | null;
  if (!parsed || typeof parsed.opId !== 'string' || !parsed.opId || typeof parsed.exp !== 'number' || !Number.isSafeInteger(parsed.exp)
    || (parsed.view !== 'operation' && parsed.view !== 'reader-bootstrap')) {
    throw new Error('Invalid operation events token payload');
  }
  if (parsed.exp <= (options?.nowMs ?? Date.now())) throw new Error('Operation events token expired');
  return { opId: parsed.opId, exp: parsed.exp, view: parsed.view };
}
