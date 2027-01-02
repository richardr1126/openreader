/** Speech-only filtering. Source text and canonical segment identities never change. */
import type { TTSSentenceAlignment, TTSSegmentLocator } from './types';
export type BracketedTextMode = 'off' | 'square' | 'parentheses' | 'both';
export type SpeechTextOptions = { citations: boolean; brackets: BracketedTextMode };
export const DEFAULT_SPEECH_TEXT: SpeechTextOptions = { citations: false, brackets: 'off' };
export const BRACKETED_TEXT_MODES = ['off', 'square', 'parentheses', 'both'] as const;

export function normalizeSpeechText(value: unknown): SpeechTextOptions {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return {
    citations: raw.citations === true,
    brackets: BRACKETED_TEXT_MODES.includes(raw.brackets as BracketedTextMode)
      ? raw.brackets as BracketedTextMode : 'off',
  };
}

export function normalizeSpeechTextOverride(value: unknown): Partial<SpeechTextOptions> {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return {
    ...(typeof raw.citations === 'boolean' ? { citations: raw.citations } : {}),
    ...(BRACKETED_TEXT_MODES.includes(raw.brackets as BracketedTextMode) ? { brackets: raw.brackets as BracketedTextMode } : {}),
  };
}

export function speechTextEnabled(options: SpeechTextOptions): boolean {
  return options.citations || options.brackets !== 'off';
}

export type SpokenText = {
  text: string;
  /** UTF-16 source offset for each spoken code unit; absent is the identity map. */
  sourceOffsets?: number[];
};

const numericCitation = /^\s*\d+(?:\s*[-–—,;]\s*\d+)*\s*$/u;
const authorYearCitation = /^\s*[\p{L}][\p{L}\p{M}'’.,&\-\s]*?[,\s]+(?:1[5-9]|20|21)\d{2}[a-z]?(?:\s*,\s*(?:pp?\.\s*)?\d+(?:\s*[-–]\s*\d+)?)?(?:\s*;\s*[\p{L}][\p{L}\p{M}'’.,&\-\s]*?[,\s]+(?:1[5-9]|20|21)\d{2}[a-z]?(?:\s*,\s*(?:pp?\.\s*)?\d+(?:\s*[-–]\s*\d+)?)?)*\s*$/u;

function omittedRanges(text: string, options: SpeechTextOptions): Array<[number, number]> {
  const stack: Array<{ start: number; open: string }> = [];
  const ranges: Array<[number, number]> = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '[' || character === '(') stack.push({ start: index, open: character });
    else if (character === ']' || character === ')') {
      const group = stack.pop();
      if (!group) continue;
      if (group.open !== (character === ']' ? '[' : '(')) { stack.length = 0; continue; }
      const content = text.slice(group.start + 1, index);
      const omitBracket = options.brackets === 'both'
        || options.brackets === 'square' && group.open === '['
        || options.brackets === 'parentheses' && group.open === '(';
      const omitCitation = options.citations && (
        group.open === '[' && numericCitation.test(content) || authorYearCitation.test(content)
      );
      if (omitBracket || omitCitation) ranges.push([group.start, index + 1]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}

export type OmittedRange = [number, number];

export function mergeOmittedRanges(
  rangesA?: ReadonlyArray<OmittedRange>,
  rangesB?: ReadonlyArray<OmittedRange>,
  maxLen?: number,
): OmittedRange[] {
  const all: OmittedRange[] = [];
  if (Array.isArray(rangesA)) for (const r of rangesA) all.push(r);
  if (Array.isArray(rangesB)) for (const r of rangesB) all.push(r);
  if (!all.length) return [];
  const limit = typeof maxLen === 'number' ? maxLen : Infinity;
  const norm: OmittedRange[] = [];
  for (const r of all) {
    if (!Array.isArray(r) || r.length < 2) continue;
    const s = Math.max(0, Math.floor(r[0]));
    const e = Math.min(limit, Math.floor(r[1]));
    if (s >= e) continue;
    norm.push([s, e]);
  }
  if (!norm.length) return [];
  norm.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: OmittedRange[] = [];
  for (const r of norm) {
    const prev = merged[merged.length - 1];
    if (prev && r[0] <= prev[1]) prev[1] = Math.max(prev[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

export function sliceOmittedRanges(
  ranges: ReadonlyArray<OmittedRange> | undefined,
  start: number,
  end: number,
): OmittedRange[] {
  if (!Array.isArray(ranges) || !ranges.length || end <= start) return [];
  const out: OmittedRange[] = [];
  for (const r of ranges) {
    if (!Array.isArray(r) || r.length < 2) continue;
    if (r[1] <= start) continue;
    if (r[0] >= end) break;
    const s = Math.max(start, r[0]) - start;
    const e = Math.min(end, r[1]) - start;
    if (e > s) out.push([s, e]);
  }
  return out;
}

const RUBY_CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30FC\u30F5\u30F6\u3005]/u;

/** Full section context is resolved before windowing, including deep-start seeks. */
export function mapSpeechTextSegments<T extends { ordinal: number; text: string; rubyOmittedRanges?: ReadonlyArray<OmittedRange> }>(
  segments: readonly T[], options: SpeechTextOptions, section: (segment: T) => string,
): Map<number, SpokenText> {
  const result = new Map<number, SpokenText>();
  const hasRuby = segments.some((segment) => Array.isArray(segment.rubyOmittedRanges) && segment.rubyOmittedRanges.length > 0);
  if (!speechTextEnabled(options) && !hasRuby) return result;
  let first = 0;
  while (first < segments.length) {
    let last = first + 1;
    while (last < segments.length && section(segments[last]) === section(segments[first])) last += 1;
    const text = segments.slice(first, last).map((segment) => segment.text).join(' ');
    const citationRanges = speechTextEnabled(options) ? omittedRanges(text, options) : [];
    const rubyGlobalRanges: OmittedRange[] = [];
    let rubyOffset = 0;
    for (let index = first; index < last; index += 1) {
      const segment = segments[index];
      if (Array.isArray(segment.rubyOmittedRanges) && segment.rubyOmittedRanges.length > 0) {
        for (const r of segment.rubyOmittedRanges) {
          if (Array.isArray(r) && r.length >= 2) {
            rubyGlobalRanges.push([rubyOffset + r[0], rubyOffset + r[1]]);
          }
        }
      }
      rubyOffset += segment.text.length + 1;
    }
    const ranges = rubyGlobalRanges.length ? mergeOmittedRanges(citationRanges, rubyGlobalRanges, text.length) : citationRanges;
    let offset = 0;
    let rangeIndex = 0;
    for (let index = first; index < last; index += 1) {
      const segment = segments[index];
      const end = offset + segment.text.length;
      while (rangeIndex < ranges.length && ranges[rangeIndex][1] <= offset) rangeIndex += 1;
      if (rangeIndex < ranges.length && ranges[rangeIndex][0] < end) {
        const characters: string[] = [];
        const sourceOffsets: number[] = [];
        let pendingSpace: number | null = null;
        let localRange = rangeIndex;
        for (let local = 0; local < segment.text.length; local += 1) {
          const global = offset + local;
          while (localRange < ranges.length && ranges[localRange][1] <= global) localRange += 1;
          if (localRange < ranges.length && ranges[localRange][0] <= global) {
            const prevChar = characters[characters.length - 1] ?? '';
            const next = text[ranges[localRange][1]] ?? '';
            if (/[\p{L}\p{N}]/u.test(prevChar) && /[\p{L}\p{N}]/u.test(next) && !RUBY_CJK_CHAR_RE.test(prevChar) && !RUBY_CJK_CHAR_RE.test(next)) pendingSpace = local;
            continue;
          }
          const character = segment.text[local];
          if (/\s/u.test(character)) { pendingSpace = local; continue; }
          if (pendingSpace !== null && characters.length > 0 && !/[.,;:!?…]/u.test(character)) {
            characters.push(' '); sourceOffsets.push(pendingSpace);
          }
          pendingSpace = null;
          characters.push(character); sourceOffsets.push(local);
        }
        const spokenText = characters.join('');
        if (spokenText.trim().length > 0 || !segment.rubyOmittedRanges?.length) {
          result.set(segment.ordinal, { text: spokenText, sourceOffsets });
        }
      }
      offset = end + 1;
    }
    first = last;
  }
  return result;
}

export function mapSpokenRange(mapping: SpokenText, start: number, end: number): [number, number] | null {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > mapping.text.length) return null;
  if (!mapping.sourceOffsets) return [start, end];
  return [mapping.sourceOffsets[start], mapping.sourceOffsets[end - 1] + 1];
}

export function speechTextSection(locator: TTSSegmentLocator | null): string {
  if (locator?.readerType === 'epub') return `epub:${locator.spineIndex}:${locator.spineHref}`;
  if (locator?.readerType === 'pdf') return `pdf:${locator.page}`;
  return 'flow';
}

export function remapSpeechAlignment<T extends TTSSentenceAlignment>(source: string, mapping: SpokenText, alignment: T): T {
  if (!mapping.sourceOffsets) return alignment;
  return { ...alignment, sentence: source, words: alignment.words.flatMap((word) => {
    const range = word.charStart === undefined || word.charEnd === undefined
      ? null : mapSpokenRange(mapping, word.charStart, word.charEnd);
    return range ? [{ ...word, charStart: range[0], charEnd: range[1] }] : [];
  }) };
}
