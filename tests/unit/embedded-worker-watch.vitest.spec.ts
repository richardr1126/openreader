import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, test } from 'vitest';
import { resolveEmbeddedWorkerLaunch } from '../../packages/bootstrap/src/embedded-worker.mjs';
import { terminateChild } from '../../packages/bootstrap/src/terminate-child.mjs';

describe('embedded development worker', () => {
  test.each(['shutdown', 'watcher crash'])('restarts source/shared edits, recovers from errors and handles %s', async (ending) => {
    const launch = resolveEmbeddedWorkerLaunch({ fromSource: true });
    const root = await mkdtemp(path.join(tmpdir(), 'openreader-worker-watch-'));
    const cwd = path.join(root, 'packages/compute-worker');
    const tts = path.join(root, 'packages/tts/src/value.ts');
    const config = path.join(root, 'packages/runtime-config/src/value.ts');
    const entry = path.join(cwd, 'src/server.ts');
    const asset = path.join(cwd, 'src/thread/assets/value.txt');
    const ignored = path.join(cwd, 'dist/server.js');
    for (const file of [entry, tts, config, asset, ignored]) {
      await mkdir(path.dirname(file), { recursive: true });
    }
    await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
    const source = (value: string) => `
      import { tts } from '../../tts/src/value.ts';
      import { config } from '../../runtime-config/src/value.ts';
      console.log(JSON.stringify({ pid: process.pid, value: '${value}', tts, config }));
      setInterval(() => {}, 1000);
    `;
    await writeFile(entry, source('initial'));
    await writeFile(tts, "export const tts = 'initial';");
    await writeFile(config, "export const config = 'initial';");
    await writeFile(asset, 'initial');

    const child = spawn(launch.cmd, launch.args, {
      cwd, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const exited = once(child, 'exit');
    const starts: Array<{ pid: number; value: string; tts: string; config: string }> = [];
    let output = '';
    let lines = '';
    child.stderr!.on('data', (chunk) => { output += chunk; });
    child.stdout!.on('data', (chunk) => {
      output += chunk;
      lines += chunk;
      const split = lines.split('\n');
      lines = split.pop()!;
      for (const line of split) {
        if (line.startsWith('{')) starts.push(JSON.parse(line));
      }
    });
    const waitForStart = async (count: number) => {
      await expect.poll(() => ({ count: starts.length, exited: child.exitCode }), {
        timeout: 8000, message: output,
      }).toEqual({ count, exited: null });
    };
    try {
      await waitForStart(1);
      await writeFile(entry, source('edited'));
      await waitForStart(2);
      expect(starts[1].value).toBe('edited');
      await writeFile(tts, "export const tts = 'edited';");
      await waitForStart(3);
      expect(starts[2].tts).toBe('edited');
      await writeFile(config, "export const config = 'edited';");
      await waitForStart(4);
      expect(starts[3].config).toBe('edited');
      await writeFile(asset, 'edited');
      await waitForStart(5);
      expect(new Set(starts.map(({ pid }) => pid)).size).toBe(5);

      // Generated output and web-only sources must not cause worker restarts.
      await mkdir(path.join(root, 'src'), { recursive: true });
      await writeFile(path.join(root, 'src/page.tsx'), 'web edit');
      await writeFile(ignored, 'generated output');
      await delay(500);
      expect(starts).toHaveLength(5);

      await writeFile(entry, 'invalid TypeScript {');
      await expect.poll(() => output, { timeout: 8000 }).toContain('Transform failed');
      await writeFile(entry, source('recovered'));
      await waitForStart(6);
      expect(starts[5].value).toBe('recovered');
      if (ending === 'watcher crash') {
        child.kill('SIGKILL');
        await exited;
        // Prove parent disconnect stops the worker independently of bootstrap
        // tree cleanup (Windows cannot taskkill a tree whose parent is gone).
        await expect.poll(() => starts.every(({ pid }) => {
          try { process.kill(pid, 0); return false; } catch { return true; }
        })).toBe(true);
      }
    } finally {
      await terminateChild(child, 'SIGTERM', 6000, true);
      await exited;
      try {
        for (const { pid } of starts) {
          expect(() => process.kill(pid, 0)).toThrow();
        }
      } finally {
        // Windows can briefly retain a handle after the processes have exited.
        // The filesystem retry must not give a leaking process time to exit.
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }, 30_000);
});

test('the real detached tsx watcher and its worker stop after bootstrap is killed', async () => {
  const launch = resolveEmbeddedWorkerLaunch({ fromSource: true });
  const root = await mkdtemp(path.join(tmpdir(), 'openreader-worker-parent-'));
  const entry = path.join(root, 'src/server.ts');
  const marker = path.join(root, 'closed');
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(entry, `
    import { writeFileSync } from 'node:fs';
    process.on('SIGTERM', () => {
      setTimeout(() => {
        writeFileSync(${JSON.stringify(marker)}, 'cleaned up');
        process.exit(0);
      }, 200);
    });
    console.log('worker:' + process.pid);
    setInterval(() => {}, 1000);
  `);

  const bootstrap = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process';
    const watcher = spawn(${JSON.stringify(launch.cmd)}, ${JSON.stringify(launch.args)}, {
      cwd: ${JSON.stringify(root)}, detached: process.platform !== 'win32',
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    console.log('watcher:' + watcher.pid);
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  const bootstrapExited = once(bootstrap, 'exit');
  let output = '';
  bootstrap.stdout!.on('data', (chunk) => { output += chunk; });
  bootstrap.stderr!.on('data', (chunk) => { output += chunk; });
  const readPid = (role: string) => Number(output.match(new RegExp(role + ':([0-9]+)'))?.[1]);
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  try {
    await expect.poll(() => readPid('worker'), { timeout: 8_000, message: output }).toBeGreaterThan(0);
    const watcher = readPid('watcher');
    const worker = readPid('worker');
    expect([watcher, worker].map(alive)).toEqual([true, true]);
    bootstrap.kill('SIGKILL');
    await bootstrapExited;
    await expect.poll(() => [watcher, worker].map(alive), { timeout: 8_000, message: output }).toEqual([false, false]);
    if (process.platform !== 'win32') {
      expect(await readFile(marker, 'utf8')).toBe('cleaned up');
    }
  } finally {
    for (const pid of [bootstrap.pid, readPid('watcher'), readPid('worker')]) {
      if (pid) try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    await bootstrapExited;
    // Windows can briefly retain a handle to the working directory even
    // after both fixture PIDs are gone. Keep the exit assertions independent.
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 20_000);
