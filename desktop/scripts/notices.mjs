import { execFileSync, spawnSync } from 'node:child_process';
import fs, { mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import path, { join } from 'node:path';
import { renderPackageNotices } from '../../scripts/collect-acknowledgements.mjs';

/** The Electron shell is a separate pnpm project. Its package lock is not
 * traversed by the web/worker acknowledgement collector. Only include the
 * shell's installed production packages, not electron-builder tooling. */
export function desktopDependencyDirectories(desktopDir) {
  const dependencies = JSON.parse(execFileSync(
    'pnpm', ['list', '--prod', '--json', '--depth', 'Infinity'],
    { cwd: desktopDir, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 16 * 1024 * 1024 },
  ));
  const directories = new Set();
  function walk(nodes) {
    for (const node of Object.values(nodes ?? {})) {
      if (!node.path) throw new Error(`Cannot find installed desktop dependency ${node.from}@${node.version}`);
      directories.add(node.path);
      walk(node.dependencies);
      walk(node.optionalDependencies);
    }
  }
  for (const importer of dependencies) {
    walk(importer.dependencies);
    walk(importer.optionalDependencies);
  }
  if (!directories.size) throw new Error('Desktop production dependency tree is empty');
  return directories;
}

export function stageDesktopNotices({ desktopDir, repoRoot, runtimeDir }) {
  const out = join(runtimeDir, 'licenses');
  mkdirSync(out, { recursive: true });
  copyFileSync(join(repoRoot, 'LICENSE'), join(out, 'OpenReader-LICENSE.txt'));
  copyFileSync(join(repoRoot, 'public/acknowledgements.json'), join(out, 'acknowledgements.json'));
  writeFileSync(join(out, 'Desktop-THIRD-PARTY-NOTICES.txt'),
    renderPackageNotices(desktopDependencyDirectories(desktopDir)));
}

export function stageLibatomicNotices(source, lib) {
  // Linux release runners use Ubuntu's libatomic1. Preserve the complete
  // distro copyright file (including the GCC Runtime Library Exception),
  // and identify the exact source package of this redistributed binary.
  const pkg = spawnSync('dpkg-query', ['-W', '-f=${source:Package}\n${source:Version}\n${Version}\n', 'libatomic1'], { encoding: 'utf8' });
  const installedFiles = spawnSync('dpkg-query', ['-L', 'libatomic1'], { encoding: 'utf8' });
  const copyright = '/usr/share/doc/libatomic1/copyright';
  if (pkg.status !== 0 || installedFiles.status !== 0 || !fs.existsSync(copyright) ||
      !installedFiles.stdout.split('\n').some((file) =>
        file.includes('/libatomic.so.') && fs.existsSync(file) && fs.realpathSync(file) === fs.realpathSync(source))) {
    throw new Error('Cannot identify libatomic1 source and licence; use a Debian/Ubuntu Linux packaging environment with the libatomic1 package installed.');
  }
  const [sourcePackage, sourceVersion, binaryVersion] = pkg.stdout.trim().split('\n');
  if (!sourcePackage || !sourceVersion || !binaryVersion) throw new Error('libatomic1 source package metadata is incomplete.');
  const osRelease = fs.readFileSync('/etc/os-release', 'utf8');
  const ubuntu = /^ID="?ubuntu"?$/m.test(osRelease);
  const distributionSource = ubuntu
    ? `https://launchpad.net/ubuntu/+source/${encodeURIComponent(sourcePackage)}/${encodeURIComponent(sourceVersion)}`
    : `https://sources.debian.org/src/${encodeURIComponent(sourcePackage)}/${encodeURIComponent(sourceVersion)}/`;
  fs.copyFileSync(copyright, path.join(lib, 'libatomic-LICENSE.txt'));
  fs.writeFileSync(path.join(lib, 'libatomic-SOURCE.txt'), [
    `libatomic1 ${binaryVersion}`,
    `Corresponding distribution source: ${sourcePackage} ${sourceVersion}`,
    distributionSource,
    `The source package is also available with apt-get source ${sourcePackage}=${sourceVersion}.`,
    '',
  ].join('\n'));
}
