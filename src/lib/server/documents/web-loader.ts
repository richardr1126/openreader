import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { fetchExternal } from '@/lib/server/external-fetch';
import { normalizeAuthor, normalizeLanguage } from '@/lib/server/documents/import-metadata';
import { serverLogger } from '@/lib/server/logger';

const PAGE_MAX_BYTES = 2 * 1024 * 1024;
// Long enough for a large PDF; a web page normally answers in well under it.
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

const CONTEXT_DEV_SCRAPE_URL = 'https://api.context.dev/v1/web/scrape';
// One deadline for the whole provider exchange, a little over its own 6 s scrape budget.
const CONTEXT_DEV_TIMEOUT_MS = 7_000;
// Room for 2 MB of Markdown after JSON escaping, plus metadata.
const CONTEXT_DEV_MAX_JSON_BYTES = 2 * PAGE_MAX_BYTES;

/** File types a link may return as-is, by extension, with the content types that name them. */
const FILE_TYPES: { extension: string; contentTypes: string[]; magic?: string }[] = [
  { extension: 'pdf', contentTypes: ['application/pdf', 'application/x-pdf'], magic: '%PDF-' },
  { extension: 'epub', contentTypes: ['application/epub+zip'], magic: 'PK' },
  { extension: 'docx', contentTypes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'], magic: 'PK' },
  { extension: 'md', contentTypes: ['text/markdown', 'text/x-markdown'] },
  { extension: 'txt', contentTypes: ['text/plain'] },
];
/** Servers that do not say what a file is; its name decides. */
const GENERIC_TYPES = ['application/octet-stream', 'binary/octet-stream', 'application/x-download', 'application/force-download'];
const NAMED_EXTENSIONS: Record<string, string> = { pdf: 'pdf', epub: 'epub', docx: 'docx', md: 'md', markdown: 'md', mdown: 'md', mkd: 'md', txt: 'txt' };

const mediaType = (contentType: string) => contentType.split(';')[0].trim().toLowerCase();
const isPage = (type: string) => type === 'text/html' || type === 'application/xhtml+xml';

type Page = { title: string; content: string; author: string | null; language: string | null };

export type UrlSource =
  | ({ kind: 'page' } & Page)
  | { kind: 'file'; bytes: Buffer; name: string };

/** The file name a response offers: Content-Disposition first, then the last part of its URL. */
function offeredName(contentDisposition: string | null, finalUrl: string): string {
  const encoded = contentDisposition?.match(/filename\*\s*=\s*(?:UTF-8|utf-8)?''([^;]+)/)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded.trim().replace(/^"|"$/g, '')); } catch { /* fall through */ }
  }
  const plain = contentDisposition?.match(/filename\s*=\s*"?([^";]+)"?/)?.[1];
  if (plain?.trim()) return plain.trim();
  try {
    const last = new URL(finalUrl).pathname.split('/').filter(Boolean).at(-1);
    return last ? decodeURIComponent(last) : '';
  } catch {
    return '';
  }
}

function extensionOf(name: string): string | undefined {
  const match = name.toLowerCase().match(/\.([a-z0-9]+)$/);
  return match ? NAMED_EXTENSIONS[match[1]] : undefined;
}

/** What kind of document a response is, or null for a web page. */
function fileExtension(type: string, name: string): string | null {
  if (isPage(type)) return null;
  const named = extensionOf(name);
  if (GENERIC_TYPES.includes(type)) {
    if (named) return named;
    throw new Error('The link did not say what kind of file it is. Link to a web page, PDF, EPUB, DOCX, Markdown or text file.');
  }
  // A plain-text server often sends Markdown as text/plain.
  if (type === 'text/plain' && named === 'md') return 'md';
  const known = FILE_TYPES.find(file => file.contentTypes.includes(type));
  if (!known) throw new Error('Unsupported content type. Link to a web page, PDF, EPUB, DOCX, Markdown or text file.');
  return known.extension;
}

function acceptsContentType(contentType: string): boolean {
  const type = mediaType(contentType);
  return isPage(type) || GENERIC_TYPES.includes(type) || FILE_TYPES.some(file => file.contentTypes.includes(type));
}

/** The stored name: the offered (or requested) name, with the extension of what the link returned. */
function fileName(offered: string, extension: string): string {
  const base = offered.replace(/\.(pdf|epub|docx|md|markdown|mdown|mkd|txt|html?)$/i, '').trim();
  return `${base.slice(0, 200) || 'document'}.${extension}`;
}

/**
 * Fetches a link for import. A document file (PDF, EPUB, DOCX, Markdown or
 * text) is kept as it is, up to `maxFileBytes`; a web page becomes Markdown,
 * up to 2 MB of HTML.
 */
export async function fetchUrlSource(urlStr: string, maxFileBytes: number): Promise<UrlSource> {
  // The AntiSSRF agent validates the destination (and every redirect hop) at connection time.
  const response = await fetchExternal(urlStr, {
    maxBytes: contentType => (isPage(mediaType(contentType)) ? PAGE_MAX_BYTES : maxFileBytes),
    timeoutMs: TIMEOUT_MS,
    maxRedirects: MAX_REDIRECTS,
    accept: 'text/html,application/xhtml+xml,application/pdf,application/epub+zip,text/markdown,text/plain;q=0.9,*/*;q=0.8',
    acceptsContentType,
    messages: {
      status: status => `Failed to fetch the link (status ${status})`,
      contentType: 'Unsupported content type. Link to a web page, PDF, EPUB, DOCX, Markdown or text file.',
      tooLarge: 'The linked file is larger than this instance allows. Web pages are limited to 2 MB.',
      tooManyRedirects: 'Too many redirects while fetching the link.',
    },
  });
  const offered = offeredName(response.contentDisposition, response.finalUrl);
  const extension = fileExtension(mediaType(response.contentType), offered);
  if (!extension) return { kind: 'page', ...(await readPage(urlStr, response.finalUrl, response.body)) };
  const magic = FILE_TYPES.find(file => file.extension === extension)?.magic;
  if (magic && !response.body.subarray(0, magic.length).equals(Buffer.from(magic))) {
    throw new Error(`The link did not return a valid ${extension.toUpperCase()} file.`);
  }
  if (response.body.length === 0) throw new Error('The linked file is empty.');
  return { kind: 'file', bytes: response.body, name: fileName(offered, extension) };
}

/**
 * A page already fetched and confirmed as HTML. With `CONTEXT_DEV_API_KEY` set,
 * Context.dev reads it first; any provider failure falls back to the local parser
 * on the bytes in hand. Metadata the provider leaves out is filled from those bytes.
 */
async function readPage(submittedUrl: string, finalUrl: string, body: Buffer): Promise<Page> {
  const apiKey = process.env.CONTEXT_DEV_API_KEY?.trim();
  const providerUrl = apiKey ? contextDevUrl(submittedUrl, finalUrl) : null;
  if (apiKey && providerUrl) {
    let page: Page;
    try {
      page = await readContextDevPage(providerUrl, apiKey);
    } catch (error) {
      // Only a fixed reason or error class: never the key, the target URL or provider text.
      const reason = error instanceof ContextDevUnusable ? error.message : error instanceof Error ? error.name : 'unknown';
      serverLogger.warn({ event: 'documents.webImport.contextDev.fallback', degraded: true, reason }, 'Using the local parser after Context.dev web import failed');
      return parsePage(body, finalUrl);
    }
    return withDirectMetadata(page, body);
  }
  return parsePage(body, finalUrl);
}

/**
 * Fills a title, author or language the provider left out from the direct HTML.
 * Provider values always win; the local pass runs only when something is missing,
 * and if it fails the provider page is kept with the usual fallbacks.
 */
function withDirectMetadata(page: Page, body: Buffer): Page {
  if (page.title && page.author && page.language) return page;
  let direct: PageMetadata | null = null;
  try {
    const { document } = parseHTML(body.toString('utf-8'));
    direct = {
      title: document.title.trim(),
      language: normalizeLanguage(document.documentElement?.getAttribute('lang')),
      author: null,
    };
    const { title, author, language } = readArticle(document);
    direct = { title: title || direct.title, author, language: language ?? direct.language };
  } catch { /* Keep the document metadata and provider Markdown if Readability fails. */ }
  return {
    ...page,
    title: page.title || direct?.title || 'Web Import',
    author: page.author ?? direct?.author ?? null,
    language: page.language ?? direct?.language ?? null,
  };
}

/**
 * The URL Context.dev may fetch, or null to stay local. Credentials and query
 * strings (which often carry access tokens) in the submitted or final URL keep
 * the page local; the fragment never leaves.
 */
function contextDevUrl(submittedUrl: string, finalUrl: string): string | null {
  try {
    const urls = [new URL(submittedUrl), new URL(finalUrl)];
    if (urls.some(url => (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search)) return null;
    urls[1].hash = '';
    return urls[1].href;
  } catch {
    return null;
  }
}

class ContextDevUnusable extends Error {}

async function readContextDevPage(url: string, apiKey: string): Promise<Page> {
  const response = await fetch(CONTEXT_DEV_SCRAPE_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      url,
      formats: { markdown: true },
      markdownParams: { includeImages: true },
      sharedParams: { mainContentOnly: true },
      timeoutOpts: { milliseconds: 6000, behavior: 'fail' },
    }),
    // Covers connect and every body read below.
    signal: AbortSignal.timeout(CONTEXT_DEV_TIMEOUT_MS),
    redirect: 'error',
    cache: 'no-store',
  });
  const reader = response.body?.getReader();
  try {
    if (!response.ok) throw new ContextDevUnusable(`status_${response.status}`);
    if (!reader) throw new ContextDevUnusable('empty_response');
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > CONTEXT_DEV_MAX_JSON_BYTES) throw new ContextDevUnusable('response_too_large');
      chunks.push(value);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ContextDevUnusable('invalid_json'); }
    return contextDevPage(parsed);
  } finally {
    // Releases an unread or abandoned body; a no-op once it has been read to the end.
    reader?.cancel().catch(() => {});
  }
}

const asRecord = (value: unknown) =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);

/**
 * A usable page from a scrape response, judged conservatively. The title is empty
 * when the provider gives none; `readPage` fills it in.
 */
function contextDevPage(body: unknown): Page {
  const root = asRecord(body);
  const markdown = asRecord(root?.markdown);
  // The documented place is top-level `metadata`; the nested one is only read if that is absent.
  const metadata = asRecord(root?.metadata) ?? asRecord(markdown?.metadata);
  if (markdown?.success !== true || typeof markdown.data !== 'string') throw new ContextDevUnusable('no_markdown');
  if ([root, markdown, metadata].some(part => part?.isPartial === true)) throw new ContextDevUnusable('partial');
  const declaredType = [metadata?.contentType, metadata?.mimeType, root?.contentType, root?.mimeType].find(value => typeof value === 'string');
  if (typeof declaredType === 'string' && !isPage(mediaType(declaredType))) throw new ContextDevUnusable('not_html');
  const content = markdown.data.trim();
  if (!content) throw new ContextDevUnusable('empty_markdown');
  if (Buffer.byteLength(content, 'utf8') > PAGE_MAX_BYTES) throw new ContextDevUnusable('markdown_too_large');
  const title = typeof metadata?.title === 'string' ? metadata.title.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  return {
    title,
    content,
    author: normalizeAuthor(metadata?.author),
    language: normalizeLanguage(metadata?.language),
  };
}

type PageMetadata = { title: string; author: string | null; language: string | null };

/**
 * Runs Readability over a web page. With `finalUrl`, relative links and images
 * are first resolved against it, which only matters for the article HTML.
 */
function readArticle(document: ReturnType<typeof parseHTML>['document'], finalUrl?: string): PageMetadata & { html: string } {
  if (finalUrl) {
    // Resolve relative URLs against the final (post-redirect) location so links
    // and images point at the page we actually fetched.
    const resolveUrl = (relativeUrl: string) => {
      try {
        return new URL(relativeUrl, finalUrl).href;
      } catch {
        return relativeUrl;
      }
    };

    const images = document.querySelectorAll('img');
    for (const img of images) {
      const src = img.getAttribute('src');
      if (src) {
        img.setAttribute('src', resolveUrl(src));
      }
    }

    const links = document.querySelectorAll('a');
    for (const link of links) {
      const href = link.getAttribute('href');
      if (href) {
        link.setAttribute('href', resolveUrl(href));
      }
    }
  }

  // Read before Readability, which rewrites the document in place.
  const declaredLanguage = document.documentElement?.getAttribute('lang') ?? null;

  // Readability extracts the core article text.
  const reader = new Readability(document as unknown as Document);
  const article = reader.parse();

  if (!article || !article.content) {
    throw new Error('Could not extract meaningful article content from this webpage.');
  }

  return {
    html: article.content,
    title: article.title?.trim() ?? '',
    author: normalizeAuthor(article.byline),
    language: normalizeLanguage(article.lang) ?? normalizeLanguage(declaredLanguage),
  };
}

/** Extracts readable content from a web page and converts it to Markdown. */
function parsePage(body: Buffer, finalUrl: string): Page {
  const { document } = parseHTML(body.toString('utf-8'));
  const article = readArticle(document, finalUrl);

  // Convert the clean HTML to Markdown.
  const turndownService = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
  });

  const markdown = turndownService.turndown(article.html);
  if (!markdown.trim()) {
    throw new Error('Extracted content is empty.');
  }

  return {
    title: article.title || 'Web Import',
    content: markdown,
    author: article.author,
    language: article.language,
  };
}
