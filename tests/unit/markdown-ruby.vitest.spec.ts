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

  test('article captures serialize only inert ruby tags (never attributes or active content)', () => {
    const document = new DOMParser().parseFromString(
      '<html><body><ruby id="x"><span>漢字</span><rt onload="bad()">かんじ</rt><script>bad()</script></ruby></body></html>', 'text/html');
    expect(serializeRubyMarkup(document.querySelector('ruby')!)).toBe('<ruby>漢字<rt>かんじ</rt></ruby>');
  });
});
