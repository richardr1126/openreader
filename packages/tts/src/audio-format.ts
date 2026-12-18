import { spawn } from 'child_process';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { getFFmpegPath } from './ffmpeg-bin';
import { ttsLogger } from './logger';

export type SniffedAudioFormat = 'mp3' | 'wav' | 'ogg' | 'flac' | 'aac' | 'unknown';

/**
 * The single MP3 encoding profile every TTS segment is normalized to. Progressive
 * playback concatenates per-segment MP3s into one stream that the browser must be
 * able to seek (so post-generation `playbackRate` works, especially on Safari).
 *
 * Seekability requires the concatenated stream to be byte↔time linear, which holds
 * iff every segment shares:
 *  - a constant bitrate (CBR) — VBR breaks the linear byte→time mapping; with CBR
 *    the browser computes `duration = Content-Length / (bitrate/8)` from the first
 *    frame and seeks by `byte = time × (bitrate/8)`, so no Xing header is needed;
 *  - the same sample rate and channel count — a decoder reads these from the first
 *    frame of the concatenated stream and a mid-stream change garbles the audio.
 *
 * 44.1 kHz mono @ 128 kbps CBR keeps speech clean (the prior VBR q2 profile guarded
 * against low-bitrate high-frequency fatigue; 128k CBR stays comfortably above that)
 * while making the stream seekable. Document export serves this same CBR MP3.
 */
export const STREAM_AUDIO_PROFILE = {
  sampleRateHz: 44100,
  channels: 1,
  bitrateKbps: 128,
} as const;

/** Constant bytes per second of audio for {@link STREAM_AUDIO_PROFILE} (CBR ⇒ linear). */
export const STREAM_AUDIO_BYTES_PER_SECOND = (STREAM_AUDIO_PROFILE.bitrateKbps * 1000) / 8;

/** Samples per MPEG-1 Layer III frame (fixed by the format). */
export const MP3_FRAME_SAMPLES = 1152;

/**
 * Exact decoded duration of one {@link STREAM_AUDIO_PROFILE} MP3 frame. A CBR MP3
 * frame is indivisible: it decodes to exactly this many ms regardless of byte
 * count, and slicing a stream mid-frame drops the partial frame on decode. So any
 * silence we synthesize must be measured in *whole frames* to stay byte↔time
 * accurate — see {@link parseMp3FrameLengths} / {@link cumulativeCbrFrameBytes}.
 */
export const MP3_FRAME_DURATION_MS = (MP3_FRAME_SAMPLES / STREAM_AUDIO_PROFILE.sampleRateHz) * 1000;

/**
 * How much later {@link transcodeToMp3}'s output starts than its input: LAME's
 * encoder delay (576 samples) plus the MP3 decoder's (529), measured with a
 * click. The stream has no Xing/LAME header to tell a player to trim it, so
 * timings measured on the source audio move by this much to match playback.
 */
export const MP3_ENCODER_DELAY_SEC = 1105 / STREAM_AUDIO_PROFILE.sampleRateHz;

// MPEG-1 tables (we only ever parse our own STREAM_AUDIO_PROFILE output).
const MPEG1_L3_BITRATES_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG1_SAMPLE_RATES_HZ = [44100, 48000, 32000, 0];

/**
 * Walk an MPEG-1 Layer III buffer frame by frame and return each frame's byte
 * length (417 or 418 at 128 kbps/44.1 kHz — the CBR padding bit alternates to hold
 * the average bitrate). Skips a leading ID3v2 tag if present. Used to lay out and
 * emit silence on exact frame boundaries so its decoded duration equals the byte
 * length the grid advertises.
 */
export function parseMp3FrameLengths(buffer: Buffer): number[] {
  const lengths: number[] = [];
  let offset = 0;
  if (buffer.length >= 10 && buffer.toString('ascii', 0, 3) === 'ID3') {
    const tagSize =
      ((buffer[6] & 0x7f) << 21)
      | ((buffer[7] & 0x7f) << 14)
      | ((buffer[8] & 0x7f) << 7)
      | (buffer[9] & 0x7f);
    offset = 10 + tagSize;
  }
  while (offset + 4 <= buffer.length) {
    // Frame sync: 11 set bits.
    if (buffer[offset] !== 0xff || (buffer[offset + 1] & 0xe0) !== 0xe0) {
      offset += 1;
      continue;
    }
    const version = (buffer[offset + 1] >> 3) & 0x03; // 3 = MPEG-1
    const layer = (buffer[offset + 1] >> 1) & 0x03; // 1 = Layer III
    const bitrateIdx = (buffer[offset + 2] >> 4) & 0x0f;
    const sampleRateIdx = (buffer[offset + 2] >> 2) & 0x03;
    const padding = (buffer[offset + 2] >> 1) & 0x01;
    const bitrateKbps = MPEG1_L3_BITRATES_KBPS[bitrateIdx];
    const sampleRateHz = MPEG1_SAMPLE_RATES_HZ[sampleRateIdx];
    if (version !== 0x03 || layer !== 0x01 || !bitrateKbps || !sampleRateHz) {
      offset += 1; // Not a frame we understand — resync at the next byte.
      continue;
    }
    const frameLength = Math.floor((144000 * bitrateKbps) / sampleRateHz) + padding;
    if (frameLength <= 0 || offset + frameLength > buffer.length) break;
    lengths.push(frameLength);
    offset += frameLength;
  }
  return lengths;
}

/**
 * Total bytes occupied by the first `frameCount` frames of a CBR silence buffer,
 * cycling the frame-length table. Because each frame is whole, this is the *exact*
 * byte length to advertise (and emit) for `frameCount` frames of silence, so the
 * decoded duration (`frameCount × MP3_FRAME_DURATION_MS`) matches the byte grid.
 */
export function cumulativeCbrFrameBytes(frameLengths: number[], frameCount: number): number {
  if (frameLengths.length === 0 || frameCount <= 0) return 0;
  const n = frameLengths.length;
  const cycleBytes = frameLengths.reduce((sum, len) => sum + len, 0);
  const fullCycles = Math.floor(frameCount / n);
  const remainder = frameCount % n;
  let bytes = fullCycles * cycleBytes;
  for (let i = 0; i < remainder; i += 1) bytes += frameLengths[i];
  return bytes;
}

let cachedSilenceFrameLengths: Promise<number[]> | null = null;

/**
 * Frame-length table of {@link getCbrSilenceSecond}, parsed once and cached. Lets
 * the audio stream size and emit silence in whole frames (no mid-frame cuts).
 */
export function getCbrSilenceFrameLengths(): Promise<number[]> {
  if (!cachedSilenceFrameLengths) {
    cachedSilenceFrameLengths = getCbrSilenceSecond()
      .then((buffer) => parseMp3FrameLengths(buffer))
      .catch((error) => {
        cachedSilenceFrameLengths = null; // allow retry
        throw error;
      });
  }
  return cachedSilenceFrameLengths;
}

/**
 * Detect an audio container/codec from a buffer's leading bytes (magic numbers).
 *
 * Biased toward only reporting `mp3` when we are confident, so the common path
 * (a real mp3 from the upstream) skips transcoding, while anything ambiguous is
 * normalized through ffmpeg rather than mislabeled as mp3.
 */
export function sniffAudioFormat(buffer: Buffer): SniffedAudioFormat {
  if (buffer.length < 4) return 'unknown';

  // RIFF....WAVE
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer.length >= 12 &&
    buffer[8] === 0x57 && buffer[9] === 0x41 && buffer[10] === 0x56 && buffer[11] === 0x45
  ) {
    return 'wav';
  }

  // OggS
  if (buffer[0] === 0x4f && buffer[1] === 0x67 && buffer[2] === 0x67 && buffer[3] === 0x53) {
    return 'ogg';
  }

  // fLaC
  if (buffer[0] === 0x66 && buffer[1] === 0x4c && buffer[2] === 0x61 && buffer[3] === 0x43) {
    return 'flac';
  }

  // ID3-tagged mp3 (the ID3v2 header is 10 bytes: "ID3" + version + flags + size).
  if (buffer.length >= 10 && buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) {
    return 'mp3';
  }

  // MPEG/AAC frame sync: 11 bits set (0xFFE_). Validate the rest of the 4-byte
  // header so we only claim mp3 on a plausibly-valid frame; ambiguous bytes fall
  // through to ffmpeg normalization. Disambiguate mp3 vs ADTS-AAC via the layer
  // bits — mp3 never uses layer `00`, ADTS always does.
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) {
    const layerBits = (buffer[1] >> 1) & 0x03;
    if (layerBits === 0) return 'aac';
    const versionBits = (buffer[1] >> 3) & 0x03;    // 0b01 is reserved/invalid
    const bitrateBits = (buffer[2] >> 4) & 0x0f;     // 0b1111 is the "bad" index
    const sampleRateBits = (buffer[2] >> 2) & 0x03;  // 0b11 is reserved
    if (versionBits === 1 || bitrateBits === 0x0f || sampleRateBits === 3) {
      return 'unknown';
    }
    return 'mp3';
  }

  return 'unknown';
}

function spawnFfmpegToBuffer(
  args: string[], signal?: AbortSignal, consumeOutput?: (chunk: Buffer) => void,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('ABORTED'));
      return;
    }

    let finished = false;
    const child = spawn(getFFmpegPath(), args);
    let processError: Error | null = null;
    const stdoutChunks: Buffer[] = [];
    let stderr = '';
    const settle = (error: Error | null) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(Buffer.concat(stdoutChunks));
    };
    const onAbort = () => {
      processError = new Error('ABORTED');
      try {
        child.kill('SIGKILL');
      } catch {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (consumeOutput) consumeOutput(chunk);
      else stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('close', (code) => {
      settle(processError ?? (code === 0 ? null : new Error(`ffmpeg transcode exited with code ${code}: ${stderr.slice(-500)}`)));
    });
    child.on('error', (err) => { processError ??= err; });
  });
}

/**
 * Transcode an arbitrary audio buffer to a {@link STREAM_AUDIO_PROFILE} mp3 using
 * ffmpeg. The input is written to a temp file (ffmpeg needs seekable
 * input for some containers) and the mp3 is read back from a temp file.
 *
 * Emits CBR (`-b:a`), a fixed sample rate (`-ar`) and mono (`-ac`) so every segment
 * shares one byte↔time-linear profile and concatenates into a seekable stream — see
 * {@link STREAM_AUDIO_PROFILE}. `-write_xing 0` drops the Xing/Info header: for CBR
 * it carries no useful duration (we serve a known Content-Length), and a per-segment
 * Xing frame would decode as ~26ms of silence mid-stream, breaking gapless playback.
 */
export async function transcodeToMp3(buffer: Buffer, signal?: AbortSignal): Promise<Buffer> {
  let workDir: string | null = null;
  try {
    workDir = await mkdtemp(join(tmpdir(), 'openreader-tts-transcode-'));
    const inputPath = join(workDir, 'input');
    const outputPath = join(workDir, 'output.mp3');
    await writeFile(inputPath, buffer);

    await spawnFfmpegToBuffer(
      [
        '-nostdin',
        '-loglevel', 'error',
        '-y',
        '-i', inputPath,
        '-vn',
        '-c:a', 'libmp3lame',
        '-b:a', `${STREAM_AUDIO_PROFILE.bitrateKbps}k`,
        '-ar', String(STREAM_AUDIO_PROFILE.sampleRateHz),
        '-ac', String(STREAM_AUDIO_PROFILE.channels),
        '-write_xing', '0',
        '-f', 'mp3',
        outputPath,
      ],
      signal,
    );

    return await readFile(outputPath);
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** Native FLAC sample count from STREAMINFO. Zero means missing/unknown. */
export function readFlacSampleCount(buffer: Buffer): number {
  if (buffer.length <= 42 || buffer.toString('ascii', 0, 4) !== 'fLaC'
    || (buffer[4] & 0x7f) !== 0 || buffer.readUIntBE(5, 3) !== 34) return 0;
  // Low nibble at byte 21 followed by four bytes, safely within Number's range.
  return (buffer[21] & 0x0f) * 0x100000000 + buffer.readUInt32BE(22);
}

export function readFlacDurationMs(buffer: Buffer): number {
  const samples = readFlacSampleCount(buffer);
  if (!samples) throw new Error('FLAC segment has no sample count');
  const rate = buffer.readUIntBE(18, 3) >>> 4;
  if (!rate) throw new Error('FLAC segment has no sample rate');
  return Math.max(1, Math.round(samples * 1000 / rate));
}

/** Keep the written profile and the gap-fragment encoder in lockstep. */
function readPlaybackFlacProfile(buffer: Buffer) {
  const samples = readFlacSampleCount(buffer);
  if (!samples) throw new Error('FLAC segment has no sample count');
  const rate = buffer.readUIntBE(18, 3) >>> 4;
  const channels = ((buffer[20] >>> 1) & 7) + 1;
  const bits = (((buffer[20] & 1) << 4) | (buffer[21] >>> 4)) + 1;
  if (rate < 8_000 || rate > 192_000 || channels > 2 || (bits !== 16 && bits !== 24)) {
    throw new Error('This FLAC stream profile does not support playback fragments');
  }
  return { samples, rate, channels, bits };
}

/** Sample counts for standalone speech files, before any browser resampling. */
export type StandaloneSpeechAudio = { sampleRateHz: number; samples: number };

export function readWaveSpeechAudio(buffer: Buffer): StandaloneSpeechAudio | null {
  if (sniffAudioFormat(buffer) !== 'wav' || buffer.readUInt32LE(4) !== buffer.length - 8) return null;
  let profile: { sampleRateHz: number; frameBytes: number } | null = null;
  let dataBytes = 0;
  for (let offset = 12; offset < buffer.length;) {
    if (offset + 8 > buffer.length) return null;
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size & 1);
    if (offset > buffer.length) return null;
    if (id === 'fmt ') {
      if (profile || size < 16) return null;
      let codec = buffer.readUInt16LE(start);
      const channels = buffer.readUInt16LE(start + 2);
      const sampleRateHz = buffer.readUInt32LE(start + 4);
      const bytesPerSecond = buffer.readUInt32LE(start + 8);
      const frameBytes = buffer.readUInt16LE(start + 12);
      const bits = buffer.readUInt16LE(start + 14);
      if (codec === 0xfffe && size >= 40 && buffer.readUInt16LE(start + 16) >= 22
        && buffer.subarray(start + 26, start + 40).toString('hex') === '000000001000800000aa00389b71') {
        codec = buffer.readUInt16LE(start + 24);
      }
      if ((codec !== 1 || ![8, 16, 24, 32].includes(bits)) && (codec !== 3 || bits !== 32)) return null;
      if (channels < 1 || channels > 2 || sampleRateHz < 8000 || sampleRateHz > 96000
        || frameBytes !== channels * bits / 8 || bytesPerSecond !== sampleRateHz * frameBytes) return null;
      profile = { frameBytes, sampleRateHz };
    } else if (id === 'data') {
      if (!profile || dataBytes || !size) return null;
      dataBytes = size;
    }
  }
  if (!profile || !dataBytes || dataBytes % profile.frameBytes) return null;
  return { sampleRateHz: profile.sampleRateHz, samples: dataBytes / profile.frameBytes };
}

/** Ogg Opus granules are measured at 48 kHz, including the initial pre-skip.
 * Accept one complete logical stream, not a chained Ogg or a Vorbis file. */
export function readOggOpusSpeechAudio(buffer: Buffer): StandaloneSpeechAudio | null {
  let serial = 0;
  let sequence = 0;
  let preSkip = 0;
  for (let offset = 0; offset < buffer.length;) {
    if (offset + 27 > buffer.length || buffer.toString('ascii', offset, offset + 4) !== 'OggS'
      || buffer[offset + 4] !== 0) return null;
    const flags = buffer[offset + 5];
    const pageSerial = buffer.readUInt32LE(offset + 14);
    const pageSequence = buffer.readUInt32LE(offset + 18);
    const laces = buffer[offset + 26];
    const payload = offset + 27 + laces;
    if (!laces || payload > buffer.length || pageSequence !== sequence || (flags & ~7)) return null;
    let end = payload;
    for (let i = offset + 27; i < payload; i += 1) end += buffer[i];
    if (end > buffer.length) return null;
    if (!sequence) {
      if (flags !== 2 || laces !== 1 || end - payload < 19 || end - payload >= 255
        || buffer.toString('ascii', payload, payload + 8) !== 'OpusHead' || buffer[payload + 8] !== 1) return null;
      const channels = buffer[payload + 9];
      if (channels < 1 || channels > 2 || buffer[payload + 18] !== 0) return null;
      serial = pageSerial;
      preSkip = buffer.readUInt16LE(payload + 10);
    } else if (pageSerial !== serial || flags & 2) return null;
    sequence += 1;
    if (flags & 4) {
      if (end !== buffer.length || sequence < 3) return null;
      const granule = buffer.readBigUInt64LE(offset + 6);
      if (granule <= BigInt(preSkip) || granule > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      return { sampleRateHz: 48000, samples: Number(granule) - preSkip };
    }
    offset = end;
  }
  return null;
}

/** Store speech as FLAC without an intermediate MP3 encode. Use a seekable
 * output so FLAC has a real total-sample count in STREAMINFO. */
export async function transcodeToFlac(buffer: Buffer, signal?: AbortSignal): Promise<Buffer> {
  const workDir = await mkdtemp(join(tmpdir(), 'openreader-tts-flac-'));
  try {
    const inputPath = join(workDir, 'source');
    const outputPath = join(workDir, 'segment.flac');
    await writeFile(inputPath, buffer);
    if (readFlacSampleCount(buffer) > 0) {
      // A native FLAC with seekable duration needs no encode. Still validate
      // the frames before treating an upstream response as reusable.
      const { samples, channels } = readPlaybackFlacProfile(buffer);
      let decodedBytes = 0;
      await spawnFfmpegToBuffer([
        '-nostdin', '-loglevel', 'error', '-xerror', '-i', inputPath, '-map', '0:a:0',
        '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
      ], signal, (chunk) => { decodedBytes += chunk.length; });
      if (decodedBytes !== samples * channels * 2) {
        throw new Error('FLAC STREAMINFO sample count does not match decoded audio');
      }
      return buffer;
    }
    await spawnFfmpegToBuffer([
      '-nostdin', '-loglevel', 'error', '-y', '-i', inputPath, '-map', '0:a:0',
      '-c:a', 'flac', '-f', 'flac', outputPath,
    ], signal);
    const asset = await readFile(outputPath);
    readPlaybackFlacProfile(asset);
    return asset;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Decode each upstream piece directly, join it, and encode just the final FLAC.
 * Do not concatenate complete audio containers or make an intermediate MP3. */
export async function assembleFlacPlaybackAudio(chunks: Buffer[], pauseMs: number, signal?: AbortSignal): Promise<Buffer> {
  return assembleStandalonePlaybackAudio(chunks, pauseMs, 'flac', signal);
}

export async function assembleStandalonePlaybackAudio(
  chunks: readonly Buffer[], pauseMs: number, format: 'flac' | 'wav' | 'opus', signal?: AbortSignal,
): Promise<Buffer> {
  if (!chunks.length || !Number.isFinite(pauseMs) || pauseMs < 0) throw new Error('Invalid standalone segment source');
  if (format === 'flac' && chunks.length === 1 && pauseMs === 0) return transcodeToFlac(chunks[0], signal);
  const readProfile = format === 'opus' ? readOggOpusSpeechAudio : format === 'wav' ? readWaveSpeechAudio : null;
  const reuse = chunks.length === 1 && pauseMs === 0 && readProfile?.(chunks[0]);
  const dir = await mkdtemp(join(tmpdir(), 'openreader-tts-standalone-'));
  try {
    const args = ['-nostdin', '-loglevel', 'error', '-xerror', '-y'];
    for (let i = 0; i < chunks.length; i++) {
      const path = join(dir, String(i));
      await writeFile(path, chunks[i]);
      args.push('-i', path);
    }
    if (reuse) {
      // Container inspection is not packet validation. Decode to validate, but
      // return the original asset rather than encoding or writing a second copy.
      await spawnFfmpegToBuffer([...args, '-map', '0:a:0', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'], signal, () => {});
      return chunks[0];
    }
    const filter = chunks.length === 1 ? '[0:a:0]anull'
      : chunks.map((_, i) => `[${i}:a:0]`).join('') + `concat=n=${chunks.length}:v=0:a=1`;
    const encoding = format === 'opus'
      ? ['-c:a', 'libopus', '-ar', '48000', '-b:a', '64k', '-f', 'ogg']
      : format === 'wav' ? ['-c:a', 'pcm_s24le', '-f', 'wav'] : ['-c:a', 'flac', '-f', 'flac'];
    const output = join(dir, 'audio');
    await spawnFfmpegToBuffer([
      ...args, '-filter_complex', `${filter}${pauseMs ? `,apad=pad_dur=${pauseMs / 1000}` : ''}[audio]`,
      '-map', '[audio]', ...encoding, output,
    ], signal);
    const asset = await readFile(output);
    if (readProfile && !readProfile(asset)) throw new Error('Standalone narration output has no usable duration');
    if (format === 'flac') readPlaybackFlacProfile(asset);
    return asset;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export const AUDIOBOOK_PCM = { sampleRate: 44100, channels: 2, bytesPerSample: 3 } as const;

/** Export assembly format, never stored as a narration rendition. */
export async function decodeAudiobookPcm(buffer: Buffer, signal?: AbortSignal): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'openreader-export-pcm-'));
  try {
    const path = join(dir, 'source');
    await writeFile(path, buffer);
    return await spawnFfmpegToBuffer([
      '-nostdin', '-loglevel', 'error', '-xerror', '-i', path, '-map', '0:a:0',
      '-ar', String(AUDIOBOOK_PCM.sampleRate), '-ac', String(AUDIOBOOK_PCM.channels),
      '-c:a', 'pcm_s24le', '-f', 's24le', 'pipe:1',
    ], signal);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** A browser delivery wrapper, not a second cached audio encoding. */
export async function remuxFlacPlaybackSegment(buffer: Buffer, signal?: AbortSignal): Promise<Buffer> {
  if (buffer.subarray(0, 4).toString('ascii') !== 'fLaC') {
    throw new Error('The stored FLAC segment has an invalid header');
  }
  const workDir = await mkdtemp(join(tmpdir(), 'openreader-tts-flac-read-'));
  try {
    const source = join(workDir, 'segment.flac');
    await writeFile(source, buffer);
    return await spawnFfmpegToBuffer([
      '-nostdin', '-loglevel', 'error', '-i', source, '-map', '0:a:0',
      '-c:a', 'copy', '-strict', 'experimental', '-f', 'mp4',
      '-movflags', '+empty_moov+default_base_moof', 'pipe:1',
    ], signal);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Fill a failed playback slot without writing another stored audio object. */
export async function makeFlacPlaybackSilence(reference: Buffer, durationMs: number, signal?: AbortSignal): Promise<Buffer> {
  if (!Number.isFinite(durationMs) || durationMs < 1) throw new Error('Invalid FLAC silence duration');
  const { rate, channels, bits } = readPlaybackFlacProfile(reference);
  return spawnFfmpegToBuffer([
    '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', `anullsrc=r=${rate}:cl=${channels === 1 ? 'mono' : 'stereo'}`,
    '-t', String(durationMs / 1000), '-c:a', 'flac', '-sample_fmt', bits === 16 ? 's16' : 's32',
    '-bits_per_raw_sample', String(bits), '-strict', 'experimental', '-f', 'mp4',
    '-movflags', '+empty_moov+default_base_moof', 'pipe:1',
  ], signal);
}

/** Encode zero samples directly; don't materialize an intermediate WAV for a long gap. */
export async function makeOpusPlaybackSilence(durationMs: number, signal?: AbortSignal): Promise<Buffer> {
  if (!Number.isFinite(durationMs) || durationMs < 1) throw new Error('Invalid Opus silence duration');
  const asset = await spawnFfmpegToBuffer([
    '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono',
    '-t', String(durationMs / 1000), '-c:a', 'libopus', '-ar', '48000', '-b:a', '64k', '-f', 'ogg', 'pipe:1',
  ], signal);
  if (!readOggOpusSpeechAudio(asset)) throw new Error('Opus silence output has no usable duration');
  return asset;
}

let cachedSilenceSecond: Promise<Buffer> | null = null;

/**
 * One second of {@link STREAM_AUDIO_PROFILE} CBR silence, generated once via ffmpeg
 * and cached. Used to pad the tail of a progressive stream up to its advertised
 * Content-Length with *valid* MP3 frames (not zero bytes), so the browser decodes
 * cleanly to the end and fires `ended` rather than stalling on garbage. Because the
 * profile is CBR, this fixed buffer can be repeated/sliced to fill any byte length.
 */
export function getCbrSilenceSecond(signal?: AbortSignal): Promise<Buffer> {
  if (!cachedSilenceSecond) {
    cachedSilenceSecond = spawnFfmpegToBuffer(
      [
        '-nostdin',
        '-loglevel', 'error',
        '-f', 'lavfi',
        '-i', `anullsrc=r=${STREAM_AUDIO_PROFILE.sampleRateHz}:cl=mono`,
        '-t', '1',
        '-c:a', 'libmp3lame',
        '-b:a', `${STREAM_AUDIO_PROFILE.bitrateKbps}k`,
        '-ar', String(STREAM_AUDIO_PROFILE.sampleRateHz),
        '-ac', String(STREAM_AUDIO_PROFILE.channels),
        '-write_xing', '0',
        '-f', 'mp3',
        'pipe:1',
      ],
      signal,
    ).catch((error) => {
      // Don't cache a rejected promise — allow a later retry.
      cachedSilenceSecond = null;
      throw error;
    });
  }
  return cachedSilenceSecond;
}

/** Append only whole stream-profile frames (within half a frame of the requested pause). */
export async function appendCbrSilence(audio: Buffer, milliseconds: number, signal?: AbortSignal): Promise<Buffer> {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0 || audio.length === 0) return audio;
  signal?.throwIfAborted();
  const raw = await getCbrSilenceSecond(signal);
  signal?.throwIfAborted();
  const lengths = parseMp3FrameLengths(raw);
  if (!lengths.length) throw new Error('Could not create added-pause silence');
  const silence = raw.subarray(raw.length - lengths.reduce((sum, size) => sum + size, 0));
  let remaining = Math.round(Math.min(2000, milliseconds) / MP3_FRAME_DURATION_MS);
  const parts = [audio];
  while (remaining > 0) {
    const count = Math.min(remaining, lengths.length);
    parts.push(silence.subarray(0, cumulativeCbrFrameBytes(lengths, count)));
    remaining -= count;
  }
  return Buffer.concat(parts);
}

/**
 * Normalize a TTS buffer to a {@link STREAM_AUDIO_PROFILE} mp3. Every segment is
 * (re)encoded to the one CBR/sample-rate/channel profile — including inputs that
 * are already mp3 — because progressive playback concatenates these segments into a
 * single seekable stream and a provider's own mp3 (VBR, or a different bitrate /
 * sample rate / channel count) would break the byte↔time linearity that seeking and
 * post-generation `playbackRate` depend on. Segment audio is cached, so this one-time
 * transcode cost is amortized across every playback and MP3 export.
 */
export async function normalizeToMp3(
  buffer: Buffer,
  signal?: AbortSignal,
  context?: {
    provider: string;
    model: string;
    textLength: number;
    providerMs: number;
  },
): Promise<Buffer> {
  if (buffer.length === 0) return buffer;

  const normalizationStartedAt = Date.now();
  const format = sniffAudioFormat(buffer);
  const transcoded = await transcodeToMp3(buffer, signal);
  const normalizationMs = Date.now() - normalizationStartedAt;
  ttsLogger.info({
    event: 'tts.audio_format.normalized_to_mp3',
    sourceFormat: format,
    sourceBytes: buffer.length,
    outputBytes: transcoded.length,
    normalizationMs,
    ...(context ? {
      provider: context.provider,
      model: context.model,
      textLength: context.textLength,
      providerMs: context.providerMs,
      totalMs: context.providerMs + normalizationMs,
    } : {}),
  }, 'Normalized TTS audio to stream profile mp3');
  return transcoded;
}
