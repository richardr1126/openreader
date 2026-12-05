import { mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { build } from 'vite';
import { loadBrand, writeBrowserIcons, writeMacIcons } from './icons.mjs';
import { extensionBuildVersion } from './version.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = extensionBuildVersion();
const targets = process.argv.slice(2);
const browsers = targets.length ? targets : ['chrome', 'safari'];
if (browsers.some(x => !['chrome', 'safari'].includes(x))) throw new Error('Use chrome or safari.');

const brand = await loadBrand(root);
for (const browser of browsers) {
  const outDir = resolve(root, 'dist', browser);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const common = { root, configFile: false, base: './', logLevel: 'warn', define: {
    'import.meta.env.OPENREADER_BROWSER_OAUTH': JSON.stringify(process.env.OPENREADER_BROWSER_OAUTH ?? ''),
    'import.meta.env.OPENREADER_BROWSER_OAUTH_TEST': JSON.stringify(process.env.OPENREADER_BROWSER_OAUTH_TEST ?? ''),
  } };
  await build({ ...common, build: { outDir, emptyOutDir: false, target: 'safari18' } });
  for (const entry of ['capture', 'background']) {
    await build({ ...common, build: {
      outDir, emptyOutDir: false, target: 'safari18',
      lib: { entry: resolve(root, 'src', entry + '.js'), name: 'OpenReader' + entry, formats: ['iife'], fileName: () => entry + '.js' },
    } });
  }
  const icons = await writeBrowserIcons(brand, outDir);
  await writeFile(resolve(outDir, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'OpenReader',
    version,
    description: 'Save pages and selections to OpenReader and control your reader.',
    icons,
    action: { default_title: 'OpenReader', default_popup: 'index.html', default_icon: { 16: icons[16], 32: icons[32] } },
    permissions: ['activeTab', 'scripting', 'storage', 'contextMenus'],
    optional_host_permissions: ['https://*/*', 'http://127.0.0.1/*', 'http://localhost/*', 'http://[::1]/*'],
    background: browser === 'chrome' ? { service_worker: 'background.js' } : { scripts: ['background.js'] },
  }, null, 2) + '\n');
  console.log('Built ' + browser + ': ' + outDir);
}
if (browsers.includes('safari')) await writeMacIcons(brand, resolve(root, 'dist/safari-app-assets'));
