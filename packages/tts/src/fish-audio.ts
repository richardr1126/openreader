import type { VoiceReferenceAudio } from './cloned-voices';

/** Fish accepts binary reference audio through MessagePack, not its JSON path.
 * This encodes only the fixed speech schema, with bounded strings and one WAV;
 * it is deliberately not a general object serializer. */
export function fishReferenceRequest(input: {
  text: string; speed: number; reference: VoiceReferenceAudio; language?: string;
}): Uint8Array {
  const chunks: Uint8Array[] = [];
  const byte = (value: number) => chunks.push(Uint8Array.of(value));
  const length = (tag: number, value: number, width: 2 | 4) => {
    const header = new Uint8Array(width + 1); header[0] = tag;
    const view = new DataView(header.buffer);
    if (width === 2) view.setUint16(1, value); else view.setUint32(1, value);
    chunks.push(header);
  };
  const string = (value: string) => {
    const bytes = new TextEncoder().encode(value);
    if (bytes.length < 32) byte(0xa0 + bytes.length);
    else if (bytes.length < 256) chunks.push(Uint8Array.of(0xd9, bytes.length));
    else if (bytes.length < 65_536) length(0xda, bytes.length, 2);
    else length(0xdb, bytes.length, 4);
    chunks.push(bytes);
  };
  byte(input.language ? 0x85 : 0x84);
  string('text'); string(input.text);
  string('format'); string('mp3');
  string('references'); byte(0x91); byte(0x82);
  string('audio'); const audio = Buffer.from(input.reference.audio, 'base64');
  length(0xc6, audio.length, 4); chunks.push(audio);
  string('text'); string(input.reference.transcript);
  string('prosody'); byte(0x81); string('speed');
  const speed = new Uint8Array(9); speed[0] = 0xcb;
  new DataView(speed.buffer).setFloat64(1, Math.max(0.5, Math.min(2, input.speed)));
  chunks.push(speed);
  if (input.language) { string('language'); string(input.language); }
  const body = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0; for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
  return body;
}

/** A word as the speech service timed it, in seconds from the audio's start. */
export type SpokenWord = { word: string; start: number; end: number };

const FISH_AUDIO_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Reads Fish's `/v1/tts/stream/with-timestamp` server-sent events. Audio
 * arrives in order across events. Each text chunk (`chunk_seq`) sends
 * alignment snapshots that replace earlier ones, with word times relative to
 * the chunk's `chunk_audio_offset_sec`. Words are returned only when every
 * chunk that carried audio has a snapshot; otherwise the caller falls back to
 * its own alignment.
 */
export async function readFishTimedSpeech(body: ReadableStream<Uint8Array>): Promise<{ audio: Buffer; words?: SpokenWord[] }> {
  const audio: Buffer[] = [];
  let bytes = 0;
  const chunks = new Map<number, SpokenWord[] | null>();
  const readEvent = (data: string) => {
    // Do not surface parser errors: they may quote private input.
    let event: Record<string, unknown>;
    try { event = JSON.parse(data); } catch { throw new Error('Fish Audio returned invalid timing data'); }
    if (typeof event.audio_base64 !== 'string') return;
    const piece = Buffer.from(event.audio_base64, 'base64');
    bytes += piece.byteLength;
    if (bytes > FISH_AUDIO_MAX_BYTES) throw new Error('Fish Audio response exceeded the audio size limit');
    audio.push(piece);
    // Audio with no chunk to time it against leaves the clip untimed.
    const seq = Number.isInteger(event.chunk_seq) ? event.chunk_seq as number : -1;
    const offset = event.chunk_audio_offset_sec as number;
    const segments = (event.alignment as { segments?: unknown } | null)?.segments;
    // Fish sends no segments for text it could not time.
    const words = seq >= 0 && Array.isArray(segments) && segments.length > 0 && Number.isFinite(offset) && segments.every((segment) =>
      typeof segment?.text === 'string' && Number.isFinite(segment.start) && Number.isFinite(segment.end))
      ? segments.map((segment) => ({ word: segment.text, start: segment.start + offset, end: segment.end + offset }))
      : null;
    // A newer snapshot replaces the chunk's timings; an event without one keeps them.
    if (event.alignment != null || !chunks.has(seq)) chunks.set(seq, words);
  };
  const decoder = new TextDecoder();
  const reader = body.getReader();
  // A long event arrives over many reads: keep its unfinished line in pieces
  // and join them once, when the line ends.
  let partial: string[] = [];
  let partialLength = 0;
  let data: string | null = null;
  let type = 'message';
  // Base64 is a third larger than the audio it carries.
  const checkSize = (length: number) => {
    if (length > FISH_AUDIO_MAX_BYTES * 1.5) throw new Error('Fish Audio response exceeded the audio size limit');
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const text = decoder.decode(value, { stream: !done }) + (done ? '\n\n' : '');
      let start = 0;
      for (let newline = text.indexOf('\n'); newline >= 0; newline = text.indexOf('\n', start)) {
        const line = (partial.join('') + text.slice(start, newline)).replace(/\r$/, '');
        partial = [];
        partialLength = 0;
        start = newline + 1;
        checkSize(line.length + (data?.length ?? 0));
        if (line.startsWith('data:')) data = data === null ? line.slice(5).replace(/^ /, '') : `${data}\n${line.slice(5).replace(/^ /, '')}`;
        else if (line.startsWith('event:')) type = line.slice(6).trim();
        else if (!line) {
          // Fish reports a failure mid-stream as an error event. Do not quote it.
          if (type === 'error') throw new Error('Fish Audio failed while generating speech');
          if (type === 'message' && data !== null) readEvent(data);
          data = null;
          type = 'message';
        }
      }
      if (start < text.length) {
        partial.push(text.slice(start));
        partialLength += text.length - start;
      }
      checkSize(partialLength + (data?.length ?? 0));
      if (done) break;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (!bytes) throw new Error('Fish Audio returned no audio');
  const timed = [...chunks.entries()].sort(([a], [b]) => a - b).map(([, words]) => words);
  return {
    audio: Buffer.concat(audio, bytes),
    ...(timed.every((words) => words) ? { words: timed.flatMap((words) => words!) } : {}),
  };
}
