import { fetchExternal } from '@openreader/runtime-config/external-fetch';

/**
 * The image of a Markdown document, as its cover. Images are tried in the
 * document's order until one suits a cover: author photos, logos, icons and
 * banners give way to a later picture. Each is fetched through the shared
 * AntiSSRF fetch (no internal addresses, every redirect re-checked), and only
 * a JPEG, PNG, GIF or WebP small enough by its header reaches the decoder.
 * With no usable image the document keeps its text page cover.
 */

const SEARCH_CHARS = 32 * 1024;
const MAX_CANDIDATES = 6;
const FETCH_TIMEOUT_MS = 8_000;
/** Shared by every image tried, so a slow host cannot hold the job. */
const TOTAL_TIMEOUT_MS = 15_000;
/** Some image hosts refuse a first request and serve the same one a moment later. */
const RETRY_DELAY_MS = 1_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SIDE = 16_384;
/** A cover needs far less; this keeps one decode near 64 MB of pixels. */
const MAX_PIXELS = 16_000_000;
/** Below this an image is an icon, badge, tracker or avatar. */
const MIN_WIDTH = 240;
const MIN_HEIGHT = 120;
/** A shorter picture is visibly soft over a tile's height. */
const SHARP_HEIGHT = 300;
const MAX_BANNER_ASPECT = 5;
const SMALL_SQUARE = 512;

type ImageFormat = 'jpeg' | 'png' | 'gif' | 'webp';
export type MarkdownImage = { src: string; alt: string };

const IMAGE_START = /!\[|<img\b/gi;
/** `![alt]`, then the start of an address or a reference label. */
const MARKDOWN_IMAGE = /!\[((?:\\.|[^\]\\]){0,1000})\](?:(\(\s*)|\[([^\]]{0,1000})\])?/y;
/** An address without angle brackets; it may hold one level of parentheses, as Wikipedia's often do. */
const BARE_ADDRESS = /[^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*/y;
const HTML_IMAGE_TO_ADDRESS = /<img\b[^>]{0,2000}?\ssrc\s*=\s*["']/iy;

/** An address as a Markdown or HTML parser reads it: `&amp;` is `&`. */
function decodeEntities(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-f]{1,6});/gi, (whole, name: string) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name.toLowerCase()];
    if (named) return named;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function unescapeMarkdown(value: string): string {
  return decodeEntities(value.replace(/\\([!-/:-@[-`{-~])/g, '$1'));
}

const referenceLabel = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase();

/** Every reference definition's address by label, read in one pass; the first of a label wins. */
function referenceDefinitions(text: string): Map<string, string> {
  const definitions = new Map<string, string>();
  for (const [, label, src] of text.matchAll(/^ {0,3}\[((?:\\.|[^\]\\\n]){1,1000})\]:[ \t]*<?(\S+?)>?(?=\s|$)/gm)) {
    const key = referenceLabel(label);
    if (!definitions.has(key)) definitions.set(key, src);
  }
  return definitions;
}

function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

/**
 * Finds the next of some characters from a position. A position inside the
 * last stretch searched reuses its answer, so a text of unclosed addresses is
 * read once and not once for each of them.
 */
function nextOf(text: string, characters: RegExp): (from: number) => number {
  let searched = { from: 0, to: -1 };
  return (from) => {
    if (from < searched.from || from > searched.to) {
      searched = { from, to: matchAt(characters, text, from)?.index ?? text.length };
    }
    return searched.to;
  };
}

/**
 * The first images that start in the document's opening, each address once:
 * Markdown images, reference images and HTML `<img>`. Each is read from its
 * start in the full text, as an embedded image runs long, and one that does
 * not parse leaves whatever follows its start to be read.
 */
export function markdownImages(text: string): MarkdownImage[] {
  const bracketEnd = nextOf(text, /[>\n]/g);
  const quoteEnd = nextOf(text, /["']/g);
  let definitions: Map<string, string> | undefined;
  const resolved = new Map<string, string>();
  const reference = (label: string): string => {
    const key = referenceLabel(label);
    let src = resolved.get(key);
    if (src === undefined) {
      definitions ??= referenceDefinitions(text);
      src = unescapeMarkdown(definitions.get(key) ?? '');
      resolved.set(key, src);
    }
    return src;
  };

  const readHtml = (index: number): (MarkdownImage & { end: number }) | null => {
    const opened = matchAt(HTML_IMAGE_TO_ADDRESS, text, index);
    if (!opened) return null;
    const from = index + opened[0].length;
    const to = quoteEnd(from);
    if (to === text.length) return null;
    const rest = /^[^>]*/.exec(text.slice(to, to + 2000))![0];
    const alt = /\salt\s*=\s*["']([^"']*)["']/i.exec(`${opened[0]}${rest}`)?.[1] ?? '';
    // Ends at the address, so a tag that never closes cannot hide the images after it.
    return { alt: decodeEntities(alt), src: decodeEntities(text.slice(from, to).trim()), end: to };
  };
  const readMarkdown = (index: number): (MarkdownImage & { end: number }) | null => {
    const opened = matchAt(MARKDOWN_IMAGE, text, index);
    if (!opened) return null;
    const alt = unescapeMarkdown(opened[1]);
    const from = index + opened[0].length;
    if (opened[2] === undefined) return { alt, src: reference(opened[3] || opened[1]), end: from };
    if (text[from] === '<') {
      const to = bracketEnd(from + 1);
      return text[to] === '>' ? { alt, src: unescapeMarkdown(text.slice(from + 1, to).trim()), end: to } : null;
    }
    const bare = matchAt(BARE_ADDRESS, text, from)?.[0];
    return bare ? { alt, src: unescapeMarkdown(bare), end: from + bare.length } : null;
  };

  const images = new Map<string, MarkdownImage>();
  let position = 0;
  while (images.size < MAX_CANDIDATES) {
    const start = matchAt(IMAGE_START, text, position);
    if (!start || start.index >= SEARCH_CHARS) break;
    const image = start[0] === '![' ? readMarkdown(start.index) : readHtml(start.index);
    if (image?.src && !images.has(image.src)) images.set(image.src, { src: image.src, alt: image.alt });
    position = image?.src ? image.end : start.index + start[0].length;
  }
  return [...images.values()];
}

const PERSON_WORDS = /(?<![a-z])(?:authors?|avatars?|gravatar|headshots?|bylines?|contributors?|profile[-_ ]?(?:photo|picture|pic|image)s?)(?![a-z])/i;
const BRAND_WORDS = /(?<![a-z])(?:logos?|icons?|favicons?|badges?|sprites?|emojis?)(?![a-z])/i;

function describes(image: MarkdownImage, words: RegExp): boolean {
  if (words.test(image.alt)) return true;
  if (!/^https?:/i.test(image.src)) return false;
  const url = new URL(image.src);
  return words.test(url.hostname) || words.test(url.pathname);
}

/** How well a picture of this size suits a cover. A `weak` one is used only when no later image is better. */
export function coverFit(image: MarkdownImage, size: { width: number; height: number }): 'good' | 'weak' | 'unfit' {
  const { width, height } = size;
  if (width < MIN_WIDTH || height < MIN_HEIGHT || width / height > MAX_BANNER_ASPECT) return 'unfit';
  const square = width / height > 0.85 && width / height < 1.18;
  const person = describes(image, PERSON_WORDS);
  if (person && square) return 'unfit';
  return person || describes(image, BRAND_WORDS) || (square && width <= SMALL_SQUARE) || height < SHARP_HEIGHT ? 'weak' : 'good';
}

/** An image's format and size read from its header, without decoding it. */
export function imageHeader(bytes: Buffer): { format: ImageFormat; width: number; height: number } | null {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && bytes.toString('latin1', 12, 16) === 'IHDR') {
    return { format: 'png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length >= 10 && (bytes.toString('latin1', 0, 6) === 'GIF87a' || bytes.toString('latin1', 0, 6) === 'GIF89a')) {
    return { format: 'gif', width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  if (bytes.length >= 30 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = bytes.toString('latin1', 12, 16);
    if (chunk === 'VP8 ') return { format: 'webp', width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') {
      const [b0, b1, b2, b3] = bytes.subarray(21, 25);
      return { format: 'webp', width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
    }
    if (chunk === 'VP8X') return { format: 'webp', width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
    return null;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      const marker = bytes[offset + 1];
      if (marker === 0xff) { offset += 1; continue; }
      const length = bytes.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: 'jpeg', width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
      }
      offset += 2 + length;
    }
  }
  return null;
}

function acceptable(bytes: Buffer): Buffer | null {
  const header = imageHeader(bytes);
  if (!header || header.width < 1 || header.height < 1) return null;
  if (header.width > MAX_SIDE || header.height > MAX_SIDE || header.width * header.height > MAX_PIXELS) return null;
  return bytes;
}

/** The image's bytes, when it is an embedded or public image the decoder may read; otherwise null. */
export async function loadMarkdownCoverImage(src: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<Buffer | null> {
  const embedded = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,([a-z0-9+/=\s]+)$/i.exec(src);
  if (embedded) {
    const base64 = embedded[1].replace(/\s+/g, '');
    if (Math.floor(base64.length * 3 / 4) > MAX_IMAGE_BYTES + 2) return null;
    const bytes = Buffer.from(base64, 'base64');
    return bytes.length <= MAX_IMAGE_BYTES ? acceptable(bytes) : null;
  }
  if (!/^https?:\/\//i.test(src)) return null;
  const response = await fetchExternal(src, {
    maxBytes: MAX_IMAGE_BYTES,
    timeoutMs,
    maxRedirects: 3,
    // AVIF goes unmentioned: image hosts that pick a format look for its name and ignore q=0.
    accept: 'image/webp,image/png,image/jpeg,image/gif;q=0.8',
    acceptsContentType: (contentType) => !/svg|html|xml|json|text\//i.test(contentType),
    messages: {
      status: (status) => `Cover image request failed (${status})`,
      contentType: 'Cover image is not a picture',
      tooLarge: 'Cover image is too large',
      tooManyRedirects: 'Cover image redirected too many times',
    },
  });
  return acceptable(response.body);
}

/**
 * Renders the document's cover from its best image, or returns null when none
 * can be used. `skipped` says why each image was passed over, without its
 * address, which is the reader's own.
 */
export async function renderMarkdownImageCover<T>(
  text: string,
  render: (image: Buffer) => Promise<T>,
): Promise<{ cover: T | null; skipped: string[] }> {
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  const skipped: string[] = [];
  const attempt = async (bytes: Buffer): Promise<T | null> => {
    try {
      return await render(bytes);
    } catch {
      skipped.push('could not be decoded');
      return null;
    }
  };
  let weak: T | null = null;
  for (const image of markdownImages(text)) {
    if (deadline - Date.now() <= 0) {
      skipped.push('out of time');
      break;
    }
    try {
      const bytes = await loadWithRetry(image.src, deadline);
      const header = bytes && imageHeader(bytes);
      if (!bytes || !header) {
        skipped.push('not a usable picture');
        continue;
      }
      const fit = coverFit(image, header);
      if (fit === 'good') {
        const cover = await attempt(bytes);
        if (cover) return { cover, skipped };
        continue;
      }
      if (fit === 'weak') weak ??= await attempt(bytes);
      skipped.push(`${fit} at ${header.width}x${header.height}`);
    } catch (error) {
      skipped.push(failureReason(error));
    }
  }
  return { cover: weak, skipped };
}

/** Loads an image, asking once more when the failure may pass and there is time left. */
async function loadWithRetry(src: string, deadline: number): Promise<Buffer | null> {
  const load = () => loadMarkdownCoverImage(src, Math.min(FETCH_TIMEOUT_MS, deadline - Date.now()));
  try {
    return await load();
  } catch (error) {
    if (!mayPass(error) || deadline - Date.now() <= RETRY_DELAY_MS) throw error;
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    return load();
  }
}

/** A refusal, a server error or a dropped connection; not a missing image, a blocked address or a timeout. */
function mayPass(error: unknown): boolean {
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === 'ECONNRESET' || code === 'EAI_AGAIN'
    || /^Cover image request failed \((?:403|429|5\d\d)\)$/.test(String(message));
}

/** A failure's own message, or its code for a network error, whose message can name the host. */
function failureReason(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error && /^(Cover image|Request timed out)/.test(error.message) ? error.message : 'request failed';
}
