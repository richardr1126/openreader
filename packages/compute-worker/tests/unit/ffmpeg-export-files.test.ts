import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { expect, test, vi } from 'vitest';
import { getCbrSilenceSecond } from '@openreader/tts/audio-format';
import { getFFmpegPath } from '@openreader/tts/ffmpeg-bin';
import { runFfmpegExport } from '../../src/jobs/playback/ffmpeg-export';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

test.each(['mp3', 'm4b'] as const)('aborts %s export only after FFmpeg closes', async (format) => {
  const workDir = await mkdtemp(join(tmpdir(), 'openreader-export-abort-'));
  try {
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
    let notifySpawn!: () => void;
    const spawned = new Promise<void>((resolve) => { notifySpawn = resolve; });
    vi.mocked(spawn).mockImplementationOnce(() => {
      notifySpawn();
      return child as unknown as ChildProcess;
    });
    const controller = new AbortController();
    const reason = new Error('export cancelled');
    let settled = false;
    const result = runFfmpegExport({
      inputPath: join(workDir, 'input.pcm'), outputPath: join(workDir, `output.${format}`),
      workDir, format, usePcm: true, speed: 1, title: 'test', chapters: [], signal: controller.signal,
    }).then(() => { settled = true; }, (error: unknown) => { settled = true; return error; });
    await spawned;
    expect(spawn).toHaveBeenLastCalledWith(expect.any(String), expect.any(Array),
      expect.objectContaining({ signal: controller.signal, killSignal: 'SIGKILL' }));
    controller.abort(reason);
    child.emit('error', new Error('AbortError'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    child.emit('close', null, 'SIGKILL');
    expect(await result).toBe(reason);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test.each(['mp3', 'm4b'] as const)('creates a decodable speed-adjusted %s using files', async (format) => {
  const workDir = await mkdtemp(join(tmpdir(), 'openreader-export-test-'));
  try {
    const inputPath = join(workDir, 'input.mp3');
    const outputPath = join(workDir, `output.${format}`);
    await writeFile(inputPath, await getCbrSilenceSecond());
    await runFfmpegExport({ inputPath, outputPath, workDir, format, speed: 1.5,
      title: 'Audiobook test', chapters: [{ title: 'Chapter 1', startMs: 0, endMs: 667 }] });
    expect((await stat(outputPath)).size).toBeGreaterThan(100);
    const decoded = spawnSync(getFFmpegPath(), ['-v', 'error', '-i', outputPath, '-f', 'null', '-'], { encoding: 'utf8' });
    expect(decoded.status, decoded.stderr).toBe(0);
    expect(decoded.stderr).toBe('');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}, 15_000);
