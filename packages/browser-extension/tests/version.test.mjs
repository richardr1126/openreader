import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveExtensionVersion } from '../scripts/version.mjs';

const versions = { appVersion: '5.6.0', developmentVersion: '0.1.0' };

test('local and no-publish builds retain the extension development version', () => {
  assert.equal(resolveExtensionVersion(versions), '0.1.0');
});

test('release builds use the tagged app version in both browsers', () => {
  assert.equal(resolveExtensionVersion({ ...versions, releaseTag: 'v5.6.0' }), '5.6.0');
  assert.throws(() => resolveExtensionVersion({ ...versions, releaseTag: 'v5.5.9' }), /does not match/);
});

test('rejects versions that a browser or macOS could interpret differently', () => {
  for (const developmentVersion of ['05.6.0', '5.6.0-beta', '5.6', '0.0.0', '5.6.65536']) {
    assert.throws(() => resolveExtensionVersion({ ...versions, developmentVersion }), /numeric X.Y.Z/);
  }
});


test('builds the exact cutover version only for an unpublished rehearsal', () => {
  const fixture = { appVersion: '5.6.0', developmentVersion: '0.1.0', rehearsalVersion: '5.7.0' };
  assert.equal(resolveExtensionVersion(fixture), '5.7.0');
  assert.throws(() => resolveExtensionVersion({ ...fixture, releaseTag: 'v5.6.0' }), /Do not use a rehearsal version/);
});
