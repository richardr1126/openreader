import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { ExtensionOptions } from '@/app/(public)/extension/ExtensionOptions';

test('shows install links and directions only for released browser builds', () => {
  const safariUrl = 'https://github.com/richardr1126/openreader/releases/download/v5.6.0/OpenReader-Safari.dmg';
  const chromeUrl = 'https://github.com/richardr1126/openreader/releases/download/v5.6.0/OpenReader-Chrome.zip';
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
  expect(both).not.toContain('isn’t available yet');
});
