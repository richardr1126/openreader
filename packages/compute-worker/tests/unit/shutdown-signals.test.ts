import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { test, expect } from 'vitest';

test.skipIf(process.platform === 'win32')('repeat shutdown signals let the worker finish closing', async () => {
  const require = createRequire(import.meta.url);
  const worker = new URL('../../src/api/app.ts', import.meta.url).href;
  const script = `
    import { setTimeout } from 'node:timers/promises';
    const module = await import(${JSON.stringify(worker)});
    const create = module.createComputeWorkerApp ?? module.default.createComputeWorkerApp;
    const runtime = await create({ port: 0, host: '127.0.0.1', workerToken: 'test', disableWorkers: true });
    runtime.app.addHook('onClose', async () => {
      process.send('closing');
      await setTimeout(500);
      await new Promise((resolve, reject) => process.send('closed', (error) => error ? reject(error) : resolve()));
    });
    await runtime.start({ registerSignalHandlers: true });
    process.send('ready');
  `;
  const child = spawn(process.execPath, ['--import', require.resolve('tsx'), '--input-type=module', '-e', script], {
    env: { ...process.env, NATS_URL: 'nats://127.0.0.1:1' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const exited = once(child, 'exit');
  const messages: unknown[] = [];
  let stderr = '';
  child.on('message', (message) => messages.push(message));
  child.stderr!.on('data', (chunk) => { stderr += chunk; });
  try {
    await expect.poll(() => messages, { timeout: 8000 }).toContain('ready');
    child.kill('SIGTERM');
    await expect.poll(() => messages).toContain('closing');
    child.kill('SIGTERM');
    child.kill('SIGINT');
    expect(await exited, stderr).toEqual([0, null]);
    expect(messages).toEqual(['ready', 'closing', 'closed']);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}, 12_000);
