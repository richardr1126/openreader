import { readFileSync } from 'node:fs';

export function resolveExtensionVersion({ releaseTag = '', appVersion, developmentVersion, rehearsalVersion = '' }) {
  if (releaseTag && rehearsalVersion) throw new Error('Do not use a rehearsal version with a release tag.');
  const version = releaseTag ? appVersion : rehearsalVersion || developmentVersion;
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
    version === '0.0.0' || version.split('.').some(part => Number(part) > 65535)) {
    throw new Error('Browser extension builds need a nonzero numeric X.Y.Z version (each component ≤ 65535).');
  }
  if (releaseTag && releaseTag !== `v${version}`) {
    throw new Error(`Release tag ${releaseTag} does not match OpenReader version ${version}.`);
  }
  return version;
}

export function extensionBuildVersion() {
  const readVersion = relative => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8')).version;
  return resolveExtensionVersion({
    releaseTag: process.env.RELEASE_TAG,
    appVersion: readVersion('../../../package.json'),
    developmentVersion: readVersion('../package.json'),
    rehearsalVersion: process.env.OPENREADER_EXTENSION_REHEARSAL_VERSION,
  });
}
