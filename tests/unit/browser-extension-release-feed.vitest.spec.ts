import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import ExtensionPage from '../../src/app/(public)/extension/page';
import { getReleaseFeed } from '../../src/app/(public)/release-feed';
import { supportedExtensionBrowser } from '../../src/lib/shared/browser-extension';

const repoUrl = 'https://github.com/richardr1126/openreader';

const downloadUrl = (tag: string, name: string) => `${repoUrl}/releases/download/${tag}/${name}`;

const legacySafari = 'OpenReader-Safari.dmg';
const legacyChrome = 'OpenReader-Chrome.zip';
const safari = 'OpenReader-Safari-5.7.2.dmg';
const chrome = 'OpenReader-Chrome-5.7.2.zip';
const mismatchedChrome = 'OpenReader-Chrome-5.7.1.zip';
const firefox = 'OpenReader-Firefox-5.7.2.xpi';
const browserFor = (name: string) => name.includes('-Firefox') ? 'firefox' : name.endsWith('.dmg') ? 'safari' : 'chrome';
const tag = 'v5.7.2';

afterEach(() => vi.unstubAllGlobals());

test.each([
  { description: 'legacy only', assets: [legacyChrome, legacySafari], expected: [legacySafari, legacyChrome] },
  { description: 'versioned only', assets: [chrome, safari], expected: [safari, chrome] },
  { description: 'Firefox must be a version-matched XPI', assets: [firefox, 'OpenReader-Firefox-5.7.2-unsigned.zip', 'OpenReader-Firefox.xpi'], expected: [firefox] },
  { description: 'no Firefox fallback', assets: ['OpenReader-Firefox-5.7.1.xpi', 'OpenReader-Firefox.xpi'], expected: [] },
  { description: 'mixed, with legacy entries first', assets: [legacySafari, legacyChrome, chrome, safari], expected: [safari, chrome] },
  { description: 'mismatched version with no fallback', assets: [mismatchedChrome, safari], expected: [safari] },
  { description: 'mismatched version with a legacy fallback', assets: [mismatchedChrome, legacyChrome], expected: [legacyChrome] },
])('the public pages accept the right downloads: $description', async ({ assets, expected }) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    releases: [{
      tag_name: tag,
      published_at: '2026-12-08T00:00:00Z',
      browser_extensions: assets.map((name) => ({
        browser: browserFor(name),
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

const release = (tag: string, day: string, names: string[]) => ({
  tag_name: tag,
  published_at: `2026-12-${day}T00:00:00Z`,
  browser_extensions: names.map((name) => ({
    browser: browserFor(name),
    url: downloadUrl(tag, name),
  })),
});

test.each([true, false])('groups past files without repeating either current browser download (latest Safari: %s)', async (latestHasSafari) => {
  const middleTag = 'v5.7.1';
  const oldestTag = 'v5.7.0';
  const middleSafari = 'OpenReader-Safari-5.7.1.dmg';
  const middleChromeName = 'OpenReader-Chrome-5.7.1.zip';
  const invalidTag = 'v5.7.3';
  const releases = [
    release(oldestTag, '07', [legacySafari, legacyChrome]),
    release(invalidTag, '10', [mismatchedChrome]),
    release(tag, '09', latestHasSafari ? [chrome, safari] : [chrome]),
    release(middleTag, '08', [legacyChrome, middleChromeName, middleSafari, middleChromeName]),
  ];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ releases })));

  const feed = await getReleaseFeed();
  const currentSafari = latestHasSafari ? downloadUrl(tag, safari) : downloadUrl(middleTag, middleSafari);
  const currentChrome = downloadUrl(tag, chrome);
  const middleChrome = downloadUrl(middleTag, middleChromeName);
  const oldestSafari = downloadUrl(oldestTag, legacySafari);
  const oldestChrome = downloadUrl(oldestTag, legacyChrome);
  expect(feed.browserExtensions.map(({ url }) => url)).toEqual([currentSafari, currentChrome]);
  expect(feed.pastBrowserExtensionReleases.map(({ tag, installers }) => [tag, installers.map(({ url }) => url)]))
    .toEqual([
      [middleTag, latestHasSafari ? [downloadUrl(middleTag, middleSafari), middleChrome] : [middleChrome]],
      [oldestTag, [oldestSafari, oldestChrome]],
    ]);

  const html = renderToStaticMarkup(await ExtensionPage());
  const [top, past] = html.split('aria-labelledby="extension-past"');
  expect(top).toContain(currentSafari);
  expect(top).toContain(currentChrome);
  expect(past).toContain('Past versions');
  expect(past).not.toContain(currentSafari);
  expect(past).not.toContain(currentChrome);
  expect(past).not.toContain(downloadUrl(middleTag, legacyChrome));
  const middleHeading = '<strong>5.7.1</strong>';
  const oldestHeading = '<strong>5.7.0</strong>';
  expect(past).toContain(middleHeading);
  expect(past.indexOf(middleHeading)).toBeLessThan(past.indexOf(oldestHeading));
  expect(past.split(`href="${middleChrome}"`)).toHaveLength(2);
  expect(past).toContain(oldestSafari);
  expect(past).toContain(oldestChrome);
  expect(past).toContain(`${repoUrl}/releases/tag/${oldestTag}`);
});

test('the history section is absent when all shipped downloads are current', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ releases: [release(tag, '09', [chrome])] })));
  const html = renderToStaticMarkup(await ExtensionPage());
  expect(html).toContain(downloadUrl(tag, chrome));
  expect(html).not.toContain('Past versions');
});

test('shows the Firefox XPI and its past versions with Firefox labels', async () => {
  const olderTag = 'v5.7.1';
  const older = 'OpenReader-Firefox-5.7.1.xpi';
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    releases: [release(tag, '09', [chrome, safari, firefox]), release(olderTag, '08', [older])],
  })));
  const [current, past] = renderToStaticMarkup(await ExtensionPage()).split('aria-labelledby="extension-past"');
  expect(current).toContain(downloadUrl(tag, firefox));
  expect(current).toContain('Download for Firefox');
  expect(past).toContain(downloadUrl(olderTag, older));
  expect(past).toContain('Firefox · .xpi');
  expect(past).not.toContain(downloadUrl(tag, firefox));
});

test('recognizes desktop Firefox but does not offer the extension on Android', () => {
  expect(supportedExtensionBrowser('Mozilla/5.0 (Macintosh) Gecko/20100101 Firefox/162.0', 0)).toBe('firefox');
  expect(supportedExtensionBrowser('Mozilla/5.0 (Android 16; Mobile) Gecko/162.0 Firefox/162.0', 5)).toBeNull();
});
