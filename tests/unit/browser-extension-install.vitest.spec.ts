import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { ExtensionOptions } from '@/app/(public)/extension/ExtensionOptions';

test('shows install links and directions only for released browser builds', () => {
  const safariUrl = 'https://github.com/richardr1126/openreader/releases/download/v5.6.0/OpenReader-Safari.dmg';
  const chromeUrl = 'https://github.com/richardr1126/openreader/releases/download/v5.6.0/OpenReader-Chrome.zip';
  const firefoxUrl = 'https://github.com/richardr1126/openreader/releases/download/v5.7.2/OpenReader-Firefox-5.7.2.xpi';
  const render = (downloads: Parameters<typeof ExtensionOptions>[0]['downloads']) =>
    renderToStaticMarkup(createElement(ExtensionOptions, { downloads }));
  expect(render([])).not.toContain('href=');
  const safari = render([{ browser: 'safari', url: safariUrl }]);
  expect(safari).toContain(safariUrl);
  expect(safari).toContain('Safari → Settings → Extensions');
  expect(safari).not.toContain('Load unpacked');
  const both = render([{ browser: 'safari', url: safariUrl }, { browser: 'chrome', url: chromeUrl }]);
  expect(both).toContain(chromeUrl);
  expect(both).toContain('Load unpacked');
  expect(both).not.toContain('Download for Firefox');
  expect(both).toContain('isn’t available yet');
  const all = render([
    { browser: 'safari', url: safariUrl },
    { browser: 'chrome', url: chromeUrl },
    { browser: 'firefox', url: firefoxUrl },
  ]);
  expect(all).toContain(firefoxUrl);
  expect(all).toContain('Download for Firefox');
  expect(all).toContain('confirm the installation');
  expect(all).not.toContain('isn’t available yet');
});
