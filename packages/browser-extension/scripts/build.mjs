import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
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
  common.resolve = { alias: { '@': resolve(root, '../../src') } };
  // All extension entry points are already client-rendered. Next and
  // Headless UI's RSC boundary markers don't apply to these browser bundles.
  function onwarn(warning, warn) {
    if (warning.code === 'MODULE_LEVEL_DIRECTIVE' && warning.message.includes('"use client"')) return;
    warn(warning);
  }
  await build({ ...common, build: { outDir, emptyOutDir: false, target: 'safari18', rollupOptions: {
    input: { popup: resolve(root, 'index.html'), articlePlayer: resolve(root, 'article-player.html') },
    onwarn,
  } } });
  for (const entry of ['capture', 'background', 'article-playback-content']) {
    await build({ ...common, build: {
      outDir, emptyOutDir: false, target: 'safari18', rollupOptions: { onwarn },
      lib: { entry: resolve(root, 'src', entry + '.js'), name: 'OpenReader' + entry.replaceAll('-', '_'), formats: ['iife'], fileName: () => entry + '.js' },
    } });
  }
  await copyFile(resolve(root, 'src/article-highlight.css'), resolve(outDir, 'article-highlight.css'));
  const icons = await writeBrowserIcons(brand, outDir);
  await writeFile(resolve(outDir, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'OpenReader',
    version,
    description: 'Save and play articles right on the page with OpenReader.',
    icons,
    action: { default_title: 'OpenReader', default_popup: 'index.html', default_icon: { 16: icons[16], 32: icons[32] } },
    permissions: ['activeTab', 'scripting', 'storage', 'contextMenus'],
    optional_host_permissions: ['https://*/*', 'http://127.0.0.1/*', 'http://localhost/*', 'http://[::1]/*'],
    web_accessible_resources: [{ resources: ['article-player.html'], matches: ['https://*/*', 'http://*/*'] }],
    background: browser === 'chrome' ? { service_worker: 'background.js' } : { scripts: ['background.js'] },
  }, null, 2) + '\n');
  console.log('Built ' + browser + ': ' + outDir);
}
if (browsers.includes('safari')) await writeMacIcons(brand, resolve(root, 'dist/safari-app-assets'));
