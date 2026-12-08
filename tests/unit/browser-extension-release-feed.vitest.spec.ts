import { afterEach, expect, test, vi } from 'vitest';
import { getReleaseFeed } from '../../src/app/(public)/release-feed';

const repoUrl = 'https://github.com/richardr1126/openreader';

const downloadUrl = (tag: string, name: string) => `${repoUrl}/releases/download/${tag}/${name}`;

const legacySafari = 'OpenReader-Safari.dmg';
const legacyChrome = 'OpenReader-Chrome.zip';
const safari = 'OpenReader-Safari-5.7.2.dmg';
const chrome = 'OpenReader-Chrome-5.7.2.zip';
const mismatchedChrome = 'OpenReader-Chrome-5.7.1.zip';
const tag = 'v5.7.2';

afterEach(() => vi.unstubAllGlobals());

test.each([
  { description: 'legacy only', assets: [legacyChrome, legacySafari], expected: [legacySafari, legacyChrome] },
  { description: 'versioned only', assets: [chrome, safari], expected: [safari, chrome] },
  { description: 'mixed, with legacy entries first', assets: [legacySafari, legacyChrome, chrome, safari], expected: [safari, chrome] },
  { description: 'mismatched version with no fallback', assets: [mismatchedChrome, safari], expected: [safari] },
  { description: 'mismatched version with a legacy fallback', assets: [mismatchedChrome, legacyChrome], expected: [legacyChrome] },
])('the public pages accept the right downloads: $description', async ({ assets, expected }) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    releases: [{
      tag_name: tag,
      published_at: '2026-12-08T00:00:00Z',
      browser_extensions: assets.map((name) => ({
        browser: name.endsWith('.dmg') ? 'safari' : 'chrome',
        url: downloadUrl(tag, name),
      })),
    }],
  })));
  expect((await getReleaseFeed()).browserExtensions.map(({ url }) => url))
    .toEqual(expected.map((name) => downloadUrl(tag, name)));
});

test('the website rejects mismatched tags and origins even in a malformed feed', async () => {
  const validChrome = downloadUrl(tag, chrome);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    releases: [{
      tag_name: tag,
      published_at: '2026-12-08T00:00:00Z',
      browser_extensions: [
        { browser: 'chrome', url: downloadUrl(tag, legacyChrome) },
        { browser: 'chrome', url: validChrome },
        { browser: 'safari', url: downloadUrl('v5.7.1', safari) },
        { browser: 'safari', url: downloadUrl(tag, 'OpenReader-Safari-5.7.1.dmg') },
        { browser: 'safari', url: `https://example.test/${safari}` },
      ],
    }],
  })));
  expect((await getReleaseFeed()).browserExtensions).toEqual([
    { browser: 'chrome', url: validChrome, version: '5.7.2' },
  ]);
});
