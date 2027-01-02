import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { DOMParser } from 'linkedom';
import { describe, expect, test } from 'vitest';
import { mdToPlainText, parseHtmlBlocks } from '@openreader/tts/html-blocks';
import { markdownRubyOmittedRanges, remarkRuby } from '@openreader/tts/ruby-markdown';
import { serializeRubyMarkup } from '@openreader/tts/ruby';
import { DEFAULT_SPEECH_TEXT, mapSpeechTextSegments, mapSpokenRange } from '@openreader/tts/speech-text';
import { normalizeSourceText } from '@openreader/tts/segment-plan';

const render = (raw: string) => new DOMParser().parseFromString(
  '<html><body>' + renderToStaticMarkup(createElement(ReactMarkdown, {
    remarkPlugins: [remarkGfm, remarkRuby], children: raw,
  })) + '</body></html>', 'text/html');

describe('safe Markdown ruby', () => {
  test.each([
    'これは<ruby>身体<rp>(</rp><rt>からだ</rt><rp>)</rp></ruby>です。',
    '# これは<ruby>身体<rp>(</rp><rt>からだ</rt><rp>)</rp></ruby>です。',
    '> これは<ruby>身体<rp>(</rp><rt>からだ</rt><rp>)</rp></ruby>です。',
    '- これは<ruby>身体<rp>(</rp><rt>からだ</rt><rp>)</rp></ruby>です。',
  ])('preserves rendered coordinates and speaks the reading: %s', raw => {
    const [block] = parseHtmlBlocks(raw, false);
    const text = normalizeSourceText(block.plainText);
    const rubyOmittedRanges = markdownRubyOmittedRanges(block.raw, block.plainText, marked => mdToPlainText(marked, block.kind));
    const document = render(block.raw);
    expect(document.querySelector('ruby > rt')?.textContent).toBe('からだ');
    expect(normalizeSourceText(document.body.textContent ?? '')).toBe(text);
    const mapping = mapSpeechTextSegments([{ ordinal: 0, text, rubyOmittedRanges }], DEFAULT_SPEECH_TEXT, () => 'flow').get(0)!;
    expect(mapping.text).toBe('これはからだです。');
    const range = mapSpokenRange(mapping, 3, 6)!;
    expect(text.slice(...range)).toBe('からだ');
  });

  test('ruby attributes and all unrelated raw HTML remain inert', () => {
    const document = render('これは<ruby onclick="alert(1)">漢字<rt onmouseover="alert(2)">かんじ</rt></ruby>です。 <img src=x onerror=alert(3)> <script>alert(4)</script>');
    const ruby = document.querySelector('ruby');
    const reading = document.querySelector('rt');
    expect(ruby?.textContent).toBe('漢字かんじ');
    expect(ruby?.attributes.length).toBe(0);
    expect(reading?.attributes.length).toBe(0);
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('script')).toBeNull();
  });

  test.each([
    '`<ruby>漢字<rt>かんじ</rt></ruby>`',
    '\\<ruby>漢字<rt>かんじ</rt></ruby>',
    '<ruby>漢字<rt>かんじ</ruby>',
  ])('literal and unbalanced markup is not interpreted: %s', raw => {
    const block = parseHtmlBlocks(raw, false)[0];
    expect(markdownRubyOmittedRanges(block.raw, block.plainText, marked => mdToPlainText(marked, block.kind))).toEqual([]);
    expect(render(raw).querySelector('ruby')).toBeNull();
  });

  test('decoded entities and literal Markdown punctuation survive import, rendering and speech mapping', () => {
    const input = new DOMParser().parseFromString(
      '<html><body><ruby>A&amp;B *漢* `字` &lt;tag&gt;<rt>エーアンドビー</rt></ruby></body></html>', 'text/html');
    const raw = 'これは' + serializeRubyMarkup(input.querySelector('ruby')!) + 'です。';
    const block = parseHtmlBlocks(raw, false)[0];
    const rendered = render(raw);
    expect(rendered.querySelector('ruby')?.textContent).toBe('A&B *漢* `字` <tag>エーアンドビー');
    expect(rendered.querySelector('ruby em, ruby code, ruby tag')).toBeNull();
    const text = normalizeSourceText(block.plainText);
    expect(text).toBe(normalizeSourceText(rendered.body.textContent ?? ''));
    const rubyOmittedRanges = markdownRubyOmittedRanges(block.raw, block.plainText, marked => mdToPlainText(marked, block.kind));
    const mapping = mapSpeechTextSegments([{ ordinal: 0, text, rubyOmittedRanges }], DEFAULT_SPEECH_TEXT, () => 'flow').get(0)!;
    expect(mapping.text).toBe('これはエーアンドビーです。');
    expect(text.slice(...mapSpokenRange(mapping, 3, 10)!)).toBe('エーアンドビー');
  });

  test.each(['a@example.com', 'a&#64;example&#46;com', 'https://example.test', 'www.example.test'])('GFM bare autolinks remain inert ruby text: %s', base => {
    const source = 'これは<ruby>' + base + '<rt>かんじ</rt></ruby>です。';
    const block = parseHtmlBlocks(source, false)[0];
    const rendered = render(source);
    expect(rendered.querySelector('ruby rt')?.textContent).toBe('かんじ');
    expect(rendered.querySelector('ruby a')).toBeNull();
    expect(normalizeSourceText(rendered.body.textContent ?? '')).toBe(normalizeSourceText(block.plainText));
  });

  test('explicit Markdown links do not become semantic ruby', () => {
    expect(render('これは<ruby>[a](https://example.test)<rt>かんじ</rt></ruby>です。').querySelector('ruby')).toBeNull();
  });

  test('malformed outer group keeps a valid inner ruby without rescanning unmatched suffixes', () => {
    const raw = '前 ' + '<ruby>'.repeat(10000) + '<ruby>漢<rt>かん</rt></ruby> 後';
    const rendered = render(raw);
    expect(rendered.querySelectorAll('ruby')).toHaveLength(1);
    expect(rendered.querySelector('ruby > rt')?.textContent).toBe('かん');
  });

  test('article captures serialize only inert ruby tags (never attributes or active content)', () => {
    const document = new DOMParser().parseFromString(
      '<html><body><ruby id="x"><span>漢字</span><rt onload="bad()">かんじ</rt><script>bad()</script></ruby></body></html>', 'text/html');
    expect(serializeRubyMarkup(document.querySelector('ruby')!)).toBe('<ruby>漢字<rt>かんじ</rt></ruby>');
  });
});
