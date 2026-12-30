import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import tailwindcss from '@tailwindcss/postcss';
import { build } from 'vite';
import { loadBrand, writeBrowserIcons, writeMacIcons } from './icons.mjs';
import { extensionBuildVersion } from './version.mjs';
import { collectBundledPackages } from './notices.mjs';
import { renderPackageNotices } from '../../../scripts/collect-acknowledgements.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = extensionBuildVersion();
const targets = process.argv.slice(2);
const supportedBrowsers = ['chrome', 'safari', 'firefox'];
const browsers = targets.length ? targets : supportedBrowsers;
if (browsers.some(browser => !supportedBrowsers.includes(browser))) throw new Error('Use chrome, safari, or firefox.');

const brand = await loadBrand(root);
const require = createRequire(import.meta.url);
for (const browser of browsers) {
  const outDir = resolve(root, 'dist', browser);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const common = { root, configFile: false, base: './', logLevel: 'warn' };
  // Tailwind CSS preflight/theme and Vite runtime helpers can be generated
  // into the artifact without appearing as a normal imported source module.
  const thirdParty = new Set(['tailwindcss', 'vite'].map((name) =>
    dirname(require.resolve(`${name}/package.json`))));
  common.plugins = [collectBundledPackages(thirdParty)];
  common.resolve = { alias: { '@': resolve(root, '../../src') } };
  // The popup and on-page player compile the kit's Tailwind classes.
  common.css = { postcss: { plugins: [tailwindcss()] } };
  // All extension entry points are already client-rendered. The kit's
  // "use client" markers don't apply to these browser bundles.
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
  await copyFile(resolve(root, '../../LICENSE'), resolve(outDir, 'LICENSE.txt'));
  await copyFile(resolve(root, '../../public/figtree-OFL.txt'), resolve(outDir, 'figtree-OFL.txt'));
  await writeFile(resolve(outDir, 'THIRD-PARTY-NOTICES.txt'), renderPackageNotices(thirdParty));
  const icons = await writeBrowserIcons(brand, outDir);
  await writeFile(resolve(outDir, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'OpenReader',
    version,
    description: 'Save and play articles right on the page with OpenReader.',
    // Safari does not implement not_allowed; its popup and handlers guard private tabs.
    ...(browser !== 'safari' && { incognito: 'not_allowed' }),
    icons,
    action: { default_title: 'OpenReader', default_popup: 'index.html', default_icon: { 16: icons[16], 32: icons[32] } },
    permissions: ['activeTab', 'scripting', 'storage', 'contextMenus'],
    optional_host_permissions: ['https://*/*', 'http://127.0.0.1/*', 'http://localhost/*', 'http://[::1]/*'],
    web_accessible_resources: [{ resources: ['article-player.html'], matches: ['https://*/*', 'http://*/*'] }],
    background: browser === 'chrome' ? { service_worker: 'background.js' } : { scripts: ['background.js'] },
    ...(browser === 'firefox' && {
      browser_specific_settings: {
        gecko: {
          id: 'browser-extension@openreader.richardr.dev',
          strict_min_version: '140.0',
          data_collection_permissions: { required: ['authenticationInfo', 'browsingActivity', 'websiteContent'] },
        },
      },
    }),
  }, null, 2) + '\n');
  console.log('Built ' + browser + ': ' + outDir);
}
if (browsers.includes('safari')) await writeMacIcons(brand, resolve(root, 'dist/safari-app-assets'));
