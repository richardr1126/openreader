import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { getFFmpegPath } from '@openreader/tts/ffmpeg-bin';
import { AUDIOBOOK_PCM } from '@openreader/tts/audio-format';
import { groupExportChapters } from './export-chapters';
import type { TtsPlaybackSegmentInput } from './plan';
import type { OutlineEntry } from '@openreader/tts/chapters';

type ExportChapter = { title: string; startMs: number; endMs: number };

export function speedNeedsTranscode(speed: number): boolean {
  return Math.abs(speed - 1) >= 0.01;
}

function formatSpeedForFilename(speed: number): string {
  return Number.isInteger(speed) ? speed.toString() : speed.toFixed(1);
}

export function contentTypeForExportFormat(format: 'mp3' | 'm4b'): string {
  return format === 'm4b' ? 'audio/mp4' : 'audio/mpeg';
}

export function buildExportFilename(input: {
  documentId: string;
  speed: number;
  format: 'mp3' | 'm4b';
  chapterIndex?: number;
}): string {
  const speedSuffix = speedNeedsTranscode(input.speed) ? `-${formatSpeedForFilename(input.speed)}x` : '';
  const chapterSuffix = input.chapterIndex === undefined
    ? ''
    : `-chapter-${String(input.chapterIndex + 1).padStart(3, '0')}`;
  return `openreader-${input.documentId.slice(0, 12)}${chapterSuffix}${speedSuffix}.${input.format}`;
}

export function stripId3Tag(bytes: Buffer): Buffer {
  if (bytes.length < 10 || bytes.subarray(0, 3).toString('ascii') !== 'ID3') return bytes;
  const size = ((bytes[6] & 0x7f) << 21)
    | ((bytes[7] & 0x7f) << 14)
    | ((bytes[8] & 0x7f) << 7)
    | (bytes[9] & 0x7f);
  const end = 10 + size;
  return end > 0 && end < bytes.length ? bytes.subarray(end) : bytes;
}

function buildAtempoFilter(speed: number): string {
  const filters: string[] = [];
  let remaining = speed;
  while (remaining > 2) {
    filters.push('atempo=2');
    remaining /= 2;
  }
  while (remaining < 0.5) {
    filters.push('atempo=0.5');
    remaining /= 0.5;
  }
  filters.push(`atempo=${remaining.toFixed(6)}`);
  return filters.join(',');
}

function escapeFfmetadataValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '').replace(/=/g, '\\=').replace(/;/g, '\\;').replace(/#/g, '\\#');
}

export function buildExportChapters(input: {
  segments: TtsPlaybackSegmentInput[];
  durationsByOrdinal: Map<number, number>;
  outline?: readonly OutlineEntry[];
  /** A single-chapter download keeps its name from the complete plan. */
  chapterTitle?: string | null;
  speed: number;
}): ExportChapter[] {
  const requestedSpeed = Math.max(0.5, Math.min(3, Number.isFinite(input.speed) ? input.speed : 1));
  const speed = speedNeedsTranscode(requestedSpeed) ? requestedSpeed : 1;
  const chapters: ExportChapter[] = [];
  let cursorMs = 0;
  for (const group of groupExportChapters(input.segments, input.outline)) {
    const startMs = cursorMs;
    for (const ordinal of group.ordinals) {
      // Individual MP3 frames have fractional millisecond durations. Round
      // only the chapter boundaries, not every segment in a long book.
      cursorMs += Math.max(1, input.durationsByOrdinal.get(ordinal) ?? 1000);
    }
    chapters.push({
      title: input.chapterTitle ?? group.title,
      startMs: Math.max(0, Math.floor(startMs / speed)),
      endMs: Math.max(0, Math.floor(cursorMs / speed)),
    });
  }
  const last = chapters[chapters.length - 1];
  if (last) last.endMs = Math.max(0, Math.ceil(cursorMs / speed));
  return chapters.map((chapter, index, all) => ({
    ...chapter,
    endMs: Math.max(chapter.startMs + 1, Math.min(chapter.endMs, all[index + 1]?.startMs ?? chapter.endMs)),
  })).filter((chapter) => chapter.endMs > chapter.startMs);
}

function buildFfmetadata(input: { title: string; chapters: ExportChapter[] }): string {
  const lines = [';FFMETADATA1', `title=${escapeFfmetadataValue(input.title)}`];
  for (const chapter of input.chapters) {
    lines.push(
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      `START=${Math.max(0, Math.floor(chapter.startMs))}`,
      `END=${Math.max(0, Math.floor(chapter.endMs))}`,
      `title=${escapeFfmetadataValue(chapter.title)}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export async function runFfmpegExport(input: {
  inputPath: string;
  usePcm?: boolean;
  outputPath: string;
  workDir: string;
  format: 'mp3' | 'm4b';
  speed: number;
  title: string;
  chapters: ExportChapter[];
  signal?: AbortSignal;
}): Promise<void> {
  input.signal?.throwIfAborted();
  const executable = getFFmpegPath();
  const { inputPath, outputPath, workDir } = input;
  const metadataPath = join(workDir, 'chapters.ffmetadata');
  const args = ['-hide_banner', '-loglevel', 'error'];
  if (input.usePcm) args.push('-f', 's24le', '-ar', String(AUDIOBOOK_PCM.sampleRate), '-ac', String(AUDIOBOOK_PCM.channels));
  args.push('-i', inputPath);
  if (input.format === 'm4b') {
    await writeFile(metadataPath, buildFfmetadata({ title: input.title, chapters: input.chapters }), 'utf8');
    args.push('-f', 'ffmetadata', '-i', metadataPath);
  }
  if (speedNeedsTranscode(input.speed)) args.push('-filter:a', buildAtempoFilter(input.speed));
  if (input.format === 'm4b') {
    args.push('-vn', '-map', '0:a:0', '-codec:a', 'aac', '-b:a', '128k', '-map_metadata', '1', '-map_chapters', '1', '-f', 'mp4', '-brand', 'M4B ', '-movflags', '+faststart', outputPath);
  } else {
    args.push('-vn', '-codec:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3', outputPath);
  }
  const stderr: Buffer[] = [];
  input.signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, {
      stdio: ['ignore', 'ignore', 'pipe'], signal: input.signal, killSignal: 'SIGKILL',
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr.push(Buffer.from(chunk));
      if (stderr.length > 16) stderr.shift();
    });
    // Abort emits error before the process closes. Keep the input/output
    // files alive until FFmpeg has stopped and closed its descriptors.
    let childError: Error | undefined;
    child.on('error', (error) => { childError = error; });
    child.on('close', (code: number | null) => {
      if (input.signal?.aborted) {
        reject(input.signal.reason);
        return;
      }
      if (childError) {
        reject(childError);
        return;
      }
      if (code !== 0) {
        reject(new Error(`ffmpeg audiobook export failed with code ${code}: ${Buffer.concat(stderr).toString('utf8').slice(-500)}`));
        return;
      }
      resolve();
    });
  });
}
