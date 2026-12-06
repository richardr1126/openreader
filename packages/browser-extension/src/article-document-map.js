import { normalizeMappedChars } from '../../../src/lib/client/highlight-char-map.ts';

/**
 * Match normal reader plan segments to the same visible article, in order.
 * The worker remains authoritative for text and timing. This projection is
 * only for painting the page and does not supply any text to synthesis.
 */
export function mapDocumentPlanToArticle(source, segments) {
  const literal = matchPlan(source, segments, false);
  if (literal.covered) return literal;
  const canonical = matchPlan(source, segments, true);
  return canonical.covered ? canonical : literal;
}

function matchPlan(source, segments, useAudioNormalization) {
  const starts = [], blocks = [];
  let article = '';
  for (const block of source.blocks) {
    if (article) article += ' ';
    starts.push(article.length);
    // Match the worker's per-paragraph normalization, never across blocks.
    const mapped = useAudioNormalization
      ? normalizeMappedChars(Array.from({ length: block.length }, (_, pos) => ({ char: block[pos], pos, endPos: pos + 1 })))
      : null;
    blocks.push({ length: mapped?.length ?? block.length, mapped });
    article += mapped ? mapped.map(token => token.char).join('') : block;
  }
  const matches = new Map();
  let cursor = 0;
  let started = false;
  for (const segment of segments) {
    let text = normalize(segment.text);
    if (!text.value) continue;
    // Once matching has started, don't skip unrelated visible words to find
    // a repeated phrase farther down the article. A missing/edited segment
    // terminates the mapped run; streaming audio still uses the real plan.
    const locate = value => started ? cursor : article.indexOf(value, cursor);
    let at = locate(text.value);
    // The shared reader can leave literal Markdown escapes in an otherwise
    // identical segment (e.g. a chapter divider written as "\- break -").
    // Prefer literal text, and only accept an exact contiguous match after
    // removing escapes the Markdown serializer can insert.
    if (at < 0 || !article.startsWith(text.value, at)) {
      text = normalize(segment.text, true);
      at = locate(text.value);
      if (!text.value || at < 0 || !article.startsWith(text.value, at)) break;
    }
    const end = at + text.value.length;
    if (article[end] && !/\s/u.test(article[end]) && /[\p{L}\p{N}]/u.test(article[end])
        && /[\p{L}\p{N}]/u.test(text.value.at(-1))) break;
    matches.set(segment.ordinal, { at, text: text.value, offsets: text.offsets });
    started = true;
    cursor = end;
    while (/\s/u.test(article[cursor] ?? '')) cursor += 1;
  }
  function projectBlock(block, from, to, makeRange) {
    const localFrom = from - starts[block], localTo = to - starts[block];
    const mapped = blocks[block].mapped;
    return makeRange(block, mapped ? mapped[localFrom].pos : localFrom,
      mapped ? mapped[localTo - 1].endPos : localTo);
  }
  return {
    firstOrdinal: matches.keys().next().value ?? null,
    lastOrdinal: [...matches.keys()].at(-1) ?? null,
    count: matches.size,
    covered: cursor === article.length,
    rangesForSegment(ordinal) {
      const match = matches.get(ordinal);
      if (!match) return [];
      const ranges = [];
      const end = match.at + match.text.length;
      for (let block = starts.findLastIndex(start => start <= match.at);
        block >= 0 && block < blocks.length && starts[block] < end; block++) {
        const from = Math.max(match.at, starts[block]);
        const to = Math.min(end, starts[block] + blocks[block].length);
        if (from >= to) continue;
        const range = projectBlock(block, from, to, source.rangeForText);
        // Re-check DOM text in every mapped block. Don't partially paint a
        // changed segment or reach into content between retained blocks.
        if (!range) return [];
        ranges.push(range);
      }
      return ranges;
    },
    rangeForWord(ordinal, charStart, charEnd) {
      const match = matches.get(ordinal);
      if (!match || !Number.isInteger(charStart) || !Number.isInteger(charEnd)
          || charStart < 0 || charEnd <= charStart) return null;
      const first = match.offsets.indexOf(charStart);
      const last = match.offsets.indexOf(charEnd - 1);
      if (first < 0 || last < first) return null;
      const from = match.at + first;
      const to = match.at + last + 1;
      const block = starts.findLastIndex(start => start <= from);
      if (block < 0 || to > starts[block] + blocks[block].length) return null;
      return projectBlock(block, from, to, source.rangeForWord);
    },
  };
}

function normalize(value, unescape = false) {
  let text = '';
  const offsets = [];
  let pending = null;
  for (let position = 0; position < value.length; position += 1) {
    const character = value[position];
    if (unescape && character === '\\' && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^`_{|}~]/.test(value[position + 1] ?? '')) continue;
    if (/\s/u.test(character)) {
      if (text && pending === null) pending = position;
    } else {
      if (pending !== null) {
        text += ' ';
        offsets.push(pending);
        pending = null;
      }
      text += character;
      offsets.push(position);
    }
  }
  return { value: text, offsets };
}
