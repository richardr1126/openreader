import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { db } from '@openreader/database';
import { foldLibraryText } from '@openreader/database/library-text';
import { documents, userDocumentProgress } from '@openreader/database/schema';
import type { ApiPrincipal } from '@/lib/server/api/principal';
import { ApiRequestError } from '@/lib/server/api/responses';
import { DOCUMENT_SORT_FIELDS, DOCUMENT_TYPES, type DocumentListPage, type DocumentListSummary, type DocumentSortField } from '@/types/document-list-api';
import { toBaseDocument, type StoredDocumentRow } from './document-row';
import { documentId } from './resources';

const pattern = (value: string) => `%${value.replace(/[!%_]/g, '!$&')}%`;
const invalidCursor = () => new ApiRequestError(400, 'REQUEST_INVALID', 'Invalid cursor for this document query.');

// Use the same Unicode mark category as foldLibraryText without requiring unaccent.
let unicodeMarks: string | undefined;
function librarySearchMarks() {
  if (unicodeMarks !== undefined) return unicodeMarks;
  const mark = /\p{M}/u;
  const characters: string[] = [];
  for (let code = 0; code <= 0x10ffff; code++) {
    const character = String.fromCodePoint(code);
    if (mark.test(character)) characters.push(character);
  }
  return unicodeMarks = characters.join('');
}

function foldedText(value: SQL) {
  return process.env.POSTGRES_URL
    ? sql`lower(translate(normalize(${value}, NFD), ${librarySearchMarks()}, ''))`
    : sql`openreader_fold(${value})`;
}

function naturalKey(value: SQL) {
  if (!process.env.POSTGRES_URL) return sql<string>`openreader_natural_key(${value})`;
  return sql<string>`(coalesce((select string_agg(
      case when part[1] ~ '^[0-9]' then
        lpad(length(coalesce(nullif(ltrim(part[1], '0'), ''), '0'))::text, 4, '0') ||
        coalesce(nullif(ltrim(part[1], '0'), ''), '0')
      else part[1] end, '' order by n)
    from regexp_matches(${foldedText(value)}, '[0-9]+|[^0-9]+', 'g') with ordinality as parts(part, n)), '') collate "C")`;
}

type OrderedCursor = { id: string; value: number | string; name: string; missing: number };

function parseCursor(cursor: string, signature: string, textual: boolean): OrderedCursor {
  if (cursor.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalidCursor();
  try {
    const tuple = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (!Array.isArray(tuple) || tuple.length !== 5 || tuple[0] !== signature ||
      typeof tuple[1] !== 'string' || (textual ? typeof tuple[2] !== 'string' : !Number.isSafeInteger(tuple[2])) ||
      typeof tuple[3] !== 'string' || (tuple[4] !== 0 && tuple[4] !== 1)) throw invalidCursor();
    return { id: documentId(tuple[1]), value: tuple[2], name: tuple[3], missing: tuple[4] };
  } catch {
    throw invalidCursor();
  }
}

export async function listDocumentResources(principal: ApiPrincipal, query: URLSearchParams): Promise<DocumentListPage> {
  const limit = Number(query.get('limit') ?? 100);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ApiRequestError(400, 'REQUEST_INVALID', 'limit must be between 1 and 200.');
  const cursor = query.get('cursor');
  const ids = query.has('ids') ? query.get('ids')!.split(',').map(documentId) : null;
  if (ids && ids.length > 200) throw new ApiRequestError(400, 'REQUEST_INVALID', 'At most 200 document IDs are allowed.');
  const q = query.get('q')?.trim() ?? '';
  if (q.length > 512) throw new ApiRequestError(400, 'REQUEST_INVALID', 'Search is too long.');
  const sort = (query.get('sort') ?? 'id') as DocumentSortField;
  const direction = query.get('direction') ?? (sort === 'added' || sort === 'opened' ? 'desc' : 'asc');
  const types = query.get('type')?.split(',') as (typeof DOCUMENT_TYPES)[number][] | undefined;
  const status = query.get('status') ?? 'any';
  const search = query.get('search') ?? 'filename';
  const openedOnly = query.get('openedOnly') ?? 'false';
  const summary = query.get('summary') ?? 'false';
  if (!DOCUMENT_SORT_FIELDS.includes(sort) || !['asc', 'desc'].includes(direction) ||
      types?.some(type => !DOCUMENT_TYPES.includes(type)) || !['any', 'reading', 'unread'].includes(status) ||
      !['filename', 'library'].includes(search) || !['true', 'false'].includes(openedOnly) || !['true', 'false'].includes(summary)) {
    throw new ApiRequestError(400, 'REQUEST_INVALID', 'Invalid document sort or filter.');
  }
  const owner = eq(documents.userId, principal.userId);
  const progressJoin = and(eq(userDocumentProgress.userId, documents.userId), eq(userDocumentProgress.documentId, documents.id));
  const folder = query.get('folderId');
  const words = q && search === 'library' ? foldLibraryText(q).split(/\s+/).filter(Boolean) : [];
  const haystack = foldedText(sql`${documents.name} || ' ' || coalesce(${documents.author}, '')`);
  const conditions = [owner,
    ...(ids ? [inArray(documents.id, ids)] : []),
    ...(types ? [inArray(documents.type, types)] : []),
    ...(q && search === 'filename' ? [sql`lower(${documents.name}) like ${pattern(q.toLowerCase())} escape '!'`] : []),
    ...words.map(word => sql`${haystack} like ${pattern(word)} escape '!'`),
    ...(status !== 'any' ? [status === 'reading' ? isNotNull(userDocumentProgress.documentId) : isNull(userDocumentProgress.documentId)] : []),
    ...(openedOnly === 'true' ? [gt(documents.recentlyOpenedAt, 0)] : []),
    ...(folder !== null ? [folder ? eq(documents.folderId, folder) : isNull(documents.folderId)] : []),
  ];
  const order = direction === 'asc' ? asc : desc;
  const after = direction === 'asc' ? gt : lt;
  const nameKey = naturalKey(sql`${documents.name}`);
  const author = sql`trim(coalesce(${documents.author}, ''))`;
  const opened = sql`case when ${documents.recentlyOpenedAt} > 0 then ${documents.recentlyOpenedAt} else 0 end`;
  const missing = sql<number>`case when ${sort === 'author' ? sql`${author} = ''` : sort === 'opened' ? sql`(${opened}) = 0` : sql`false`} then 1 else 0 end`.mapWith(Number);
  const numeric = (value: SQL) => sql<number>`${value}`.mapWith(Number);
  const values = {
    id: sql<string>`${documents.id}`,
    name: nameKey,
    author: naturalKey(author),
    type: sql<string>`${documents.type}`,
    size: numeric(sql`${documents.size}`),
    date: numeric(sql`${documents.lastModified}`),
    opened: numeric(opened),
    added: numeric(sql`coalesce(${documents.createdAt}, 0)`),
  };
  const primary: SQL = values[sort];
  const signature = sort === 'id' ? '' : createHash('sha256')
    .update(JSON.stringify([sort, direction, types, status, search, q, openedOnly, folder, ids]))
    .digest('base64url').slice(0, 16);
  let continuation: SQL | undefined;
  if (cursor) {
    if (sort === 'id') continuation = after(documents.id, documentId(cursor));
    else {
      const last = parseCursor(cursor, signature, sort === 'name' || sort === 'author' || sort === 'type');
      continuation = or(gt(missing, last.missing), and(eq(missing, last.missing), or(
        after(primary, last.value),
        and(eq(primary, last.value), or(gt(nameKey, last.name), and(eq(nameKey, last.name), gt(documents.id, last.id)))),
      )));
    }
  }
  const rows = await db.select({
    id: documents.id, name: documents.name, type: documents.type, size: documents.size,
    lastModified: documents.lastModified, folderId: documents.folderId, recentlyOpenedAt: documents.recentlyOpenedAt,
    author: documents.author, language: documents.language,
    progress: userDocumentProgress.progress, progressUpdatedAt: userDocumentProgress.updatedAt,
    hasProgress: userDocumentProgress.documentId,
    ...(sort === 'id' ? {} : { sortValue: primary, sortName: nameKey, sortMissing: missing }),
  }).from(documents).leftJoin(userDocumentProgress, progressJoin)
    .where(and(...conditions, continuation))
    .orderBy(...(sort === 'id' ? [order(documents.id)] : [asc(missing), order(primary), asc(nameKey), asc(documents.id)]))
    .limit(limit + 1) as Array<StoredDocumentRow & { progress: number | null; progressUpdatedAt: number | null;
      hasProgress: string | null; sortValue: string | number; sortName: string; sortMissing: number }>;
  const page = rows.slice(0, limit);
  const last = page.at(-1)!;
  let metadata: DocumentListSummary | undefined;
  if (summary === 'true') {
    const [[totals], grouped] = await Promise.all([
      db.select({ total: sql<number>`count(*)`.mapWith(Number), bytes: sql<number>`coalesce(sum(${documents.size}), 0)`.mapWith(Number) })
        .from(documents).leftJoin(userDocumentProgress, progressJoin).where(and(...conditions)) as Promise<Array<{ total: number; bytes: number }>>,
      db.select({ type: documents.type, folder: documents.folderId, count: sql<number>`count(*)`.mapWith(Number) })
        .from(documents).where(owner).groupBy(documents.type, documents.folderId) as Promise<Array<{ type: string; folder: string | null; count: number }>>,
    ]);
    const byType: Record<string, number> = Object.create(null);
    const byFolder: Record<string, number> = Object.create(null);
    for (const row of grouped) {
      byType[row.type] = (byType[row.type] ?? 0) + row.count;
      if (row.folder !== null) byFolder[row.folder] = (byFolder[row.folder] ?? 0) + row.count;
    }
    metadata = { ...totals, byType, byFolder };
  }
  return {
    data: page.map(row => toBaseDocument(row, row.hasProgress ? { progress: row.progress, updatedAt: row.progressUpdatedAt } : null)),
    nextCursor: rows.length <= limit ? null : sort === 'id' ? last.id
      : Buffer.from(JSON.stringify([signature, last.id, last.sortValue, last.sortName, last.sortMissing])).toString('base64url'),
    ...(sort === 'id' ? {} : { sort }),
    ...(metadata ? { summary: metadata } : {}),
  };
}
