// Loaded only by the source worker launched through bootstrap's tsx watcher.
// tsx gives its worker an IPC channel when the watcher has one. A watcher
// crash closes this channel, even on Windows where POSIX groups are absent.
if (process.send) {
  process.once('disconnect', () => process.exit(0));
  if (!process.connected) process.exit(0);
}
