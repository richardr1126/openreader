import childProcess, { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { terminateChild } from '../../packages/bootstrap/src/terminate-child.mjs';

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('Windows terminates the watcher tree rather than signalling only its parent', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const child = { pid: 41337, exitCode: null as number | null, signalCode: null, kill: vi.fn() };
  const killer = new EventEmitter();
  const launch = vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
    queueMicrotask(() => { child.exitCode = 0; killer.emit('exit', 0); });
    return killer as ChildProcess;
  });
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    await terminateChild(child, 'SIGTERM', 500, true);
    expect(launch).toHaveBeenCalledWith('taskkill', ['/pid', '41337', '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    launch.mockRestore();
  }
});

describe.skipIf(process.platform === 'win32')('bootstrap process-group shutdown', () => {
  test.each(['watcher exits first', 'watcher already exited', 'worker ignores SIGTERM'])(
    '%s', async (scenario) => {
      const root = await mkdtemp(path.join(tmpdir(), 'openreader-shutdown-'));
      const marker = path.join(root, 'finished');
      const worker = `
        import { writeFileSync } from 'node:fs';
        process.on('SIGTERM', () => {
          if (${JSON.stringify(scenario)} === 'worker ignores SIGTERM') return;
          setTimeout(() => { writeFileSync(${JSON.stringify(marker)}, 'graceful'); process.exit(0); }, 200);
        });
        console.log(process.pid);
        setInterval(() => {}, 1000);
      `;
      const monitor = spawn(process.execPath, ['--input-type=module', '-e', `
        import { spawn } from 'node:child_process';
        const child = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(worker)}], {stdio: ['ignore', 'pipe', 'ignore']});
        child.stdout.pipe(process.stdout);
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);
      `], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const exited = once(monitor, 'exit');
      const [chunk] = await once(monitor.stdout, 'data');
      const workerPid = Number(String(chunk).trim());
      try {
        expect(alive(workerPid)).toBe(true);
        if (scenario === 'watcher already exited') {
          monitor.kill('SIGKILL');
          await exited;
        }
        await terminateChild(monitor, 'SIGTERM', 500, true);
        await expect.poll(() => alive(workerPid)).toBe(false);
        if (scenario !== 'worker ignores SIGTERM') {
          expect(await readFile(marker, 'utf8')).toBe('graceful');
        }
      } finally {
        try { process.kill(-monitor.pid!, 'SIGKILL'); } catch {}
        await exited;
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
