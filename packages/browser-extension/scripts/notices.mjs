import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

/** Resolve the package owning a real bundled module (including nested
 * node_modules or scoped package names). Ignore synthetic bundler IDs and
 * first-party workspace sources. */
export function bundledPackageDirectory(moduleId) {
  let file = moduleId.split('?')[0];
  // CommonJS proxy IDs can prefix an actual absolute filename with NUL.
  if (file.startsWith('\0')) file = file.slice(1);
  if (!isAbsolute(file) || !file.split(/[\\/]/).includes('node_modules')) return null;
  let dir = dirname(file);
  while (dirname(dir) !== dir) {
    // A nested package.json (e.g. dist/package.json declaring only "type")
    // isn't a package root; stop at the innermost node_modules package.
    const parts = dir.split(/[\\/]/);
    const modules = parts.lastIndexOf('node_modules');
    const packageDepth = modules + (parts[modules + 1]?.startsWith('@') ? 3 : 2);
    if (modules >= 0 && parts.length === packageDepth && existsSync(join(dir, 'package.json'))) return dir;
    if (parts.at(-1) === 'node_modules') break;
    dir = dirname(dir);
  }
  return null;
}

export function collectBundledPackages(packages) {
  return {
    name: 'openreader-bundled-license-notices',
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue;
        for (const [id, module] of Object.entries(chunk.modules)) {
          if (module.renderedLength === 0) continue;
          const dir = bundledPackageDirectory(id);
          if (dir) packages.add(dir);
        }
      }
    },
  };
}
