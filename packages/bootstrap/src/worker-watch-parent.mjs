// Preloaded by both the tsx watcher and its source worker. Each IPC channel
// closes when its immediate parent dies, even if bootstrap cannot run cleanup.
if (process.send) {
  const parentGone = () => {
    // On POSIX, let tsx relay the signal and the worker drain normally. A
    // disconnect before startup has installed handlers can exit immediately.
    // Windows cannot deliver a catchable SIGTERM, so the watcher exits and
    // its own IPC channel closure also stops the worker.
    if (process.platform === 'win32' || process.listenerCount('SIGTERM') === 0) process.exit(0);
    process.kill(process.pid, 'SIGTERM');
    setTimeout(() => process.exit(0), 6000).unref();
  };
  process.once('disconnect', parentGone);
  if (!process.connected) parentGone();
}
