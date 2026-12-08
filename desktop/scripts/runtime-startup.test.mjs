import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startRuntime } from '../src/runtime.mjs';

// The fixture starts a real child listening on the stored app port. Only a
// graceful IPC shutdown waits for that child to exit and records cleanup.
const supervisor = `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
const child = spawn(process.execPath, ['--input-type=module', '-e', \`
  import fs from 'node:fs';
  import http from 'node:http';
  http.createServer((_, response) => {
    response.statusCode = fs.existsSync('allow-ready') ? 200 : 503;
    response.end();
  }).listen(Number(process.env.PORT), '127.0.0.1', () => fs.writeFileSync('listening', ''));
  // A failed test cannot leave this fixture listening indefinitely.
  setTimeout(() => process.exit(1), 25_000).unref();
\`], { windowsHide: true });
const exited = once(child, 'exit');
fs.writeFileSync('fixture-pid', String(child.pid));
process.once('disconnect', async () => {
  child.kill();
  await exited;
  fs.writeFileSync('cleanup-complete', '');
});
`;

test('a readiness timeout waits for bootstrap cleanup and permits a clean restart', { timeout: 30_000 }, async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'openreader-startup-test-'));
  const root = path.join(work, 'runtime');
  const dataDir = path.join(work, 'data');
  const logDir = path.join(work, 'logs');
  const bin = path.join(root, 'node');
  const bootstrap = path.join(root, 'bootstrap', 'src');
  t.after(() => {
    const pidFile = path.join(dataDir, 'fixture-pid');
    // Only the timeout regression can leave the disposable child behind.
    if (fs.existsSync(pidFile) && !fs.existsSync(path.join(dataDir, 'cleanup-complete'))) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    }
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  });
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(bootstrap, { recursive: true });
  const node = path.join(bin, process.platform === 'win32' ? 'node.exe' : 'node');
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, node);
  else fs.symlinkSync(process.execPath, node);
  fs.writeFileSync(path.join(bootstrap, 'cli.mjs'), supervisor);
  const options = { root, dataDir, logDir, onExit: () => assert.fail('unexpected runtime exit') };
  await assert.rejects(startRuntime(options, { readyTimeoutMs: 4000 }), /did not start/);
  assert.ok(fs.existsSync(path.join(dataDir, 'listening')), 'fixture listened before timing out');
  const pid = Number(fs.readFileSync(path.join(dataDir, 'fixture-pid'), 'utf8'));
  assert.ok(fs.existsSync(path.join(dataDir, 'cleanup-complete')), 'bootstrap cleaned up before rejecting');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  const port = fs.readFileSync(path.join(dataDir, 'app-port'), 'utf8').trim();

  fs.unlinkSync(path.join(dataDir, 'cleanup-complete'));
  fs.writeFileSync(path.join(dataDir, 'allow-ready'), '');
  const runtime = await startRuntime(options, { readyTimeoutMs: 5000 });
  try {
    assert.equal(runtime.baseUrl, `http://127.0.0.1:${port}`);
  } finally {
    await runtime.stop();
  }
});
