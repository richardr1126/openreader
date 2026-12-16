#!/usr/bin/env node
// Verifies that an ffmpeg binary is licence-clean and can perform every operation
// OpenReader asks of it. The argument shapes mirror the callers:
//   packages/tts/src/audio-format.ts            stream transcode, CBR silence
//   packages/tts/src/probe.ts                   duration probe
//   packages/compute-worker/src/inference/whisper/align.ts   PCM decode
//   packages/compute-worker/src/jobs/playback/ffmpeg-export.ts  m4b and mp3 export
// Keep this list in step when a caller changes its ffmpeg arguments.
//
// Usage: node packaging/ffmpeg/smoke-test.mjs <path-to-ffmpeg> [--require-flac] [--require-opus]

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const FORBIDDEN_CONFIGURE_FLAGS = ['--enable-gpl', '--enable-nonfree'];

function run(ffmpeg, args) {
  const result = spawnSync(ffmpeg, ['-hide_banner', '-nostdin', ...args], { encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

function mustRun(ffmpeg, label, args) {
  const result = run(ffmpeg, args);
  if (result.status !== 0) {
    throw new Error(`${label} failed (exit ${result.status}):\n${result.stderr.slice(-1500)}`);
  }
  return result;
}

function assertNonEmpty(file, label) {
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) throw new Error(`${label} produced no output`);
}

/** Throws unless the binary's configure line is free of GPL and nonfree options. */
export function assertLgplBuild(ffmpeg) {
  const { stdout, stderr } = mustRun(ffmpeg, 'buildconf', ['-buildconf']);
  const configuration = `${stdout}\n${stderr}`;
  const found = FORBIDDEN_CONFIGURE_FLAGS.filter((flag) => configuration.includes(flag));
  if (found.length > 0) throw new Error(`ffmpeg is not an LGPL build: configured with ${found.join(', ')}`);
}

/** Runs the audio operations in scratch storage. Legacy pinned builds need no FLAC encoder. */
export function exerciseOperations(ffmpeg, { requireFlac = false, requireOpus = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openreader-ffmpeg-smoke-'));
  const file = (name) => path.join(dir, name);
  try {
    // A provider's WAV response.
    mustRun(ffmpeg, 'generate wav', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=24000:duration=3', '-c:a', 'pcm_s16le', file('input.wav')]);

    if (requireFlac) {
      mustRun(ffmpeg, 'FLAC encode', ['-loglevel', 'error', '-y', '-i', file('input.wav'), '-map', '0:a:0', '-vn', '-c:a', 'flac', '-f', 'flac', file('segment.flac')]);
      assertNonEmpty(file('segment.flac'), 'FLAC encode');
      mustRun(ffmpeg, 'decode original PCM', ['-loglevel', 'error', '-y', '-i', file('input.wav'), '-f', 's16le', file('before.raw')]);
      mustRun(ffmpeg, 'decode archived PCM', ['-loglevel', 'error', '-y', '-i', file('segment.flac'), '-f', 's16le', file('after.raw')]);
      assertNonEmpty(file('before.raw'), 'decode original PCM');
      if (!fs.readFileSync(file('before.raw')).equals(fs.readFileSync(file('after.raw')))) {
        throw new Error('FLAC encode/decode changed the PCM samples');
      }
      const fragmentedMp4 = ['-strict', 'experimental', '-f', 'mp4', '-movflags', '+empty_moov+default_base_moof'];
      mustRun(ffmpeg, 'FLAC playback remux', ['-loglevel', 'error', '-y', '-i', file('segment.flac'), '-map', '0:a:0',
        '-c:a', 'copy', ...fragmentedMp4, file('playback.mp4')]);
      mustRun(ffmpeg, 'decode FLAC playback', ['-loglevel', 'error', '-y', '-i', file('playback.mp4'), '-f', 's16le', file('playback.raw')]);
      if (!fs.readFileSync(file('before.raw')).equals(fs.readFileSync(file('playback.raw')))) {
        throw new Error('FLAC playback remux changed the PCM samples');
      }
      mustRun(ffmpeg, 'FLAC playback gap', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono',
        '-t', '0.25', '-c:a', 'flac', '-sample_fmt', 's16', '-bits_per_raw_sample', '16', ...fragmentedMp4, file('gap.mp4')]);
      mustRun(ffmpeg, 'decode FLAC playback gap', ['-loglevel', 'error', '-y', '-i', file('gap.mp4'), '-f', 's16le', file('gap.raw')]);
      const gap = fs.readFileSync(file('gap.raw'));
      if (gap.length !== 24000 * 0.25 * 2 || gap.some((byte) => byte !== 0)) {
        throw new Error('FLAC playback gap did not decode to the expected silence');
      }
      mustRun(ffmpeg, 'assemble split FLAC audio', ['-loglevel', 'error', '-y', '-i', file('input.wav'), '-i', file('input.wav'),
        '-filter_complex', '[0:a:0][1:a:0]concat=n=2:v=0:a=1,apad=pad_dur=0.25[audio]', '-map', '[audio]',
        '-c:a', 'flac', '-f', 'flac', file('joined.flac')]);
      mustRun(ffmpeg, 'decode split FLAC audio', ['-loglevel', 'error', '-y', '-i', file('joined.flac'), '-f', 's16le', file('joined.raw')]);
      const source = fs.readFileSync(file('before.raw'));
      if (!fs.readFileSync(file('joined.raw')).equals(Buffer.concat([source, source, gap]))) {
        throw new Error('FLAC assembly changed source samples or pause duration');
      }
      mustRun(ffmpeg, 'decode audiobook assembly', ['-loglevel', 'error', '-y', '-i', file('joined.flac'),
        '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s24le', '-f', 's24le', file('audiobook.pcm')]);
      mustRun(ffmpeg, 'encode audiobook from decoded assembly', ['-loglevel', 'error', '-y',
        '-f', 's24le', '-ar', '44100', '-ac', '2', '-i', file('audiobook.pcm'), '-c:a', 'aac', '-f', 'mp4', file('lossless-source.m4b')]);
      assertNonEmpty(file('lossless-source.m4b'), 'encode audiobook from decoded assembly');
    }

    if (requireOpus) {
      mustRun(ffmpeg, 'assemble and encode Ogg/Opus', [
        '-loglevel', 'error', '-xerror', '-y', '-i', file('input.wav'), '-i', file('input.wav'),
        '-filter_complex', '[0:a:0][1:a:0]concat=n=2:v=0:a=1,apad=pad_dur=0.25[audio]',
        '-map', '[audio]', '-c:a', 'libopus', '-ar', '48000', '-b:a', '64k', '-f', 'ogg', file('joined.opus'),
      ]);
      mustRun(ffmpeg, 'decode Ogg/Opus and check end trim', [
        '-loglevel', 'error', '-xerror', '-y', '-i', file('joined.opus'), '-c:a', 'pcm_s16le', '-f', 's16le', file('opus.raw'),
      ]);
      if (fs.statSync(file('opus.raw')).size !== 48000 * 6.25 * 2) {
        throw new Error('Ogg/Opus assembly did not preserve the expected trimmed duration');
      }
    }

    // audio-format.ts: normalize to the stream profile, and the CBR silence second.
    mustRun(ffmpeg, 'stream transcode', ['-loglevel', 'error', '-y', '-i', file('input.wav'), '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '1', '-write_xing', '0', '-f', 'mp3', file('segment.mp3')]);
    assertNonEmpty(file('segment.mp3'), 'stream transcode');
    mustRun(ffmpeg, 'cbr silence', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '1', '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '1', '-write_xing', '0', '-f', 'mp3', file('silence.mp3')]);
    assertNonEmpty(file('silence.mp3'), 'cbr silence');

    // probe.ts: ffmpeg -i <file> -f ffmetadata - (the duration is read from stderr).
    const probe = mustRun(ffmpeg, 'probe', ['-i', file('segment.mp3'), '-f', 'ffmetadata', '-']);
    if (!/Duration: \d{2}:\d{2}:\d{2}/.test(probe.stderr)) throw new Error('probe did not report a duration');

    // align.ts: decode to 16 kHz mono s16le for Whisper.
    mustRun(ffmpeg, 'whisper decode', ['-y', '-i', file('segment.mp3'), '-f', 's16le', '-ar', '16000', '-ac', '1', file('pcm.raw')]);
    assertNonEmpty(file('pcm.raw'), 'whisper decode');

    // ffmpeg-export.ts: m4b with chapters and a speed change, then mp3.
    fs.writeFileSync(file('chapters.txt'), ';FFMETADATA1\ntitle=Smoke\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1500\ntitle=One\n');
    mustRun(ffmpeg, 'm4b export', ['-loglevel', 'error', '-i', file('segment.mp3'), '-f', 'ffmetadata', '-i', file('chapters.txt'), '-filter:a', 'atempo=2,atempo=0.750000', '-vn', '-map', '0:a:0', '-codec:a', 'aac', '-b:a', '128k', '-map_metadata', '1', '-map_chapters', '1', '-f', 'mp4', '-brand', 'M4B ', '-movflags', '+faststart', file('book.m4b')]);
    assertNonEmpty(file('book.m4b'), 'm4b export');
    mustRun(ffmpeg, 'mp3 export', ['-loglevel', 'error', '-i', file('segment.mp3'), '-filter:a', 'atempo=1.250000', '-vn', '-codec:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3', file('book.mp3')]);
    assertNonEmpty(file('book.mp3'), 'mp3 export');

    // Provider responses arrive as AAC in MP4/ADTS too; decode the export back.
    mustRun(ffmpeg, 'aac decode', ['-y', '-i', file('book.m4b'), '-f', 's16le', '-ar', '16000', '-ac', '1', file('aac.raw')]);
    assertNonEmpty(file('aac.raw'), 'aac decode');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function smokeTestFfmpeg(ffmpeg, options) {
  assertLgplBuild(ffmpeg);
  exerciseOperations(ffmpeg, options);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [ffmpeg, ...flags] = process.argv.slice(2);
  if (!ffmpeg || flags.some(flag => flag !== '--require-flac' && flag !== '--require-opus')) {
    console.error('Usage: node packaging/ffmpeg/smoke-test.mjs <path-to-ffmpeg> [--require-flac] [--require-opus]');
    process.exit(2);
  }
  try {
    const requireFlac = flags.includes('--require-flac'), requireOpus = flags.includes('--require-opus');
    smokeTestFfmpeg(ffmpeg, { requireFlac, requireOpus });
    const extra = [requireFlac && 'FLAC round-trip', requireOpus && 'Ogg/Opus timing'].filter(Boolean).join(' and ');
    console.log(`[ffmpeg] ${ffmpeg}: LGPL build, OpenReader operations pass${extra ? `, including ${extra}` : ''}`);
  } catch (error) {
    console.error(`[ffmpeg] ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
