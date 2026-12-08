import { afterEach, expect, test, vi } from 'vitest';
import { getManifest } from '../../docs-site/src/lib/releases';
import { getReleaseFeed } from '../../src/app/(public)/release-feed';

const repoUrl = 'https://github.com/richardr1126/openreader';
vi.mock('../../docs-site/src/lib/shared', () => ({
  repoUrl: 'https://github.com/richardr1126/openreader',
}));

const asset = (tag: string, name: string) => ({
  name,
  size: 100,
  browser_download_url: `${repoUrl}/releases/download/${tag}/${name}`,
});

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
])('the docs manifest and public pages accept the right downloads: $description', async ({ assets, expected }) => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url.includes('/releases?')
    ? [{
      tag_name: tag,
      name: 'Test release',
      published_at: '2026-12-08T00:00:00Z',
      html_url: `${repoUrl}/releases/tag/${tag}`,
      prerelease: false,
      draft: false,
      assets: assets.map((name) => asset(tag, name)),
    }]
    : { stargazers_count: 1 })));
  const manifest = await getManifest();
  const expectedUrls = expected.map((name) => asset(tag, name).browser_download_url);
  expect(manifest.releases[0].browser_extensions.map(({ url }) => url)).toEqual(expectedUrls);

  vi.stubGlobal('fetch', vi.fn(async () => Response.json(manifest)));
  expect((await getReleaseFeed()).browserExtensions.map(({ url }) => url)).toEqual(expectedUrls);
});

test('the website rejects mismatched tags and origins even in a malformed feed', async () => {
  const validChrome = asset(tag, chrome).browser_download_url;
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    releases: [{
      tag_name: tag,
      published_at: '2026-12-08T00:00:00Z',
      browser_extensions: [
        { browser: 'chrome', url: asset(tag, legacyChrome).browser_download_url },
        { browser: 'chrome', url: validChrome },
        { browser: 'safari', url: asset('v5.7.1', safari).browser_download_url },
        { browser: 'safari', url: asset(tag, 'OpenReader-Safari-5.7.1.dmg').browser_download_url },
        { browser: 'safari', url: `https://example.test/${safari}` },
      ],
    }],
  })));
  expect((await getReleaseFeed()).browserExtensions).toEqual([
    { browser: 'chrome', url: validChrome, version: '5.7.2' },
  ]);
});
