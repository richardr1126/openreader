import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LEGACY_ID = 'dev.richardr.openreader';
const DESKTOP_APP = 'OpenReader Desktop.app';
export const MODERN_MAC_UPDATE_CHANNEL = 'latest-desktop';
const LAUNCHER = fileURLToPath(new URL('../migration/Migrate.swift', import.meta.url));

function run(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }).trim();
}

function plist(bundle, key) {
  return run('/usr/libexec/PlistBuddy', ['-c', 'Print :' + key, path.join(bundle, 'Contents/Info.plist')]);
}

async function makeFeed(version, zip) {
  const name = path.basename(zip);
  const hash = createHash('sha512');
  for await (const chunk of fs.createReadStream(zip)) hash.update(chunk);
  const sha512 = hash.digest('base64');
  return { version, files: [{ url: name, sha512, size: fs.statSync(zip).size }], path: name, sha512 };
}

function notarize(bundle, temporary, auth) {
  const submission = path.join(temporary, 'bridge-notary.zip');
  run('/usr/bin/ditto', ['-c', '-k', '--keepParent', bundle, submission]);
  const result = JSON.parse(run('/usr/bin/xcrun', ['notarytool', 'submit', submission, ...auth, '--wait', '--output-format', 'json']));
  if (result.status !== 'Accepted') {
    if (result.id) console.error(run('/usr/bin/xcrun', ['notarytool', 'log', result.id, ...auth]));
    throw new Error('The macOS migration package was rejected by Apple.');
  }
  run('/usr/bin/xcrun', ['stapler', 'staple', bundle]);
  run('/usr/bin/xcrun', ['stapler', 'validate', bundle]);
}

/** Build the single compatibility ZIP only after the real app is signed and notarized. */
export async function packageLegacyMacUpdate({ appOutDir, outDir }, signing) {
  const { APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER } = process.env;
  if (!APPLE_API_KEY || !APPLE_API_KEY_ID || !APPLE_API_ISSUER || !signing?.identity) {
    throw new Error('The legacy Mac update requires the signed release environment.');
  }
  const app = path.join(appOutDir, DESKTOP_APP);
  const version = plist(app, 'CFBundleShortVersionString');
  const buildVersion = plist(app, 'CFBundleVersion');
  const binary = plist(app, 'CFBundleExecutable');
  const archs = run('/usr/bin/lipo', ['-archs', path.join(app, 'Contents/MacOS', binary)]).split(/\s+/);
  if (archs.length !== 1 || !['arm64', 'x86_64'].includes(archs[0])) throw new Error('Expected a single supported Desktop architecture.');
  const arch = archs[0] === 'x86_64' ? 'x64' : 'arm64';

  const temporary = fs.mkdtempSync(path.join(tmpdir(), 'openreader-legacy-mac-'));
  try {
    const bundle = path.join(temporary, DESKTOP_APP);
    const contents = path.join(bundle, 'Contents');
    const resources = path.join(contents, 'Resources');
    const frameworks = path.join(contents, 'Frameworks');
    const executable = path.join(contents, 'MacOS', binary);
    for (const dir of [resources, frameworks, path.dirname(executable)]) fs.mkdirSync(dir, { recursive: true });
    const info = {
      CFBundleIdentifier: LEGACY_ID, CFBundleExecutable: binary, CFBundleName: 'OpenReader Desktop',
      CFBundlePackageType: 'APPL', CFBundleShortVersionString: version, CFBundleVersion: buildVersion,
      LSMinimumSystemVersion: plist(app, 'LSMinimumSystemVersion'),
    };
    const plistJson = path.join(temporary, 'bridge.json');
    fs.writeFileSync(plistJson, JSON.stringify(info));
    run('/usr/bin/plutil', ['-convert', 'xml1', '-o', path.join(contents, 'Info.plist'), plistJson]);
    run('/usr/bin/xcrun', ['swiftc', '-O', '-target', archs[0] + '-apple-macos' + info.LSMinimumSystemVersion,
      LAUNCHER, '-o', executable]);

    // The published updater invokes ShipIt from the newly installed bundle to relaunch it.
    for (const name of ['Squirrel', 'Mantle', 'ReactiveObjC']) {
      const framework = name + '.framework';
      run('/usr/bin/ditto', [path.join(app, 'Contents/Frameworks', framework), path.join(frameworks, framework)]);
    }
    run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, path.join(resources, 'MigratedDesktop.zip')]);
    run('/usr/bin/codesign', ['--force', '--timestamp', '--options', 'runtime', '--identifier', LEGACY_ID,
      '--sign', signing.identity, ...(signing.keychain ? ['--keychain', signing.keychain] : []), bundle]);
    run('/usr/bin/codesign', ['--verify', '--strict', '--deep', bundle]);
    notarize(bundle, temporary, ['--key', APPLE_API_KEY, '--key-id', APPLE_API_KEY_ID, '--issuer', APPLE_API_ISSUER]);
    const zip = path.join(outDir, `OpenReader-Desktop-Mac-Compatibility-${version}-${arch}.zip`);
    run('/usr/bin/ditto', ['-c', '-k', '--keepParent', bundle, zip]);
    return await makeFeed(version, zip);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
