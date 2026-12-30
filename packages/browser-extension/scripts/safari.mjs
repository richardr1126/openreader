import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { extensionBuildVersion } from './version.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = extensionBuildVersion();
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
run(process.execPath, ['scripts/build.mjs', 'safari']);
const release = process.argv.includes('--release');
const unsigned = !release && !process.argv.includes('--sign');
if (release && !process.env.DEVELOPMENT_TEAM) throw new Error('A Developer ID signing team is required for a release build.');
run('xcodebuild', [
  '-project', 'safari/OpenReader for Safari/OpenReader for Safari.xcodeproj',
  '-scheme', 'OpenReader for Safari', '-configuration', release ? 'Release' : 'Debug',
  '-derivedDataPath', resolve(root, 'dist/xcode'),
  'MARKETING_VERSION=' + version,
  ...(unsigned ? ['CODE_SIGNING_ALLOWED=NO'] : []),
  ...(!unsigned && process.env.DEVELOPMENT_TEAM ? ['DEVELOPMENT_TEAM=' + process.env.DEVELOPMENT_TEAM] : []),
  ...(release ? ['CODE_SIGN_STYLE=Manual', 'CODE_SIGN_IDENTITY=Developer ID Application',
    'OTHER_CODE_SIGN_FLAGS=--timestamp', 'CODE_SIGN_INJECT_BASE_ENTITLEMENTS=NO',
    'ENABLE_HARDENED_RUNTIME=YES',
    'ARCHS=arm64 x86_64', 'ONLY_ACTIVE_ARCH=NO'] : []),
  'build',
]);
const resources = resolve(root, 'dist/xcode/Build/Products', release ? 'Release' : 'Debug',
  'OpenReader for Safari.app/Contents/PlugIns/OpenReader for Safari Extension.appex/Contents/Resources');
for (const name of ['LICENSE.txt', 'figtree-OFL.txt', 'THIRD-PARTY-NOTICES.txt']) {
  if (!readFileSync(resolve(resources, name)).equals(readFileSync(resolve(root, 'dist/safari', name)))) {
    throw new Error(`Safari extension did not package the exact ${name}`);
  }
}
