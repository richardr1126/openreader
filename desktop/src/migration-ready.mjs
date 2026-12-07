import fs from 'node:fs';
import path from 'node:path';

const MARKER_DIRECTORY = /^\.openreader-migration-[0-9A-F-]{36}$/i;

/** Only acknowledge a migration after this copy has started and loaded the library UI. */
export function acknowledgeMacMigration(appPath, markerPath = process.env.OPENREADER_MIGRATION_READY_FILE) {
  if (!markerPath || !path.isAbsolute(markerPath) || path.basename(markerPath) !== 'ready') return false;
  const staging = path.dirname(markerPath);
  if (!MARKER_DIRECTORY.test(path.basename(staging))) return false;
  try {
    const parent = fs.realpathSync(path.dirname(appPath));
    if (fs.realpathSync(staging) !== path.join(parent, path.basename(staging))) return false;
    const stat = fs.lstatSync(staging);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) return false;
    fs.writeFileSync(path.join(staging, 'ready'), '', { mode: 0o600, flag: 'wx' });
    return true;
  } catch {
    // A standalone launch has no migration to acknowledge. A failed migration
    // acknowledgement leaves rollback in the helper's hands.
    return false;
  }
}
