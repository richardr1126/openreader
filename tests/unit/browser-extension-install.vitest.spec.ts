import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { ExtensionDownloads } from '@/app/(public)/extension/ExtensionDownloads';
import type { BrowserExtensionRelease } from '@/app/(public)/release-feed';
import type { BrowserExtensionInstaller } from '@/lib/shared/changelog';

const files = { safari: 'OpenReader-Safari', chrome: 'OpenReader-Chrome', firefox: 'OpenReader-Firefox' } as const;
const suffixes = { safari: '.dmg', chrome: '.zip', firefox: '.xpi' } as const;
type Browser = BrowserExtensionInstaller['browser'];
const download = (version: string, browser: Browser): BrowserExtensionInstaller => ({
  browser,
  version,
  url: `https://github.com/richardr1126/openreader/releases/download/v${version}/${files[browser]}-${version}${suffixes[browser]}`,
});
const release = (version: string, browsers: Browser[]): BrowserExtensionRelease => ({
  tag: `v${version}`,
  version,
  publishedAt: '2026-11-01T00:00:00Z',
  notesUrl: `https://github.com/richardr1126/openreader/releases/tag/v${version}`,
  installers: browsers.map((browser) => download(version, browser)),
});
const render = (latest: BrowserExtensionInstaller[], past: BrowserExtensionRelease[] = []) =>
  renderToStaticMarkup(createElement(ExtensionDownloads, { latest, past }));

test('shows install links and directions only for released browser builds', () => {
  expect(render([])).not.toContain('releases/download');
  const safari = render([download('5.6.0', 'safari')]);
  expect(safari).toContain(download('5.6.0', 'safari').url);
  expect(safari).toContain('Safari → Settings → Extensions');
  expect(safari).not.toContain('Load unpacked');
  expect(safari).not.toContain('confirm the installation');
  const all = render([download('5.7.2', 'safari'), download('5.7.2', 'chrome'), download('5.7.2', 'firefox')]);
  expect(all).toContain(download('5.7.2', 'chrome').url);
  expect(all).toContain('Load unpacked');
  expect(all).toContain(download('5.7.2', 'firefox').url);
  expect(all).toContain('confirm the installation');
  expect(all).not.toContain('isn’t available yet');
});

test('lists older releases as past versions', () => {
  const markup = render([download('5.8.0', 'chrome'), download('5.7.0', 'safari')], [release('5.7.0', ['chrome'])]);
  expect(markup).toContain(download('5.7.0', 'safari').url);
  expect(markup).toContain(download('5.8.0', 'chrome').url);
  expect(markup).toContain('Past versions');
  expect(markup).toContain(download('5.7.0', 'chrome').url);
  expect(render([download('5.8.0', 'chrome')])).not.toContain('Past versions');
});
