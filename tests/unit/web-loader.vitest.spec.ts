import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { parseHTML } from 'linkedom';
import { remarkRuby } from '@openreader/tts/ruby-markdown';
import { beforeEach, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ fetchExternal: vi.fn() }));
vi.mock('@openreader/runtime-config/external-fetch', () => ({ fetchExternal: state.fetchExternal }));

import { fetchUrlSource } from '@/lib/server/documents/web-loader';

function reply(contentType: string, body: string | Buffer, extra: { finalUrl?: string; contentDisposition?: string } = {}) {
  state.fetchExternal.mockResolvedValueOnce({
    body: Buffer.isBuffer(body) ? body : Buffer.from(body),
    contentType,
    contentDisposition: extra.contentDisposition ?? null,
    finalUrl: extra.finalUrl ?? 'https://example.test/files/paper.pdf',
  });
}

beforeEach(() => { state.fetchExternal.mockReset(); });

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

test('web articles retain semantic ruby without HTML attributes or active content', async () => {
  reply('text/html; charset=utf-8', '<html lang="ja"><head><title>Essay</title></head><body><article><h1>Essay</h1><p>'
    + 'これは長い日本語の記事の本文です。'.repeat(30)
    + '<ruby data-id="private"><span>身体</span><rt onclick="bad()">からだ</rt></ruby>です。</p></article></body></html>',
  { finalUrl: 'https://example.test/essay' });
  const source = await fetchUrlSource('https://example.test/essay', 1024);
  expect(source.kind === 'page' && source.content).toContain('<ruby>身体<rt>からだ</rt></ruby>');
  expect(source.kind === 'page' && source.content).not.toMatch(/data-id|onclick|bad\(\)/);
});

test('web import avoids raw emphasis delimiters around ruby inside Japanese words', async () => {
  reply('text/html; charset=utf-8', '<html lang="ja"><head><title>Essay</title></head><body><article><h1>Essay</h1><p>'
    + 'これは長い日本語の記事の本文です。'.repeat(30)
    + '日本<strong><ruby>漢字<rt>かんじ</rt></ruby></strong>です。<strong>普通の強調</strong>。'
    + '日本<strong>前<ruby>身体<rt>からだ</rt></ruby></strong>です。'
    + '日本<strong><span><span><ruby>星<rt>ほし</rt></ruby></span></span></strong>です。</p></article></body></html>',
    { finalUrl: 'https://example.test/essay' });
  const source = await fetchUrlSource('https://example.test/essay', 1024);
  expect(source.kind === 'page' && source.content).toContain('日本<ruby>漢字<rt>かんじ</rt></ruby>です。');
  expect(source.kind === 'page' && source.content).toContain('日本前<ruby>身体<rt>からだ</rt></ruby>です。');
  expect(source.kind === 'page' && source.content).toContain('日本<ruby>星<rt>ほし</rt></ruby>です。');
  if (source.kind !== 'page') throw new Error('Expected article');
  const html = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkRuby], children: source.content }));
  const { document } = parseHTML('<html><body>' + html + '</body></html>');
  expect(document.querySelectorAll('ruby')).toHaveLength(3);
  expect(document.querySelector('strong')?.textContent).toBe('普通の強調');
  expect(document.body.textContent).not.toContain('**');
});
