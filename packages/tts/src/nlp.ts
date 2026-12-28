/**
 * Natural Language Processing Utilities
 * 
 * This module provides consistent sentence processing functionality across the application.
 * It handles text preprocessing, sentence splitting, and block creation for optimal TTS processing.
 */

import { normalizeLanguageTag, segmentSentences, toBaseLanguageCode } from './language';
import { preprocessSentenceForAudio } from './audio-text';

// Keep audio text normalization rules centralized for planning and playback.
export { preprocessSentenceForAudio };

export const MAX_BLOCK_LENGTH = 450;
const MIN_BLOCK_LENGTH = 50;

export interface TtsSplitOptions {
  maxBlockLength?: number;
  language?: string;
}

function resolveMaxBlockLength(options?: TtsSplitOptions): number {
  const candidate = Number(options?.maxBlockLength ?? MAX_BLOCK_LENGTH);
  if (!Number.isFinite(candidate)) return MAX_BLOCK_LENGTH;
  return Math.max(MIN_BLOCK_LENGTH, Math.floor(candidate));
}

const splitOversizedText = (text: string, maxLen: number): string[] => {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  if (normalized.length <= maxLen) return [normalized];

  const parts: string[] = [];
  const MAX_OVERFLOW = maxLen; // allow finishing the sentence up to +maxLen chars
  const CLOSERS = new Set(['"', "'", '”', '’', ')', ']', '}', '」', '』', '】']);
  const BREAK_CHARS = new Set(['.', '!', '?', '。', '！', '？', '؟', '।']);
  const SOFT_BREAK_CHARS = new Set([';', ':', '；', '：']);
  const CLAUSE_BREAK_CHARS = new Set([',', '，', '、', '،', '—']);

  const punctuationCutAt = (s: string, i: number, chars: Set<string>): number | null => {
    const ch = s[i];
    if (!chars.has(ch)) return null;
    const prev = s[i - 1] ?? '';
    const next = s[i + 1] ?? '';
    // Avoid decimals, thousands separators and numeric ranges.
    if ((ch === '.' || chars === CLAUSE_BREAK_CHARS) && /\p{Nd}/u.test(prev) && /\p{Nd}/u.test(next)) return null;

    let cut = i + 1;
    while (cut < s.length && CLOSERS.has(s[cut])) cut++;
    const after = s[cut] ?? '';

    // Em dashes and non-Latin commas can delimit clauses without whitespace.
    // Otherwise allow a boundary at end/whitespace or an uppercase letter
    // immediately following punctuation (a common PDF extraction artifact).
    if (chars === CLAUSE_BREAK_CHARS && cut > maxLen + MAX_OVERFLOW) return null;
    return (chars === CLAUSE_BREAK_CHARS && ch !== ',') || !after || /\s/u.test(after) || /\p{Lu}/u.test(after) ? cut : null;
  };

  const findBackwardPunctuationCut = (s: string, limit: number, chars: Set<string>): number | null => {
    for (let i = limit; i >= 0; i--) {
      const cut = punctuationCutAt(s, i, chars);
      if (cut !== null) return cut;
    }
    return null;
  };

  const findForwardPunctuationCut = (s: string, startIndex: number, endIndex: number, chars: Set<string>): number | null => {
    for (let i = Math.max(0, startIndex); i <= Math.min(endIndex, s.length - 1); i++) {
      const cut = punctuationCutAt(s, i, chars);
      if (cut !== null) return cut;
    }
    return null;
  };

  let remaining = normalized;
  while (remaining.length > maxLen) {
    const backwardLimit = Math.min(maxLen, remaining.length - 1);
    const forwardLimit = Math.min(maxLen + MAX_OVERFLOW, remaining.length - 1);

    let cut =
      findBackwardPunctuationCut(remaining, backwardLimit, BREAK_CHARS) ??
      findForwardPunctuationCut(remaining, maxLen, forwardLimit, BREAK_CHARS) ??
      findBackwardPunctuationCut(remaining, backwardLimit, SOFT_BREAK_CHARS) ??
      findForwardPunctuationCut(remaining, maxLen, forwardLimit, SOFT_BREAK_CHARS) ??
      findBackwardPunctuationCut(remaining, backwardLimit, CLAUSE_BREAK_CHARS) ??
      findForwardPunctuationCut(remaining, maxLen, forwardLimit, CLAUSE_BREAK_CHARS) ??
      remaining.lastIndexOf(' ', maxLen);

    if (cut === 0 || cut === -1) {
      // No whitespace or punctuation; hard-cut for extremely long tokens.
      cut = maxLen;
    }

    const chunk = remaining.slice(0, cut).trim();
    if (chunk) parts.push(chunk);
    remaining = remaining.slice(cut).trim();
  }

  if (remaining) parts.push(remaining);
  return parts;
};

const normalizeSentenceBoundariesForNlp = (text: string): string => {
  // PDF extraction sometimes yields "...end.Next..." with no whitespace.
  // Insert a space only when it looks like a sentence boundary (lower/digit before,
  // uppercase after) to avoid breaking abbreviations like "U.S.A".
  return text
    .replace(/([\p{Ll}\p{N}])([.!?])(?=\p{Lu})/gu, '$1$2 ')
    .replace(/([\p{Ll}\p{N}][.!?]["”’)\]])(?=\p{Lu})/gu, '$1 ');
};

/**
 * Splits text into sentences and groups them into blocks suitable for TTS processing
 * 
 * @param {string} text - The text to split into sentences
 * @returns {string[]} Array of sentence blocks
 */
export const splitTextToTtsBlocks = (text: string, options?: TtsSplitOptions): string[] => {
  const maxBlockLength = resolveMaxBlockLength(options);
  const language = normalizeLanguageTag(options?.language);
  const blockSeparator = ['ja', 'zh'].includes(toBaseLanguageCode(language)) ? '' : ' ';
  // Treat double-newlines as paragraph boundaries; single newlines are usually
  // just PDF line wrapping and should not force sentence/block boundaries.
  const paragraphs = text.split(/\n{2,}/);
  const blocks: string[] = [];

  for (const paragraph of paragraphs) {
    if (!paragraph.trim()) continue;

    const cleanedText = normalizeSentenceBoundariesForNlp(
      preprocessSentenceForAudio(paragraph)
    );
    const rawSentences = segmentSentences(cleanedText, language);
    
    // Merge multi-sentence dialogue enclosed in quotes into single items
    const mergedSentences = mergeQuotedDialogue(rawSentences);

    let currentBlock = '';

    for (const sentence of mergedSentences) {
      const trimmedSentence = sentence.trim();
      const sentenceParts = splitOversizedText(trimmedSentence, maxBlockLength);

      for (const sentencePart of sentenceParts) {
        if (currentBlock && (currentBlock.length + sentencePart.length + 1) > maxBlockLength) {
          blocks.push(currentBlock.trim());
          currentBlock = sentencePart;
        } else {
          currentBlock = currentBlock
            ? `${currentBlock}${blockSeparator}${sentencePart}`
            : sentencePart;
        }
      }
    }

    if (currentBlock) {
      blocks.push(currentBlock.trim());
    }
  }
  
  return blocks;
};

/**
 * EPUB block splitting used where we want the produced sentences
 * to closely match the original DOM text (for exact-match highlighting).
 */
export const splitTextToTtsBlocksEPUB = (text: string, options?: TtsSplitOptions): string[] => {
  const maxBlockLength = resolveMaxBlockLength(options);
  const language = normalizeLanguageTag(options?.language);
  const blockSeparator = ['ja', 'zh'].includes(toBaseLanguageCode(language)) ? '' : ' ';
  const paragraphs = text.split(/\n+/);
  const blocks: string[] = [];

  for (const paragraph of paragraphs) {
    if (!paragraph.trim()) continue;

    const cleanedText = preprocessSentenceForAudio(paragraph);
    const rawSentences = segmentSentences(cleanedText, language);

    const mergedSentences = mergeQuotedDialogue(rawSentences);

    let currentBlock = '';

    for (const sentence of mergedSentences) {
      const trimmedSentence = sentence.trim();
      const sentenceParts =
        trimmedSentence.length > maxBlockLength
          ? splitOversizedText(trimmedSentence, maxBlockLength)
          : [trimmedSentence];

      for (const sentencePart of sentenceParts) {
        if (currentBlock && (currentBlock.length + sentencePart.length + 1) > maxBlockLength) {
          blocks.push(currentBlock.trim());
          currentBlock = sentencePart;
        } else {
          currentBlock = currentBlock
            ? `${currentBlock}${blockSeparator}${sentencePart}`
            : sentencePart;
        }
      }
    }

    if (currentBlock) {
      blocks.push(currentBlock.trim());
    }
  }

  return blocks;
};

/**
 * Normalizes text for single-shot TTS generation (e.g., a whole PDF page).
 * Uses the same logic as `splitTextToTtsBlocks`, but returns a single string.
 * 
 * @param {string} text - The text to process
 * @returns {string} Normalized text
 */
export const normalizeTextForTts = (text: string, options?: TtsSplitOptions): string => {
  const language = normalizeLanguageTag(options?.language);
  const separator = ['ja', 'zh'].includes(toBaseLanguageCode(language)) ? '' : ' ';
  return splitTextToTtsBlocks(text, options).join(separator);
};

// Helper functions to merge quoted dialogue across sentences
const countDoubleQuotes = (s: string): number => {
  const matches = s.match(/["“”]/g);
  return matches ? matches.length : 0;
};

// Replace the old curly single-quote counter and standalone-straight counter with a unified, context-aware counter
const countNonApostropheSingleQuotes = (s: string): number => {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" || ch === '‘' || ch === '’') {
      const prev = i > 0 ? s[i - 1] : '';
      const next = i + 1 < s.length ? s[i + 1] : '';
      const isPrevAlphaNum = /[\p{L}\p{N}\p{M}]/u.test(prev);
      const isNextAlphaNum = /[\p{L}\p{N}\p{M}]/u.test(next);
      // Treat as a real quote mark only when it's not clearly an apostrophe
      // between two alphanumeric characters (e.g., don't, WizardLM’s).
      if (!(isPrevAlphaNum && isNextAlphaNum)) {
        count++;
      }
    }
  }
  return count;
};

const mergeQuotedDialogue = (rawSentences: string[]): string[] => {
  const result: string[] = [];
  let buffer = '';
  let insideDouble = false;
  let insideSingle = false;

  for (const s of rawSentences) {
    const t = s.trim();
    const dblCount = countDoubleQuotes(t);
    // Use the new context-aware single-quote counter so curly apostrophes
    // inside words don't incorrectly toggle quote state and merge large
    // regions of plain prose into one block.
    const singleCount = countNonApostropheSingleQuotes(t);

    if (insideDouble || insideSingle) {
      buffer = buffer ? `${buffer} ${t}` : t;
    } else {
      // Start buffering if this sentence opens an unclosed quote
      if ((dblCount % 2 === 1) || (singleCount % 2 === 1)) {
        buffer = t;
      } else {
        result.push(t);
      }
    }

    // Toggle quote states after processing this sentence
    if (dblCount % 2 === 1) insideDouble = !insideDouble;
    if (singleCount % 2 === 1) insideSingle = !insideSingle;

    // If all open quotes are closed, flush buffer
    if (!(insideDouble || insideSingle) && buffer) {
      result.push(buffer);
      buffer = '';
    }
  }

  if (buffer) {
    result.push(buffer);
  }

  return result;
};
