import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ fetchExternal: vi.fn(), warn: vi.fn() }));
vi.mock('@/lib/server/external-fetch', () => ({ fetchExternal: state.fetchExternal }));
vi.mock('@/lib/server/logger', () => ({ serverLogger: { warn: state.warn } }));

import { fetchUrlSource } from '@/lib/server/documents/web-loader';

function reply(contentType: string, body: string | Buffer, extra: { finalUrl?: string; contentDisposition?: string } = {}) {
  state.fetchExternal.mockResolvedValueOnce({
    body: Buffer.isBuffer(body) ? body : Buffer.from(body),
    contentType,
    contentDisposition: extra.contentDisposition ?? null,
    finalUrl: extra.finalUrl ?? 'https://example.test/files/paper.pdf',
  });
}

const ARTICLE = '<html lang="en"><head><title>Essay</title></head><body><article><h1>Essay</h1><p>'
  + 'A paragraph long enough for Readability to treat it as the article body. '.repeat(8) + '</p></article></body></html>';

beforeEach(() => {
  state.fetchExternal.mockReset();
  state.warn.mockReset();
});

test('keeps a linked PDF as a file named from the URL, with a limit for files and one for pages', async () => {
  reply('application/pdf', '%PDF-1.7 body');
  const source = await fetchUrlSource('https://example.test/files/paper.pdf', 50 * 1024 * 1024);
  expect(source).toMatchObject({ kind: 'file', name: 'paper.pdf', bytes: Buffer.from('%PDF-1.7 body') });
  const { maxBytes } = state.fetchExternal.mock.calls[0][1];
  expect(maxBytes('application/pdf')).toBe(50 * 1024 * 1024);
  expect(maxBytes('text/html; charset=utf-8')).toBe(2 * 1024 * 1024);
});

test('names a file from Content-Disposition and lets an unlabelled download decide by its name', async () => {
  reply('application/octet-stream', 'PK\u0003\u0004 zip', { contentDisposition: 'attachment; filename="Moby Dick.epub"', finalUrl: 'https://example.test/download?id=1' });
  expect(await fetchUrlSource('https://example.test/download?id=1', 1024)).toMatchObject({ kind: 'file', name: 'Moby Dick.epub' });
  reply('text/plain', '# Notes', { finalUrl: 'https://example.test/README.md' });
  expect(await fetchUrlSource('https://example.test/README.md', 1024)).toMatchObject({ kind: 'file', name: 'README.md' });
  reply('application/octet-stream', 'data', { finalUrl: 'https://example.test/blob' });
  await expect(fetchUrlSource('https://example.test/blob', 1024)).rejects.toThrow('did not say what kind of file');
});

test('refuses a file whose bytes are not what the server said', async () => {
  reply('application/pdf', '<html>login</html>');
  await expect(fetchUrlSource('https://example.test/files/paper.pdf', 1024)).rejects.toThrow('valid PDF');
});

test('converts a web page to Markdown', async () => {
  reply('text/html; charset=utf-8', '<html lang="en"><head><title>Essay</title></head><body><article><h1>Essay</h1><p>'
    + 'A paragraph long enough for Readability to treat it as the article body. '.repeat(8) + '</p></article></body></html>',
  { finalUrl: 'https://example.test/essay' });
  const source = await fetchUrlSource('https://example.test/essay', 1024);
  expect(source).toMatchObject({ kind: 'page', title: 'Essay', language: 'en' });
  expect(source.kind === 'page' && source.content).toContain('A paragraph long enough');
});

describe('Context.dev page reader', () => {
  const KEY = 'test-context-dev-key';
  const providerFetch = vi.fn();
  const scraped = (overrides: Record<string, unknown> = {}) => ({
    markdown: { success: true, data: '# Provider Essay\n\nClean body.\n' },
    metadata: { title: '  Provider Essay ', author: 'Ada Lovelace', language: 'en-US' },
    ...overrides,
  });
  const respond = (body: unknown, status = 200) =>
    providerFetch.mockResolvedValueOnce(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  const expectLocalParse = (source: Awaited<ReturnType<typeof fetchUrlSource>>) => {
    expect(source).toMatchObject({ kind: 'page', title: 'Essay', language: 'en' });
    expect(source.kind === 'page' && source.content).toContain('A paragraph long enough');
  };

  beforeEach(() => {
    providerFetch.mockReset();
    vi.stubGlobal('fetch', providerFetch);
    vi.stubEnv('CONTEXT_DEV_API_KEY', KEY);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  test('without a key, a page is parsed locally and nothing is sent to the provider', async () => {
    vi.stubEnv('CONTEXT_DEV_API_KEY', '');
    reply('text/html', ARTICLE, { finalUrl: 'https://example.test/essay' });
    expectLocalParse(await fetchUrlSource('https://example.test/essay', 1024));
    expect(providerFetch).not.toHaveBeenCalled();
  });

  test('requests illustrated Markdown with only the final URL, without its fragment', async () => {
    reply('text/html; charset=utf-8', ARTICLE, { finalUrl: 'https://example.test/articles/essay#part-2' });
    const content = '# Provider Essay\n\nClean body.\n\n![Illustration](https://example.test/figure.png)';
    respond(scraped({ markdown: { success: true, data: content } }));
    const source = await fetchUrlSource('https://example.test/e', 1024);
    expect(source).toEqual({ kind: 'page', title: 'Provider Essay', content, author: 'Ada Lovelace', language: 'en-US' });

    expect(providerFetch).toHaveBeenCalledTimes(1);
    const [endpoint, init] = providerFetch.mock.calls[0];
    expect(endpoint).toBe('https://api.context.dev/v1/web/scrape');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(init.headers).sort()).toEqual(['Accept', 'Authorization', 'Content-Type']);
    expect(init.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(init.body)).toEqual({
      url: 'https://example.test/articles/essay',
      formats: { markdown: true },
      markdownParams: { includeImages: true },
      sharedParams: { mainContentOnly: true },
      timeoutOpts: { milliseconds: 6000, behavior: 'fail' },
    });
  });

  test('fills metadata the provider lacks from the direct page, keeping the provider Markdown', async () => {
    reply('text/html', ARTICLE, { finalUrl: 'https://example.test/essay' });
    respond(scraped({ metadata: { title: '   ', author: 'admin', language: 'und' } }));
    expect(await fetchUrlSource('https://example.test/essay', 1024))
      .toMatchObject({ kind: 'page', title: 'Essay', language: 'en', content: '# Provider Essay\n\nClean body.' });
  });

  test('uses the document title and language when the direct HTML has no article body', async () => {
    const url = 'https://example.test/essay';
    reply('text/html', '<html lang="fr-CA"><head><title>Illustrated essay</title></head><body><div id="app"></div></body></html>', { finalUrl: url });
    respond(scraped({ metadata: {} }));
    expect(await fetchUrlSource(url, 1024)).toEqual({
      kind: 'page', title: 'Illustrated essay', language: 'fr-CA', author: null, content: '# Provider Essay\n\nClean body.',
    });
  });

  test.each([
    ['an error status', () => respond({ error: 'quota' }, 402)],
    ['a network failure', () => providerFetch.mockRejectedValueOnce(new TypeError('fetch failed'))],
    ['invalid JSON', () => respond('{not json')],
    ['an unsuccessful scrape', () => respond(scraped({ markdown: { success: false, data: '# Partial' } }))],
    ['a missing markdown result', () => respond({ metadata: { title: 'Essay' } })],
    ['blank markdown', () => respond(scraped({ markdown: { success: true, data: '  \n ' } }))],
    ['a partial result', () => respond(scraped({ metadata: { title: 'Essay', isPartial: true } }))],
    ['a non-web result type', () => respond(scraped({ metadata: { title: 'Essay', contentType: 'application/pdf' } }))],
    ['markdown over the page text limit', () => respond(scraped({ markdown: { success: true, data: 'a'.repeat(2 * 1024 * 1024 + 1) } }))],
    ['a response body over the byte cap', () => respond(scraped({ padding: 'a'.repeat(5 * 1024 * 1024) }))],
  ])('falls back to the local parser on %s, logging neither key nor URL', async (_case, arrange) => {
    reply('text/html', ARTICLE, { finalUrl: 'https://example.test/private-essay' });
    arrange();
    expectLocalParse(await fetchUrlSource('https://example.test/private-essay', 1024));
    expect(providerFetch).toHaveBeenCalledTimes(1);
    expect(state.warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(state.warn.mock.calls);
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain('private-essay');
  });

  test('never offers a linked file or a failed direct fetch to the provider', async () => {
    reply('application/pdf', '%PDF-1.7 body');
    expect(await fetchUrlSource('https://example.test/files/paper.pdf', 1024))
      .toEqual({ kind: 'file', bytes: Buffer.from('%PDF-1.7 body'), name: 'paper.pdf' });
    reply('text/markdown', '# Notes', { finalUrl: 'https://example.test/notes.md' });
    expect(await fetchUrlSource('https://example.test/notes.md', 1024)).toMatchObject({ kind: 'file', name: 'notes.md' });
    state.fetchExternal.mockRejectedValueOnce(new Error('Failed to fetch the link (status 403)'));
    await expect(fetchUrlSource('https://example.test/blocked', 1024)).rejects.toThrow('status 403');
    expect(providerFetch).not.toHaveBeenCalled();
  });

  test.each([
    ['credentials in the submitted URL', 'https://reader:secret@example.test/essay', 'https://example.test/essay'],
    ['credentials in the final URL', 'https://example.test/essay', 'https://reader:secret@example.test/essay'],
    ['a query in the submitted URL', 'https://example.test/essay?token=abc', 'https://example.test/essay'],
    ['a query in the final URL', 'https://example.test/essay', 'https://example.test/essay?session=abc'],
  ])('keeps a page with %s local', async (_case, submitted, finalUrl) => {
    reply('text/html', ARTICLE, { finalUrl });
    expectLocalParse(await fetchUrlSource(submitted, 1024));
    expect(providerFetch).not.toHaveBeenCalled();
    expect(state.warn).not.toHaveBeenCalled();
  });
});
