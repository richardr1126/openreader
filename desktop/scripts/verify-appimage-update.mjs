// Validate a Linux packaging run and exercise the installed updater's actual
// rename operation with the packaged AppImage. No public release is involved.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import electronUpdater from 'electron-updater';
import { DESKTOP_UPDATE_CHANNEL } from '../src/protocol.mjs';

const require = createRequire(import.meta.url);
const { findFile, parseUpdateInfo, resolveFiles } = require('electron-updater/out/providers/Provider.js');
const { AppImageUpdater } = electronUpdater;
const desktopDir = fileURLToPath(new URL('../', import.meta.url));
const dist = path.resolve(process.argv[2] ?? path.join(desktopDir, 'dist'));
const { version } = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));
assert.ok(['x64', 'arm64'].includes(process.arch), 'Unsupported Linux architecture');
const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
const appImageName = `OpenReader-Desktop-${arch}.AppImage`;
const debName = `OpenReader-Desktop-${version}-${process.arch === 'arm64' ? 'arm64' : 'amd64'}.deb`;
const feedName = `${DESKTOP_UPDATE_CHANNEL}-linux${process.arch === 'arm64' ? '-arm64' : ''}.yml`;
const base = new URL(`https://github.com/richardr1126/openreader/releases/download/v${version}/`);
const feed = parseUpdateInfo(readFileSync(path.join(dist, feedName), 'utf8'), feedName, new URL(feedName, base));
assert.equal(feed.version, version);
const files = resolveFiles(feed, base);
assert.deepEqual(files.map(file => file.info.url).sort(), [appImageName, debName].sort());
assert.equal(feed.path, appImageName);
const selected = findFile(files, 'AppImage', ['rpm', 'deb', 'pacman']);
assert.equal(selected.url.href, new URL(appImageName, base).href);
assert.equal(feed.sha512, selected.info.sha512);
assert.ok(selected.info.blockMapSize > 0, 'Missing embedded AppImage block map');

async function sha512(file) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('base64');
}

for (const file of files) {
  const artifact = path.join(dist, file.info.url);
  assert.equal(statSync(artifact).size, file.info.size);
  assert.equal(await sha512(artifact), file.info.sha512, `Checksum mismatch for ${file.info.url}`);
}

// Use hard links so replacing the disposable installation cannot alter the
// original build artifact, and avoid copying two large AppImages. Use the real
// AppRun in extract-and-run mode on CI (no FUSE or GUI session needed).
const artifact = path.join(dist, appImageName);
const sandbox = mkdtempSync(path.join(dist, 'appimage-update-test-'));
const pending = path.join(sandbox, 'pending');
const stable = path.join(sandbox, appImageName);
const old = path.join(sandbox, `OpenReader-Desktop-5.6.1-${arch}.AppImage`);
try {
  mkdirSync(pending);
  writeFileSync(old, 'old installation');
  const env = { HOME: path.join(sandbox, 'home'), XDG_CONFIG_HOME: path.join(sandbox, 'config'), XDG_DATA_HOME: path.join(sandbox, 'data'), XDG_CACHE_HOME: path.join(sandbox, 'cache'), APPIMAGE_EXTRACT_AND_RUN: '1' };
  for (const dir of [env.HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME]) mkdirSync(dir);
  Object.assign(process.env, env);
  const install = (oldPath) => {
    const file = path.join(pending, appImageName);
    linkSync(artifact, file);
    process.env.APPIMAGE = oldPath;
    const updater = new AppImageUpdater(null, { version });
    updater.downloadedUpdateHelper = { file };
    const renamed = [];
    updater.on('appimage-filename-updated', destination => renamed.push(destination));
    assert.equal(updater.doInstall({ isForceRunAfter: false }), true);
    assert.equal(existsSync(file), false);
    return renamed;
  };
  assert.deepEqual(install(old), [stable]);
  assert.equal(existsSync(old), false);
  assert.equal(statSync(stable).ino, statSync(artifact).ino);
  assert.deepEqual(install(stable), []);
  assert.equal(statSync(stable).ino, statSync(artifact).ino);
  console.log(`Verified ${appImageName}, ${debName}, ${feedName}, and stable install path across updates.`);
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
