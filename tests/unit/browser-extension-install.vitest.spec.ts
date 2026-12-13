import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { ExtensionDownloads } from '@/app/(public)/extension/ExtensionDownloads';
import type { BrowserExtensionRelease } from '@/app/(public)/release-feed';

const download = (version: string, browser: 'safari' | 'chrome') => ({
  browser,
  version,
  url: `https://github.com/richardr1126/openreader/releases/download/v${version}/OpenReader-${browser === 'safari' ? 'Safari.dmg' : 'Chrome.zip'}`,
});
const release = (version: string, browsers: ('safari' | 'chrome')[]): BrowserExtensionRelease => ({
  version,
  publishedAt: '2026-11-01T00:00:00Z',
  notesUrl: `https://github.com/richardr1126/openreader/releases/tag/v${version}`,
  installers: browsers.map((browser) => download(version, browser)),
});
const render = (releases: BrowserExtensionRelease[]) => renderToStaticMarkup(createElement(ExtensionDownloads, { releases }));

test('shows install links and directions only for released browser builds', () => {
  expect(render([])).not.toContain('releases/download');
  const safari = render([release('5.6.0', ['safari'])]);
  expect(safari).toContain(download('5.6.0', 'safari').url);
  expect(safari).toContain('Safari → Settings → Extensions');
  expect(safari).not.toContain('Load unpacked');
  const both = render([release('5.6.0', ['safari', 'chrome'])]);
  expect(both).toContain(download('5.6.0', 'chrome').url);
  expect(both).toContain('Load unpacked');
  expect(both).not.toContain('isn’t available yet');
});

test('offers each browser its newest build and lists older releases as past versions', () => {
  const markup = render([release('5.8.0', ['chrome']), release('5.7.0', ['safari', 'chrome'])]);
  // Safari's newest build is in the older release; Chrome's is in the newer one.
  expect(markup).toContain(download('5.7.0', 'safari').url);
  expect(markup).toContain(download('5.8.0', 'chrome').url);
  expect(markup).toContain('Past versions');
  expect(markup).toContain(download('5.7.0', 'chrome').url);
});
