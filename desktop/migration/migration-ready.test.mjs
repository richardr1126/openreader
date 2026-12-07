import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acknowledgeMacMigration } from '../src/migration-ready.mjs';

test('only acknowledges the private, sibling staging directory once', () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'openreader-migration-ready-'));
  try {
    const app = path.join(root, 'OpenReader Desktop.app');
    fs.mkdirSync(app);
    const staging = path.join(root, '.openreader-migration-' + randomUUID());
    fs.mkdirSync(staging, { mode: 0o700 });
    const marker = path.join(staging, 'ready');
    const other = path.join(root, 'elsewhere');
    fs.mkdirSync(other);
    const outside = path.join(other, '.openreader-migration-' + randomUUID());
    fs.mkdirSync(outside, { mode: 0o700 });
    const symlink = path.join(root, '.openreader-migration-' + randomUUID());
    fs.symlinkSync(outside, symlink);
    assert.equal(acknowledgeMacMigration(app, path.join(outside, 'ready')), false);
    assert.equal(acknowledgeMacMigration(app, path.join(symlink, 'ready')), false);
    assert.equal(acknowledgeMacMigration(app, path.join(staging, 'unexpected')), false);
    assert.equal(acknowledgeMacMigration(app, marker), true);
    assert.equal(acknowledgeMacMigration(app, marker), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
