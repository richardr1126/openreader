import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bundledPackageDirectory, collectBundledPackages } from '../scripts/notices.mjs';

test('package notices follow actual rendered modules, including nested scoped packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'openreader-bundle-notice-'));
  try {
    const packageRoot = join(root, 'node_modules', 'outer', 'node_modules', '@scope', 'inner');
    const dist = join(packageRoot, 'dist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@scope/inner' }));
    writeFileSync(join(dist, 'package.json'), '{"type":"module"}');
    const source = join(dist, 'index.js');
    assert.equal(bundledPackageDirectory(source), packageRoot);
    assert.equal(bundledPackageDirectory('\0' + source + '?commonjs-proxy'), packageRoot);
    assert.equal(bundledPackageDirectory(join(root, 'src', 'app.js')), null);
    const packages = new Set();
    const plugin = collectBundledPackages(packages);
    plugin.generateBundle({}, {
      included: { type: 'chunk', modules: { [source]: { renderedLength: 100 } } },
      removed: { type: 'chunk', modules: { [join(packageRoot, 'unused.js')]: { renderedLength: 0 } } },
      style: { type: 'asset' },
    });
    assert.deepEqual([...packages], [packageRoot]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
