import { createHash, randomUUID } from 'crypto';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn } from 'child_process';
import * as ort from 'onnxruntime-node';
import { Tokenizer } from '@huggingface/tokenizers';
import JSZip from 'jszip';
import type { TTSAudioBuffer, TTSSentenceAlignment } from '../../api/types';
import { getFFmpegPath } from '@openreader/tts/ffmpeg-bin';
import { getOnnxThreadsPerJob } from '../../infrastructure/config';
import { resolveWorkerPath } from '../../worker-paths';
import { getComputeTimeoutConfig } from '../../infrastructure/config';
import {
  mapWordsToSentenceOffsets,
  type WhisperWord,
} from './timestamps';
import {
  buildWordsFromTimestampedTokens,
  extractTokenEndTimestamps,
} from './timestamps';
import {
  ensureWhisperModel,
  getWhisperModelPaths,
  resolveWhisperModelVariant,
  type WhisperModelVariant,
} from './model';
import {
  applyTokenSuppression,
  applyWhisperTimestampLogitsRules,
  argmax,
} from './decoder';
import type { ModelDownloadProgressHandler } from '../model-download';
import { alignWhisperWindow } from './whisper-thread';

export function buildGoertzelCoefficients(freqBins: number, fftSize: number): Float64Array {
  const coeffs = new Float64Array(freqBins);
  for (let k = 0; k < freqBins; k += 1) {
    coeffs[k] = 2 * Math.cos((2 * Math.PI * k) / fftSize);
  }
  return coeffs;
}

export function goertzelPower(samples: Float32Array, coeff: number): number {
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s0 = samples[i] + (coeff * s1) - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = (s1 * s1) + (s2 * s2) - (coeff * s1 * s2);
  return !Number.isFinite(power) || power < 0 ? 0 : power;
}

interface WhisperAlignmentOptions {
  timeoutMs?: number;
  lang?: string;
  onModelDownloadProgress?: ModelDownloadProgressHandler;
  shouldStart?: () => boolean | Promise<boolean>;
}

interface WhisperRuntime {
  variant: WhisperModelVariant;
  encoder: ort.InferenceSession;
  decoderMerged: ort.InferenceSession;
  decoderWithPast: ort.InferenceSession;
  tokenizer: Tokenizer;
  promptStartToken: number;
  defaultLanguageToken: number;
  transcribeToken: number;
  eosTokenId: number;
  noTimestampsTokenId: number;
  timestampBeginTokenId: number;
  maxInitialTimestampIndex: number;
  maxDecodeSteps: number;
  suppressTokens: Set<number>;
  beginSuppressTokens: Set<number>;
  alignmentHeads: Array<[number, number]>;
  prefillFetches: string[];
  stepFetches: string[];
  isMultilingual: boolean;
  decoderLayers: number;
  decoderAttentionHeads: number;
  decoderHeadDim: number;
  encoderSequenceLength: number;
}

type WhisperAlignmentState = {
  alignmentCache: Map<string, TTSSentenceAlignment[]>;
  alignmentInFlight: Map<string, Promise<TTSSentenceAlignment[]>>;
  runtimePromises: Map<WhisperModelVariant, Promise<WhisperRuntime>>;
  alignmentLaneTail: Promise<void>;
  officialMelFilters: Float32Array[] | null;
  emptyPastFeedsTemplates: Map<WhisperModelVariant, Record<string, ort.Tensor>>;
};

const WHISPER_ALIGNMENT_STATE_KEY = '__openreaderWhisperAlignmentStateV2';
const g = globalThis as typeof globalThis & Record<string, unknown>;
const state = (() => {
  const existing = g[WHISPER_ALIGNMENT_STATE_KEY] as WhisperAlignmentState | undefined;
  if (existing) {
    existing.alignmentLaneTail ??= Promise.resolve();
    return existing;
  }
  const created: WhisperAlignmentState = {
    alignmentCache: new Map<string, TTSSentenceAlignment[]>(),
    alignmentInFlight: new Map<string, Promise<TTSSentenceAlignment[]>>(),
    runtimePromises: new Map(),
    alignmentLaneTail: Promise.resolve(),
    officialMelFilters: null,
    emptyPastFeedsTemplates: new Map(),
  };
  g[WHISPER_ALIGNMENT_STATE_KEY] = created;
  return created;
})();
const alignmentCache = state.alignmentCache;
const alignmentInFlight = state.alignmentInFlight;
// Variants whose files were downloaded and verified in this process, so warm
// alignments skip rehashing the model. A failed check or an alignment window
// that fails for any reason but a timeout forgets the variant, so the next
// alignment verifies and repairs it.
const verifiedModelVariants = new Set<WhisperModelVariant>();
const ALIGNMENT_CACHE_MAX_ENTRIES = 256;
const ALIGNMENT_TIMEOUT_BUFFER_MS = 2_000;
const MIN_ALIGNMENT_TIMEOUT_MS = 5_000;
const MIN_FFMPEG_DECODE_TIMEOUT_MS = 10_000;
const MAX_FFMPEG_DECODE_TIMEOUT_MS = 60_000;

const SAMPLE_RATE = 16000;
const N_FFT = 400;
const HOP_LENGTH = 160;
const CHUNK_LENGTH_SECONDS = 30;
const N_SAMPLES = CHUNK_LENGTH_SECONDS * SAMPLE_RATE;
const N_FRAMES = N_SAMPLES / HOP_LENGTH;
const N_MELS = 80;
const MEL_FILTER_BINS = (N_FFT / 2) + 1;

const hannWindow = buildHannWindow(N_FFT);
const goertzelCoefficients = buildGoertzelCoefficients(MEL_FILTER_BINS, N_FFT);

const MEL_FILTERS_NPZ_PATH = resolveWorkerPath('inference', 'whisper', 'assets', 'mel_filters.npz');

function buildHannWindow(length: number): Float32Array {
  const window = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / length);
  }
  return window;
}

function parseNpyFloat32(bytes: Uint8Array): { shape: number[]; data: Float32Array } {
  if (bytes.length < 12) {
    throw new Error('Invalid NPY payload: too short');
  }
  const magic = String.fromCharCode(...bytes.slice(0, 6));
  if (magic !== '\u0093NUMPY') {
    throw new Error('Invalid NPY payload: missing magic header');
  }

  const major = bytes[6];
  const headerLength = major <= 1
    ? new DataView(bytes.buffer, bytes.byteOffset + 8, 2).getUint16(0, true)
    : new DataView(bytes.buffer, bytes.byteOffset + 8, 4).getUint32(0, true);
  const headerOffset = major <= 1 ? 10 : 12;
  const header = Buffer.from(bytes.slice(headerOffset, headerOffset + headerLength)).toString('latin1');

  const descrMatch = header.match(/'descr':\s*'([^']+)'/);
  if (!descrMatch || descrMatch[1] !== '<f4') {
    throw new Error(`Unsupported NPY dtype for mel filter: ${descrMatch?.[1] ?? 'unknown'}`);
  }

  const shapeMatch = header.match(/'shape':\s*\(([^)]+)\)/);
  if (!shapeMatch) {
    throw new Error('NPY payload missing shape metadata');
  }
  const shape = shapeMatch[1]
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) => Number(token))
    .filter((n) => Number.isFinite(n) && n > 0);

  const dataOffset = headerOffset + headerLength;
  const dataBytes = bytes.slice(dataOffset);
  const totalFloats = Math.floor(dataBytes.byteLength / 4);
  const data = new Float32Array(totalFloats);
  const view = new DataView(dataBytes.buffer, dataBytes.byteOffset, dataBytes.byteLength);
  for (let i = 0; i < totalFloats; i += 1) {
    data[i] = view.getFloat32(i * 4, true);
  }

  return { shape, data };
}

async function loadOfficialMelFilters(): Promise<Float32Array[]> {
  if (state.officialMelFilters) return state.officialMelFilters;

  const npzBytes = await readFile(MEL_FILTERS_NPZ_PATH);
  const zip = await JSZip.loadAsync(npzBytes);
  const mel80 = zip.file('mel_80.npy');
  if (!mel80) {
    throw new Error('OpenAI mel filter asset is missing mel_80.npy');
  }

  const raw = await mel80.async('uint8array');
  const parsed = parseNpyFloat32(raw);
  const [rows, cols] = parsed.shape;
  if (rows !== N_MELS || cols !== MEL_FILTER_BINS) {
    throw new Error(`Unexpected mel filter shape: [${rows}, ${cols}]`);
  }

  const filters: Float32Array[] = [];
  for (let row = 0; row < rows; row += 1) {
    const start = row * cols;
    filters.push(parsed.data.slice(start, start + cols));
  }

  state.officialMelFilters = filters;
  return filters;
}

function pcm16ToFloat32(buffer: Buffer): Float32Array {
  const view = new Int16Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 2));
  const out = new Float32Array(view.length);
  for (let i = 0; i < view.length; i += 1) {
    out[i] = view[i] / 32768;
  }
  return out;
}

function padOrTrimAudio(samples: Float32Array): Float32Array {
  // Always a new buffer: the window is handed to the Whisper thread, which
  // must not detach the whole decoded segment it was cut from.
  if (samples.length >= N_SAMPLES) return samples.slice(0, N_SAMPLES);

  const padded = new Float32Array(N_SAMPLES);
  padded.set(samples, 0);
  return padded;
}

function reflectPad(audio: Float32Array, pad: number): Float32Array {
  const out = new Float32Array(audio.length + (2 * pad));
  out.set(audio, pad);

  // Match PyTorch reflect padding (exclude edge sample).
  for (let i = 0; i < pad; i += 1) {
    out[pad - 1 - i] = audio[Math.min(audio.length - 1, i + 1)];
    out[pad + audio.length + i] = audio[Math.max(0, audio.length - 2 - i)];
  }

  return out;
}

function computeLogMelSpectrogram(audioSamples: Float32Array): ort.Tensor {
  if (!state.officialMelFilters) {
    throw new Error('Whisper mel filters not loaded');
  }

  const paddedAudio = reflectPad(audioSamples, N_FFT / 2);
  const stftFrames = N_FRAMES + 1;
  const frameCount = N_FRAMES;
  const freqBins = MEL_FILTER_BINS;

  const melSpec = Array.from({ length: N_MELS }, () => new Float32Array(frameCount));
  const frame = new Float32Array(N_FFT);
  const power = new Float32Array(freqBins);

  for (let frameIndex = 0; frameIndex < stftFrames; frameIndex += 1) {
    const offset = frameIndex * HOP_LENGTH;

    for (let i = 0; i < N_FFT; i += 1) {
      frame[i] = (paddedAudio[offset + i] ?? 0) * hannWindow[i];
    }

    for (let k = 0; k < freqBins; k += 1) {
      power[k] = goertzelPower(frame, goertzelCoefficients[k]);
    }

    if (frameIndex === stftFrames - 1) {
      continue;
    }

    for (let melIndex = 0; melIndex < N_MELS; melIndex += 1) {
      const filter = state.officialMelFilters[melIndex];
      let total = 0;
      for (let k = 0; k < freqBins; k += 1) {
        total += filter[k] * power[k];
      }
      melSpec[melIndex][frameIndex] = total;
    }
  }

  // Whisper normalization from openai/whisper/audio.py
  let globalMaxLog = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < N_MELS; i += 1) {
    for (let j = 0; j < frameCount; j += 1) {
      const logVal = Math.log10(Math.max(1e-10, melSpec[i][j]));
      if (logVal > globalMaxLog) globalMaxLog = logVal;
      melSpec[i][j] = logVal;
    }
  }

  const floorVal = globalMaxLog - 8.0;
  const flattened = new Float32Array(1 * N_MELS * frameCount);
  for (let i = 0; i < N_MELS; i += 1) {
    for (let j = 0; j < frameCount; j += 1) {
      const clamped = Math.max(melSpec[i][j], floorVal);
      flattened[(i * frameCount) + j] = (clamped + 4.0) / 4.0;
    }
  }

  return new ort.Tensor('float32', flattened, [1, N_MELS, frameCount]);
}

function getAlignmentTimeoutMs(whisperTimeoutMs: number): number {
  return Math.max(MIN_ALIGNMENT_TIMEOUT_MS, whisperTimeoutMs - ALIGNMENT_TIMEOUT_BUFFER_MS);
}

function getFfmpegDecodeTimeoutMs(whisperTimeoutMs: number): number {
  const halfBudgetMs = Math.floor(whisperTimeoutMs * 0.5);
  return Math.max(
    MIN_FFMPEG_DECODE_TIMEOUT_MS,
    Math.min(MAX_FFMPEG_DECODE_TIMEOUT_MS, halfBudgetMs),
  );
}

async function decodeToPcm16(inputPath: string, outputPath: string, whisperTimeoutMs: number): Promise<void> {
  const ffmpegDecodeTimeoutMs = getFfmpegDecodeTimeoutMs(whisperTimeoutMs);
  await new Promise<void>((resolve, reject) => {
    const ffmpeg = spawn(getFFmpegPath(), [
      '-y',
      '-i',
      inputPath,
      '-f',
      's16le',
      '-ar',
      String(SAMPLE_RATE),
      '-ac',
      '1',
      outputPath,
    ]);

    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ffmpeg.kill('SIGKILL');
    }, ffmpegDecodeTimeoutMs);
    ffmpeg.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    ffmpeg.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    ffmpeg.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`ffmpeg decode timed out after ${ffmpegDecodeTimeoutMs}ms`));
        return;
      }
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`ffmpeg decode failed with code ${code}: ${stderr}`));
      }
    });
  });
}

function parseLanguageCode(lang?: string): string | null {
  if (!lang) return null;
  const trimmed = lang.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.includes('-')) return trimmed.split('-')[0] || null;
  if (trimmed.includes('_')) return trimmed.split('_')[0] || null;
  return trimmed;
}

function tensorFromInt64(values: number[]): ort.Tensor {
  return new ort.Tensor('int64', BigInt64Array.from(values.map((v) => BigInt(v))), [1, values.length]);
}

function disposeTensor(tensor: ort.Tensor | undefined | null): void {
  if (!tensor) return;
  try {
    tensor.dispose();
  } catch {
    // Best-effort cleanup: ignore disposal errors during fallback path.
  }
}

function disposeTensorMap(tensors: Record<string, ort.Tensor>): void {
  for (const tensor of Object.values(tensors)) {
    disposeTensor(tensor);
  }
}

/**
 * Bound decoding by the text this window is expected to transcribe. A window
 * covers `share` of the segment audio, so it gets that share of the estimate
 * (with headroom for uneven pacing) rather than a fixed cap that silently
 * drops the tail words of a long segment.
 */
export function computeAdaptiveDecodeStepLimit(maxDecodeSteps: number, textHint?: string, share = 1): number {
  const normalized = (textHint ?? '').trim();
  if (!normalized) return Math.min(maxDecodeSteps, 96);

  const chars = normalized.length;
  const words = normalized.split(/\s+/).filter(Boolean).length;
  const estTokens = Math.max(words * 3, Math.ceil(chars / 2));
  const windowTokens = Math.ceil(estTokens * Math.min(1, Math.max(0, share) * 1.5));
  // Speech is rarely spread evenly across windows, so a dense window keeps at
  // least the former fixed cap; decoding still stops early at end-of-text.
  return Math.min(maxDecodeSteps, Math.max(128, windowTokens + 24));
}

const WINDOW_SPLIT_SEARCH_SAMPLES = 4 * SAMPLE_RATE;
const WINDOW_SPLIT_FRAME_SAMPLES = SAMPLE_RATE / 50;

/**
 * Whisper sees one 30 s window at a time. Longer segment audio is aligned in
 * consecutive windows, each ending at the quietest 20 ms frame of its last
 * few seconds so a cut falls between words rather than through one.
 */
export function planAlignmentWindows(sampleCount: number, samples?: Float32Array): Array<{ start: number; end: number }> {
  const windows: Array<{ start: number; end: number }> = [];
  let start = 0;
  while (sampleCount - start > N_SAMPLES) {
    const limit = start + N_SAMPLES;
    let end = limit;
    if (samples) {
      let quietest = Number.POSITIVE_INFINITY;
      for (let frameEnd = limit; frameEnd - WINDOW_SPLIT_FRAME_SAMPLES >= limit - WINDOW_SPLIT_SEARCH_SAMPLES;
        frameEnd -= WINDOW_SPLIT_FRAME_SAMPLES) {
        let energy = 0;
        for (let i = frameEnd - WINDOW_SPLIT_FRAME_SAMPLES; i < frameEnd; i += 1) energy += samples[i]! * samples[i]!;
        if (energy < quietest) {
          quietest = energy;
          end = frameEnd - Math.floor(WINDOW_SPLIT_FRAME_SAMPLES / 2);
        }
      }
    }
    windows.push({ start, end });
    start = end;
  }
  windows.push({ start, end: sampleCount });
  return windows;
}

const RESUME_MIN_REMAINING_SAMPLES = SAMPLE_RATE;
// -40 dBFS: TTS pauses sit near digital silence, speech sits well above it.
const RESUME_SPEECH_MEAN_SQUARE = 1e-4;
const MAX_WINDOW_CONTINUATIONS = 8;

/**
 * Whisper may emit end-of-text after a segment while speech remains later in
 * the same window. Like long-form Whisper, decoding then resumes from the last
 * decoded word; otherwise the trailing sentences of a segment get no timings.
 * Returns the sample to resume at, or null when the rest of the window is
 * short, silent, or decoding made no progress.
 */
export function findAlignmentResumeSample(
  window: { start: number; end: number },
  lastWordEndSec: number | null,
  samples: Float32Array,
): number | null {
  if (lastWordEndSec === null || lastWordEndSec <= 0) return null;
  const resume = window.start + Math.round(lastWordEndSec * SAMPLE_RATE);
  if (window.end - resume < RESUME_MIN_REMAINING_SAMPLES) return null;
  for (let frameStart = resume; frameStart + WINDOW_SPLIT_FRAME_SAMPLES <= window.end;
    frameStart += WINDOW_SPLIT_FRAME_SAMPLES) {
    if (frameHasSpeech(samples, frameStart)) return resume;
  }
  return null;
}

const SPEECH_END_PADDING_SAMPLES = SAMPLE_RATE / 10;

function frameHasSpeech(samples: Float32Array, frameStart: number): boolean {
  let energy = 0;
  for (let i = frameStart; i < frameStart + WINDOW_SPLIT_FRAME_SAMPLES; i += 1) energy += samples[i]! * samples[i]!;
  return energy / WINDOW_SPLIT_FRAME_SAMPLES > RESUME_SPEECH_MEAN_SQUARE;
}

/**
 * Where speech ends in a window, plus a short pad. Word timing is aligned only
 * up to here: aligning across trailing silence drags the last word to the end
 * of the window, so it would highlight after the voice has stopped.
 */
export function findSpeechEndSample(window: { start: number; end: number }, samples: Float32Array): number {
  for (let frameStart = window.end - WINDOW_SPLIT_FRAME_SAMPLES; frameStart >= window.start;
    frameStart -= WINDOW_SPLIT_FRAME_SAMPLES) {
    if (frameHasSpeech(samples, frameStart)) {
      return Math.min(window.end, frameStart + WINDOW_SPLIT_FRAME_SAMPLES + SPEECH_END_PADDING_SAMPLES);
    }
  }
  return window.end;
}

const ALIGNMENT_TIMEOUT_MESSAGE = 'Whisper alignment timed out';

function assertWithinDeadline(deadlineMs: number, timeoutMs: number): void {
  if (Date.now() > deadlineMs) {
    throw new Error(`${ALIGNMENT_TIMEOUT_MESSAGE} after ${timeoutMs}ms`);
  }
}

function makeInFlightCoalesceKey(audioBuffer: TTSAudioBuffer, text: string, lang?: string): string {
  const bytes = new Uint8Array(audioBuffer);
  const span = 4096;
  const head = bytes.subarray(0, Math.min(span, bytes.length));
  const tailStart = Math.max(0, bytes.length - span);
  const tail = bytes.subarray(tailStart);
  return createHash('sha256')
    .update(text)
    .update('\0')
    .update(lang ?? '')
    .update('\0')
    .update(String(bytes.length))
    .update('\0')
    .update(head)
    .update('\0')
    .update(tail)
    .digest('hex');
}

function buildEmptyPastFeeds(runtime: WhisperRuntime) {
  const cached = state.emptyPastFeedsTemplates.get(runtime.variant);
  if (cached) return cached;

  const feeds: Record<string, ort.Tensor> = {};
  const emptyDecoderPast = new Float32Array(0);
  const emptyEncoderPast = new Float32Array(
    runtime.decoderAttentionHeads * runtime.encoderSequenceLength * runtime.decoderHeadDim,
  );

  for (let i = 0; i < runtime.decoderLayers; i += 1) {
    feeds[`past_key_values.${i}.decoder.key`] = new ort.Tensor(
      'float32', emptyDecoderPast, [1, runtime.decoderAttentionHeads, 0, runtime.decoderHeadDim],
    );
    feeds[`past_key_values.${i}.decoder.value`] = new ort.Tensor(
      'float32', emptyDecoderPast, [1, runtime.decoderAttentionHeads, 0, runtime.decoderHeadDim],
    );

    // First pass still expects encoder KV inputs in the merged decoder graph.
    feeds[`past_key_values.${i}.encoder.key`] = new ort.Tensor(
      'float32', emptyEncoderPast,
      [1, runtime.decoderAttentionHeads, runtime.encoderSequenceLength, runtime.decoderHeadDim],
    );
    feeds[`past_key_values.${i}.encoder.value`] = new ort.Tensor(
      'float32', emptyEncoderPast,
      [1, runtime.decoderAttentionHeads, runtime.encoderSequenceLength, runtime.decoderHeadDim],
    );
  }

  state.emptyPastFeedsTemplates.set(runtime.variant, feeds);
  return feeds;
}

/** Loads on the Whisper thread from files alignAudioWithText already downloaded. */
function getRuntime(language?: string): Promise<WhisperRuntime> {
  const variant = resolveWhisperModelVariant(language);
  return state.runtimePromises.get(variant) ?? loadRuntime(variant);
}

function loadRuntime(variant: WhisperModelVariant): Promise<WhisperRuntime> {
  const runtimePromise = (async () => {
    await loadOfficialMelFilters();
    const paths = getWhisperModelPaths(variant);

    const [configRaw, generationRaw, tokenizerJsonRaw, tokenizerConfigRaw] = await Promise.all([
      readFile(paths.configPath, 'utf8'),
      readFile(paths.generationConfigPath, 'utf8'),
      readFile(paths.tokenizerPath, 'utf8'),
      readFile(paths.tokenizerConfigPath, 'utf8'),
    ]);

    const config = JSON.parse(configRaw) as {
      decoder_start_token_id?: number;
      eos_token_id?: number;
      forced_decoder_ids?: Array<[number, number | null]>;
      decoder_layers?: number;
      decoder_attention_heads?: number;
      d_model?: number;
      max_source_positions?: number;
    };

    const generationConfig = JSON.parse(generationRaw) as {
      no_timestamps_token_id?: number;
      max_initial_timestamp_index?: number;
      suppress_tokens?: number[];
      begin_suppress_tokens?: number[];
      max_length?: number;
      alignment_heads?: Array<[number, number]>;
      is_multilingual?: boolean;
    };

    const tokenizer = new Tokenizer(JSON.parse(tokenizerJsonRaw), JSON.parse(tokenizerConfigRaw));
    const decoderLayers = Number(config.decoder_layers);
    const decoderAttentionHeads = Number(config.decoder_attention_heads);
    const dModel = Number(config.d_model);
    const encoderSequenceLength = Number(config.max_source_positions ?? 1500);
    if (!Number.isInteger(decoderLayers) || decoderLayers <= 0
      || !Number.isInteger(decoderAttentionHeads) || decoderAttentionHeads <= 0
      || !Number.isInteger(dModel) || dModel <= 0 || dModel % decoderAttentionHeads !== 0
      || !Number.isInteger(encoderSequenceLength) || encoderSequenceLength <= 0) {
      throw new Error(`Whisper ${variant} configuration has invalid decoder dimensions`);
    }

    const promptStartToken = Number(config.decoder_start_token_id ?? 50258);
    const eosTokenId = Number(config.eos_token_id ?? 50257);
    const noTimestampsTokenId = Number(generationConfig.no_timestamps_token_id ?? 50363);
    const timestampBeginTokenId = noTimestampsTokenId + 1;
    const maxInitialTimestampIndex = Number(generationConfig.max_initial_timestamp_index ?? 50);
    const configuredMaxDecodeSteps = Number(generationConfig.max_length ?? 448);
    // max_length counts every decoder position, including the prompt.
    const maxDecodeSteps = configuredMaxDecodeSteps - 4;
    const alignmentHeads = Array.isArray(generationConfig.alignment_heads)
      ? generationConfig.alignment_heads
        .filter((head): head is [number, number] => Array.isArray(head) && head.length === 2)
        .map(([layer, head]) => [Number(layer), Number(head)] as [number, number])
      : [];

    const forcedDecoder = Array.isArray(config.forced_decoder_ids) ? config.forced_decoder_ids : [];
    const defaultLanguageFromForced = forcedDecoder.find(([index, id]) => index === 1 && typeof id === 'number')?.[1] ?? null;
    const transcribeFromForced = forcedDecoder.find(([index, id]) => index === 2 && typeof id === 'number')?.[1] ?? null;

    const defaultLanguageToken = Number(defaultLanguageFromForced ?? tokenizer.token_to_id('<|en|>') ?? 50259);
    const transcribeToken = Number(transcribeFromForced ?? tokenizer.token_to_id('<|transcribe|>') ?? 50359);

    const onnxThreadsPerJob = getOnnxThreadsPerJob();
    const stableSessionOptions: ort.InferenceSession.SessionOptions = {
      executionProviders: ['cpu'],
      // Keep Whisper graph opts disabled: this quantized timestamped model can
      // fail session init under ORT QDQ transform passes (missing *_scale).
      graphOptimizationLevel: 'disabled',
      intraOpNumThreads: onnxThreadsPerJob,
      interOpNumThreads: 1,
      executionMode: 'sequential',
    };

    const encoder = await ort.InferenceSession.create(paths.encoderModelPath, stableSessionOptions);
    const decoderMerged = await ort.InferenceSession.create(paths.decoderMergedModelPath, stableSessionOptions);
    const decoderWithPast = await ort.InferenceSession.create(paths.decoderWithPastModelPath, stableSessionOptions);

    const alignmentLayers = [...new Set(alignmentHeads.map(([layer]) => layer))];
    const prefillFetches: string[] = ['logits'];
    const stepFetches: string[] = ['logits'];
    const mergedOutputNames = new Set(decoderMerged.outputNames);
    const withPastOutputNames = new Set(decoderWithPast.outputNames);

    for (let i = 0; i < decoderLayers; i += 1) {
      const decoderKey = `present.${i}.decoder.key`;
      const decoderValue = `present.${i}.decoder.value`;
      if (mergedOutputNames.has(decoderKey)) prefillFetches.push(decoderKey);
      if (mergedOutputNames.has(decoderValue)) prefillFetches.push(decoderValue);
      if (withPastOutputNames.has(decoderKey)) stepFetches.push(decoderKey);
      if (withPastOutputNames.has(decoderValue)) stepFetches.push(decoderValue);

      const encoderKey = `present.${i}.encoder.key`;
      const encoderValue = `present.${i}.encoder.value`;
      if (mergedOutputNames.has(encoderKey)) prefillFetches.push(encoderKey);
      if (mergedOutputNames.has(encoderValue)) prefillFetches.push(encoderValue);
    }

    for (const layer of alignmentLayers) {
      const key = `cross_attentions.${layer}`;
      if (mergedOutputNames.has(key)) prefillFetches.push(key);
      if (withPastOutputNames.has(key)) stepFetches.push(key);
    }

    return {
      variant,
      encoder,
      decoderMerged,
      decoderWithPast,
      tokenizer,
      promptStartToken,
      defaultLanguageToken,
      transcribeToken,
      eosTokenId,
      noTimestampsTokenId,
      timestampBeginTokenId,
      maxInitialTimestampIndex,
      maxDecodeSteps,
      suppressTokens: new Set((generationConfig.suppress_tokens ?? []).map((v) => Number(v))),
      beginSuppressTokens: new Set((generationConfig.begin_suppress_tokens ?? []).map((v) => Number(v))),
      alignmentHeads,
      prefillFetches,
      stepFetches,
      isMultilingual: generationConfig.is_multilingual !== false,
      decoderLayers,
      decoderAttentionHeads,
      decoderHeadDim: dModel / decoderAttentionHeads,
      encoderSequenceLength,
    };
  })().catch((error) => {
    state.runtimePromises.delete(variant);
    throw error;
  });

  state.runtimePromises.set(variant, runtimePromise);
  return runtimePromise;
}

function resolveLanguageToken(runtime: WhisperRuntime, lang?: string): number {
  const parsed = parseLanguageCode(lang);
  if (!parsed) return runtime.defaultLanguageToken;

  const candidate = runtime.tokenizer.token_to_id(`<|${parsed}|>`);
  return typeof candidate === 'number' ? candidate : runtime.defaultLanguageToken;
}

/** One window's words. Runs on the Whisper thread (whisper-thread-worker.mjs). */
export async function runWhisperOnnx(
  audioSamples: Float32Array,
  opts: { lang?: string; textHint?: string },
  numFrames: number,
  textShare: number,
  deadlineMs: number,
  timeoutMs: number,
): Promise<WhisperWord[]> {
  assertWithinDeadline(deadlineMs, timeoutMs);
  const runtime = await getRuntime(opts.lang);
  const decodeStepLimit = computeAdaptiveDecodeStepLimit(runtime.maxDecodeSteps, opts.textHint, textShare);
  const mel = computeLogMelSpectrogram(audioSamples);
  const encoderPast: Record<string, ort.Tensor> = {};
  const decoderPast: Record<string, ort.Tensor> = {};
  const crossAttentions: Record<string, ort.Tensor> = {};
  let encoderHidden: ort.Tensor | null = null;
  let outputs: Record<string, ort.Tensor> | null = null;

  try {
    const encoderOutputs = await runtime.encoder.run({
      input_features: mel,
    }, ['last_hidden_state']);
    encoderHidden = encoderOutputs.last_hidden_state;

    const promptTokens = runtime.isMultilingual
      ? [
          runtime.promptStartToken,
          resolveLanguageToken(runtime, opts.lang),
          runtime.transcribeToken,
        ]
      : [runtime.promptStartToken];

    const generated: number[] = [...promptTokens];
    const emptyPastFeeds = buildEmptyPastFeeds(runtime);
    type LayerChunk = {
      data: Float32Array;
      heads: number;
      seqLen: number;
      frames: number;
    };
    const selectedHeadsByLayer = new Map<number, number[]>();
    for (const [layer, head] of runtime.alignmentHeads) {
      const existing = selectedHeadsByLayer.get(layer) ?? [];
      if (!existing.includes(head)) existing.push(head);
      selectedHeadsByLayer.set(layer, existing);
    }
    for (const [layer, heads] of selectedHeadsByLayer) {
      heads.sort((a, b) => a - b);
      selectedHeadsByLayer.set(layer, heads);
    }
    const crossAttentionChunks = new Map<number, LayerChunk[]>();

    const captureCrossAttentions = (stepOutputs: Record<string, ort.Tensor>, prefill = false) => {
      for (const [layer, selectedHeads] of selectedHeadsByLayer) {
        const key = `cross_attentions.${layer}`;
        const tensor = stepOutputs[key];
        if (!tensor) continue;
        const [, , seqLen, frames] = tensor.dims;
        const data = tensor.data as Float32Array;
        const rowsToKeep = prefill ? seqLen : 1;
        const seqStart = prefill ? 0 : Math.max(0, seqLen - 1);
        const copied = new Float32Array(selectedHeads.length * rowsToKeep * frames);
        for (let h = 0; h < selectedHeads.length; h += 1) {
          const sourceHead = selectedHeads[h]!;
          for (let s = 0; s < rowsToKeep; s += 1) {
            const sourceSeq = seqStart + s;
            for (let f = 0; f < frames; f += 1) {
              const src = (((sourceHead * seqLen) + sourceSeq) * frames) + f;
              const dst = (((h * rowsToKeep) + s) * frames) + f;
              copied[dst] = data[src] ?? 0;
            }
          }
        }
        const list = crossAttentionChunks.get(layer) ?? [];
        list.push({ data: copied, heads: selectedHeads.length, seqLen: rowsToKeep, frames });
        crossAttentionChunks.set(layer, list);
      }
    };
    const beginIndex = promptTokens.length;

    // Prefill: run prompt in merged decoder (non-cache branch), identical to first
    // forward pass in transformers.js/transformers generation.
    const prefillInputIds = tensorFromInt64(generated);
    const prefillUseCacheBranch = new ort.Tensor('bool', Uint8Array.from([0]), [1]);
    const prefillFeeds: Record<string, ort.Tensor> = {
      input_ids: prefillInputIds,
      encoder_hidden_states: encoderHidden,
      use_cache_branch: prefillUseCacheBranch,
      ...emptyPastFeeds,
    };
    try {
      assertWithinDeadline(deadlineMs, timeoutMs);
      outputs = await runtime.decoderMerged.run(prefillFeeds, runtime.prefillFetches);
    } finally {
      disposeTensor(prefillInputIds);
      disposeTensor(prefillUseCacheBranch);
    }
    captureCrossAttentions(outputs, true);

    for (let i = 0; i < runtime.decoderLayers; i += 1) {
      encoderPast[`past_key_values.${i}.encoder.key`] = outputs[`present.${i}.encoder.key`];
      encoderPast[`past_key_values.${i}.encoder.value`] = outputs[`present.${i}.encoder.value`];
      decoderPast[`past_key_values.${i}.decoder.key`] = outputs[`present.${i}.decoder.key`];
      decoderPast[`past_key_values.${i}.decoder.value`] = outputs[`present.${i}.decoder.value`];
    }

    for (let step = 0; step < decodeStepLimit; step += 1) {
      assertWithinDeadline(deadlineMs, timeoutMs);
      if (!outputs) break;
      const logits = outputs.logits;
      const logitsData = logits.data as Float32Array;
      const vocabSize = logits.dims[2] ?? 0;
      const offset = logitsData.length - vocabSize;
      const lastLogits = logitsData.subarray(offset);

      applyTokenSuppression(lastLogits, runtime.suppressTokens);
      if (generated.length === beginIndex) {
        applyTokenSuppression(lastLogits, runtime.beginSuppressTokens);
      }
      applyWhisperTimestampLogitsRules({
        logits: lastLogits,
        generated,
        beginIndex,
        eosTokenId: runtime.eosTokenId,
        noTimestampsTokenId: runtime.noTimestampsTokenId,
        timestampBeginTokenId: runtime.timestampBeginTokenId,
        maxInitialTimestampIndex: runtime.maxInitialTimestampIndex,
      });

      const nextToken = argmax(lastLogits) ?? runtime.eosTokenId;
      generated.push(nextToken);
      if (nextToken === runtime.eosTokenId) break;

      const previousDecoderPast = { ...decoderPast };
      const stepInputIds = tensorFromInt64([nextToken]);
      const stepFeeds: Record<string, ort.Tensor> = {
        input_ids: stepInputIds,
        ...previousDecoderPast,
        ...encoderPast,
      };
      let nextOutputs: Record<string, ort.Tensor>;
      try {
        assertWithinDeadline(deadlineMs, timeoutMs);
        nextOutputs = await runtime.decoderWithPast.run(stepFeeds, runtime.stepFetches);
      } finally {
        disposeTensor(stepInputIds);
      }
      captureCrossAttentions(nextOutputs, false);

      for (let i = 0; i < runtime.decoderLayers; i += 1) {
        decoderPast[`past_key_values.${i}.decoder.key`] = nextOutputs[`present.${i}.decoder.key`];
        decoderPast[`past_key_values.${i}.decoder.value`] = nextOutputs[`present.${i}.decoder.value`];
      }

      disposeTensorMap(previousDecoderPast);
      disposeTensor(outputs.logits);
      for (const [name, tensor] of Object.entries(outputs)) {
        if (name.startsWith('cross_attentions.')) {
          disposeTensor(tensor);
        }
      }
      outputs = nextOutputs;
    }

    if (crossAttentionChunks.size === 0) {
      return [];
    }

    const remappedAlignmentHeads: Array<[number, number]> = runtime.alignmentHeads
      .map(([layer, head]) => {
        const selectedHeads = selectedHeadsByLayer.get(layer) ?? [];
        const remappedHead = selectedHeads.indexOf(head);
        if (remappedHead < 0) return null;
        return [layer, remappedHead] as [number, number];
      })
      .filter((pair): pair is [number, number] => pair !== null);

    for (let layer = 0; layer < runtime.decoderLayers; layer += 1) {
      const chunks = crossAttentionChunks.get(layer);
      if (!chunks || !chunks.length) continue;

      const heads = chunks[0].heads;
      const frames = chunks[0].frames;
      const concatSeqLen = chunks.reduce((sum, chunk) => sum + chunk.seqLen, 0);
      const merged = new Float32Array(1 * heads * concatSeqLen * frames);
      let seqOffset = 0;

      for (const chunk of chunks) {
        const { data, seqLen, frames: tensorFrames } = chunk;
        const copyFrames = Math.min(frames, tensorFrames);

        for (let h = 0; h < heads; h += 1) {
          for (let s = 0; s < seqLen; s += 1) {
            for (let f = 0; f < copyFrames; f += 1) {
              const src = (((h * seqLen) + s) * tensorFrames) + f;
              const dst = (((h * concatSeqLen) + (seqOffset + s)) * frames) + f;
              merged[dst] = data[src] ?? 0;
            }
          }
        }
        seqOffset += seqLen;
      }

      crossAttentions[`cross_attentions.${layer}`] = new ort.Tensor('float32', merged, [1, heads, concatSeqLen, frames]);
    }

    const tokenEndTimestamps = extractTokenEndTimestamps({
      crossAttentions,
      decoderLayers: runtime.decoderLayers,
      alignmentHeads: remappedAlignmentHeads,
      numFrames,
      numInputIds: promptTokens.length,
      timePrecision: 0.02,
      sequenceLength: generated.length,
    });

    const timedWords = buildWordsFromTimestampedTokens({
      tokens: generated,
      tokenEndTimestamps,
      tokenizer: runtime.tokenizer,
      eosTokenId: runtime.eosTokenId,
      promptLength: promptTokens.length,
      timestampBeginTokenId: runtime.timestampBeginTokenId,
      timePrecision: 0.02,
      language: parseLanguageCode(opts.lang) ?? 'english',
    });

    const maxSec = Math.max(0, numFrames * 0.02);
    return timedWords.map((word) => ({
      word: word.word,
      start: Math.min(maxSec, Math.max(0, word.startSec)),
      end: Math.min(maxSec, Math.max(0, word.endSec)),
    }));
  } finally {
    disposeTensor(mel);
    if (outputs?.logits) disposeTensor(outputs.logits);
    if (outputs) {
      for (const [name, tensor] of Object.entries(outputs)) {
        if (name.startsWith('cross_attentions.')) {
          disposeTensor(tensor);
        }
      }
    }
    disposeTensorMap(crossAttentions);
    disposeTensorMap(decoderPast);
    disposeTensorMap(encoderPast);
    disposeTensor(encoderHidden);
  }
}

export async function alignAudioWithText(
  audioBuffer: TTSAudioBuffer,
  text: string,
  cacheKey?: string,
  opts: WhisperAlignmentOptions = {},
): Promise<TTSSentenceAlignment[]> {
  if (!text.trim()) return [];
  const modelVariant = resolveWhisperModelVariant(opts.lang);
  const scopedCacheKey = cacheKey ? `${modelVariant}:${cacheKey}` : null;

  if (scopedCacheKey && alignmentCache.has(scopedCacheKey)) {
    const cached = alignmentCache.get(scopedCacheKey)!;
    alignmentCache.delete(scopedCacheKey);
    alignmentCache.set(scopedCacheKey, cached);
    return cached;
  }

  if (scopedCacheKey) {
    const inFlight = alignmentInFlight.get(scopedCacheKey);
    if (inFlight) return inFlight;
  }
  const inFlightKey = scopedCacheKey ?? makeInFlightCoalesceKey(audioBuffer, text, opts.lang);
  const shared = alignmentInFlight.get(inFlightKey);
  if (shared) return shared;

  const execute = async (): Promise<TTSSentenceAlignment[]> => {
    const whisperTimeoutMs = opts.timeoutMs ?? getComputeTimeoutConfig().whisperTimeoutMs;
    const alignmentTimeoutMs = getAlignmentTimeoutMs(whisperTimeoutMs);
    let tmpBase = '';
    let inputPath = '';
    let pcmPath = '';

    try {
      if (opts.shouldStart && !await opts.shouldStart()) return [];
      tmpBase = await mkdtemp(join(tmpdir(), 'openreader-whisper-'));
      inputPath = join(tmpBase, `${randomUUID()}-input.bin`);
      pcmPath = join(tmpBase, `${randomUUID()}-input.pcm16`);

      await writeFile(inputPath, Buffer.from(new Uint8Array(audioBuffer)));
      await decodeToPcm16(inputPath, pcmPath, whisperTimeoutMs);

      if (!verifiedModelVariants.has(modelVariant)) {
        await ensureWhisperModel({ variant: modelVariant, onProgress: opts.onModelDownloadProgress });
        verifiedModelVariants.add(modelVariant);
      }
      const pcmBytes = await readFile(pcmPath);
      const decodedSamples = pcm16ToFloat32(pcmBytes);
      const words: WhisperWord[] = [];
      const windows = planAlignmentWindows(decodedSamples.length, decodedSamples);
      // One shared deadline bounds the whole job, scaled by model invocations so
      // a long segment gets the same per-invocation budget as a short one.
      let timeoutMs = alignmentTimeoutMs * windows.length;
      let deadlineMs = Date.now() + timeoutMs;
      let continuations = 0;
      while (windows.length > 0) {
        const window = windows.shift()!;
        // A superseded run releases the alignment lane between windows.
        if (opts.shouldStart && !await opts.shouldStart()) return [];
        const windowSamples = decodedSamples.subarray(window.start, window.end);
        const alignedSamples = findSpeechEndSample(window, decodedSamples) - window.start;
        const frameCount = Math.max(1, Math.floor((alignedSamples / HOP_LENGTH) / 2));
        const offsetSec = window.start / SAMPLE_RATE;
        const windowWords = await alignWhisperWindow({
          samples: padOrTrimAudio(windowSamples),
          lang: opts.lang,
          textHint: text,
          numFrames: frameCount,
          textShare: windowSamples.length / Math.max(1, decodedSamples.length),
          deadlineMs,
          timeoutMs,
        }).catch((error: unknown) => {
          // Any failure but a slow run may mean the files changed since they were
          // verified; check (and repair) them next time.
          if (!(error instanceof Error && error.message.startsWith(ALIGNMENT_TIMEOUT_MESSAGE))) {
            verifiedModelVariants.delete(modelVariant);
          }
          throw error;
        });
        for (const word of windowWords) {
          words.push({ word: word.word, start: word.start + offsetSec, end: word.end + offsetSec });
        }
        const resume = continuations < MAX_WINDOW_CONTINUATIONS
          ? findAlignmentResumeSample(window, windowWords.at(-1)?.end ?? null, decodedSamples)
          : null;
        if (resume !== null) {
          continuations += 1;
          timeoutMs += alignmentTimeoutMs;
          deadlineMs += alignmentTimeoutMs;
          windows.unshift({ start: resume, end: window.end });
        }
      }
      const alignment = mapWordsToSentenceOffsets(text, words);
      const result: TTSSentenceAlignment[] = [alignment];

      if (scopedCacheKey) {
        if (alignmentCache.has(scopedCacheKey)) {
          alignmentCache.delete(scopedCacheKey);
        }
        alignmentCache.set(scopedCacheKey, result);
        while (alignmentCache.size > ALIGNMENT_CACHE_MAX_ENTRIES) {
          const oldest = alignmentCache.keys().next().value;
          if (!oldest) break;
          alignmentCache.delete(oldest);
        }
      }

      return result;
    } finally {
      if (tmpBase) {
        await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
      }
    }
  };
  // ONNX alignment is CPU- and memory-intensive. Keep one process-wide lane,
  // including across superseded playback runs, so a refill can prioritize new
  // audio without multiplying Whisper pressure on a constrained worker.
  const run = state.alignmentLaneTail.then(execute, execute);
  state.alignmentLaneTail = run.then(() => undefined, () => undefined);

  alignmentInFlight.set(inFlightKey, run);
  const clearInFlight = () => {
    if (alignmentInFlight.get(inFlightKey) === run) {
      alignmentInFlight.delete(inFlightKey);
    }
  };
  // `finally()` creates a second promise that rejects when `run` rejects. If
  // nobody observes that derived promise, a best-effort alignment timeout can
  // become a process-fatal unhandled rejection even when the caller catches
  // `run`. Handle both outcomes explicitly so cleanup never changes failure
  // ownership.
  void run.then(clearInFlight, clearInFlight);
  return run;
}
