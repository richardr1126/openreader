#!/usr/bin/env node
// Packages the shell and the staged runtime (scripts/stage.mjs) with
// electron-builder for this machine's platform and architecture: a DMG on macOS,
// an NSIS installer on Windows, and an AppImage and a .deb on Linux. The app
// version is the root package version. Each build also writes the update feed
// electron-updater reads from the GitHub release (src/updates.mjs): latest*.yml,
// blockmaps, and on macOS the zip Squirrel.Mac installs from.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import builder from 'electron-builder';
import { sourceTreeId } from './source-tree.mjs';
import { DESKTOP_APP_ID, DESKTOP_PROTOCOL, DESKTOP_UPDATE_CHANNEL } from '../src/protocol.mjs';

const { Arch, Platform, build } = builder;

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(desktopDir, '..');
const { productName, version } = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));

if (!fs.existsSync(path.join(desktopDir, 'stage', 'runtime', 'app', 'server.js'))) {
  console.error('[package] desktop/stage/runtime is missing: run `pnpm run stage` first.');
  process.exit(1);
}
// The runtime carries the bootstrap and worker as they were when staged, so a
// package must not pair this shell with older source.
const stagedTree = fs.existsSync(path.join(desktopDir, 'stage', 'source-tree'))
  ? fs.readFileSync(path.join(desktopDir, 'stage', 'source-tree'), 'utf8').trim()
  : null;
const currentTree = sourceTreeId(repoRoot);
if (currentTree && stagedTree !== currentTree) {
  console.error('[package] desktop/stage/runtime was staged from different source: run `pnpm build` and `pnpm run stage` again.');
  process.exit(1);
}

const config = {
  appId: DESKTOP_APP_ID,
  productName,
  copyright: 'Copyright © Richard R',
  extraMetadata: { version },
  directories: { output: 'dist' },
  // Versioned installers by default; each architecture ships side by side.
  artifactName: 'OpenReader-Desktop-${version}-${arch}.${ext}',
  files: ['src/**/*', 'package.json'],
  // The runtime runs as separate Node.js processes, so it stays outside the asar.
  extraResources: [{ from: 'stage/runtime', to: 'runtime' }],
  icon: path.join(repoRoot, 'public', 'web-app-manifest-512x512.png'),
  npmRebuild: false,
  // Opened documents go to the library's upload flow (src/open-documents.mjs).
  // OpenReader claims EPUB but only offers itself for PDF.
  fileAssociations: [
    { ext: 'epub', name: 'EPUB Document', mimeType: 'application/epub+zip', role: 'Viewer', rank: 'Default' },
    { ext: 'pdf', name: 'PDF Document', mimeType: 'application/pdf', role: 'Viewer', rank: 'Alternate' },
  ],
  // Connected-app approval links from the system browser (src/handoff.mjs).
  protocols: [{ name: 'OpenReader Desktop', schemes: [DESKTOP_PROTOCOL] }],
  // Bakes app-update.yml into the app and writes the feed beside the installers.
  publish: { provider: 'github', owner: 'richardr1126', repo: 'openreader', releaseType: 'release', channel: DESKTOP_UPDATE_CHANNEL },
  mac: {
    target: ['dmg', 'zip'],
    category: 'public.app-category.productivity',
    minimumSystemVersion: '12.0',
  },
  win: { target: 'nsis' },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    include: path.join(desktopDir, 'installer.nsh'),
  },
  // The static AppImage runtime, which needs no libfuse2 on the system. The
  // default is still the legacy one in electron-builder 26.
  toolsets: { appimage: '1.0.3' },
  // electron-updater preserves the installed path when its filename has no
  // version. Keep integrated Linux launchers pointing to the same AppImage.
  appImage: { artifactName: 'OpenReader-Desktop-${arch}.${ext}' },
  linux: {
    target: ['AppImage', 'deb'],
    category: 'Office',
    maintainer: 'Richard R <me@richardr.dev>',
  },
};

await build({
  projectDir: desktopDir,
  targets: Platform.current().createTarget(null, Arch[process.arch]),
  config,
  // CI attaches installers to the release itself (.github/workflows/desktop.yml).
  publish: 'never',
});
