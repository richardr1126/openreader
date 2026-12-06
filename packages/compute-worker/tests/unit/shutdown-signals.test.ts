import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { test, expect } from 'vitest';

test.skipIf(process.platform === 'win32')('shutdown disconnects open bearer SSE and repeat signals let the worker finish closing', async () => {
  const require = createRequire(import.meta.url);
  const worker = new URL('../../src/api/app.ts', import.meta.url).href;
  const fixture = new URL('../fixtures/fake-control-plane.ts', import.meta.url).href;
  const script = `
    import { once } from 'node:events';
    const module = await import(${JSON.stringify(worker)});
    const create = module.createComputeWorkerApp ?? module.default.createComputeWorkerApp;
    const fakeModule = await import(${JSON.stringify(fixture)});
    const FakeControlPlane = fakeModule.FakeControlPlane ?? fakeModule.default.FakeControlPlane;
    const fake = new FakeControlPlane();
    const now = Date.now();
    fake.seedState({
      opId: 'shutdown', opKey: 'shutdown', kind: 'pdf_layout', jobId: 'shutdown',
      status: 'running', queuedAt: now, updatedAt: now,
    });
    fake.deps.operationEventStream.subscribe = async () => {
      process.send('subscribed');
      return () => process.send('unsubscribed');
    };
    const runtime = await create({
      port: 0, host: '127.0.0.1', workerToken: 'test', disableWorkers: true, routeDeps: fake.deps,
    });
    runtime.app.addHook('onClose', async () => {
      const release = once(process, 'message');
      for (const signal of ['SIGTERM', 'SIGINT']) {
        // The worker must still own both signals before we observe delivery.
        if (process.listenerCount(signal) === 0) throw new Error('Missing worker signal handler: ' + signal);
        process.once(signal, () => process.send('repeat:' + signal));
      }
      process.send('closing');
      await release;
      await new Promise((resolve, reject) => process.send('closed', (error) => error ? reject(error) : resolve()));
    });
    await runtime.start({ registerSignalHandlers: true });
    process.send(runtime.app.server.address().port);
  `;
  const child = spawn(process.execPath, ['--import', require.resolve('tsx'), '--input-type=module', '-e', script], {
    env: { ...process.env, NATS_URL: 'nats://127.0.0.1:1' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const exited = once(child, 'exit');
  const messages: unknown[] = [];
  const controller = new AbortController();
  let stderr = '';
  child.on('message', (message) => messages.push(message));
  child.stderr!.on('data', (chunk) => { stderr += chunk; });
  try {
    await expect.poll(() => messages[0], { timeout: 8000 }).toEqual(expect.any(Number));
    const port = messages[0] as number;
    const response = await fetch(`http://127.0.0.1:${port}/v1/operations/shutdown/events`, {
      headers: { authorization: 'Bearer test' }, signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    // No completion event or browser abort will end the open bearer stream.
    await expect.poll(() => messages).toContain('subscribed');
    const closed = response.text().then(() => true, () => true);
    child.kill('SIGTERM');
    await expect.poll(() => messages).toContain('closing');
    expect(child.kill('SIGTERM')).toBe(true);
    await expect.poll(() => messages).toContain('repeat:SIGTERM');
    expect(child.kill('SIGINT')).toBe(true);
    await expect.poll(() => messages).toContain('repeat:SIGINT');
    child.send('release');
    expect(await exited, stderr).toEqual([0, null]);
    expect(await closed).toBe(true);
    expect(messages).toEqual([port, 'subscribed', 'unsubscribed', 'closing', 'repeat:SIGTERM', 'repeat:SIGINT', 'closed']);
  } finally {
    controller.abort();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}, 12_000);
