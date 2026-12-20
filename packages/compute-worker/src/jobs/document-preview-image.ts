import { fetchExternal } from '@openreader/runtime-config/external-fetch';

/**
 * The first image of a Markdown document, as its cover. The image is fetched
 * once, here, through the shared AntiSSRF fetch (no internal addresses, every
 * redirect re-checked), and only a JPEG, PNG, GIF or WebP small enough by its
 * header is handed to the decoder; anything else leaves the text page cover.
 */

const SEARCH_CHARS = 32 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SIDE = 16_384;
/** A 400px cover needs far less; this keeps one decode near 64 MB of pixels. */
const MAX_PIXELS = 16_000_000;

type ImageFormat = 'jpeg' | 'png' | 'gif' | 'webp';

/**
 * The address of the document's first image: a Markdown image, a reference
 * image, or an HTML `<img>`. The image must start within the document's
 * opening, but its address is read whole, as an embedded image runs long.
 */
export function firstMarkdownImageSource(text: string): string | null {
  const opening = text.slice(0, SEARCH_CHARS);
  // Each pattern finds the image within the opening, then reads its address
  // from the whole text at that spot, so a long embedded image stays whole.
  const patterns = [
    /!\[[^\]]{0,1000}\]\(\s*<?([^\s)>]+)/g,
    /<img\b[^>]{0,2000}?\bsrc\s*=\s*["']([^"']+)["']/gi,
  ];
  const candidates: Array<{ index: number; src: string }> = [];
  for (const pattern of patterns) {
    const found = pattern.exec(opening);
    if (!found) continue;
    const whole = new RegExp(pattern.source, `${pattern.flags.replace('g', '')}y`);
    whole.lastIndex = found.index;
    candidates.push({ index: found.index, src: whole.exec(text)?.[1] ?? found[1] });
  }
  const reference = /!\[([^\]]{0,1000})\]\[([^\]]{0,1000})\]/.exec(opening);
  if (reference) {
    const label = (reference[2] || reference[1]).trim().toLowerCase();
    const definition = new RegExp(`^ {0,3}\\[${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]:[ \t]*<?(\\S+?)>?(?:\\s|$)`, 'im').exec(text);
    if (definition) candidates.push({ index: reference.index, src: definition[1] });
  }
  const first = candidates.sort((a, b) => a.index - b.index)[0];
  return first?.src.trim() || null;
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
export async function loadMarkdownCoverImage(src: string): Promise<Buffer | null> {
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
    timeoutMs: 10_000,
    maxRedirects: 3,
    accept: 'image/avif;q=0,image/webp,image/png,image/jpeg,image/gif;q=0.8',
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
