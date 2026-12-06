import childProcess from 'node:child_process';
import { once } from 'node:events';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

function hasExited(child) {
  return child.exitCode != null || child.signalCode != null;
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

async function waitForExit(child, timeoutMs) {
  if (hasExited(child)) return;
  await Promise.race([
    once(child, 'exit').catch(() => undefined),
    delay(timeoutMs),
  ]);
}

/** Stop a service, or the development watcher and all of its descendants. */
export async function terminateChild(child, signal = 'SIGTERM', graceMs = 3000, tree = false) {
  if (!child) return;
  if (tree && process.platform !== 'win32' && child.pid > 0) {
    // The watcher may have exited before its worker. Its group still belongs
    // to this bootstrap. Give descendants the full grace period even when the
    // leader exits first; probing a disappearing group races reaping on macOS.
    if (!signalGroup(child.pid, signal)) return;
    await delay(graceMs);
    signalGroup(child.pid, 'SIGKILL');
    await waitForExit(child, 1000);
    return;
  }
  if (hasExited(child)) return;
  if (tree && process.platform === 'win32' && child.pid > 0) {
    // Windows signals terminate the watcher unconditionally, bypassing its
    // forwarding handlers. taskkill's tree operation includes the worker.
    const killer = childProcess.spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore', windowsHide: true,
    });
    const [code] = await once(killer, 'exit');
    if (code !== 0 && !hasExited(child)) throw new Error('Could not stop the development worker process tree.');
    await waitForExit(child, 1000);
    return;
  }
  child.kill(signal);
  await waitForExit(child, graceMs);
  if (hasExited(child)) return;
  child.kill('SIGKILL');
  await waitForExit(child, 1000);
}
