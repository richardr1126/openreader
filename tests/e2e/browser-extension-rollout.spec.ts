import { expect, test } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';

test('library offers one beta announcement and retains its dismissal', async ({ page, browserName }) => {
  let resolveDownloads!: () => void;
  const downloads = new Promise<void>(resolve => { resolveDownloads = resolve; });
  await page.route('**/extension/releases.json', async route => {
    await downloads;
    await route.fulfill({ json: { browsers: [browserName === 'webkit' ? 'safari' : 'chrome'] } });
  });
  await enterAnonymousLibrary(page);
  const banner = page.getByRole('complementary', { name: 'OpenReader Browser Extension beta' });
  const ios = page.getByRole('complementary', { name: 'OpenReader for iPhone, iPad, and Mac beta' });
  // The newest announcement comes first; the betas wait behind it.
  await page.getByRole('button', { name: 'Dismiss new look banner' }).click();
  await expect(ios).toHaveCount(0);
  resolveDownloads();
  await expect(banner.getByRole('link', { name: 'Get the extension' })).toHaveAttribute('href', '/extension');
  await expect(ios).toHaveCount(0);
  await banner.getByRole('button', { name: 'Dismiss browser extension banner' }).click();
  await expect(banner).toBeHidden();
  await page.reload();
  await expect(ios).toBeVisible();
  await expect(banner).toBeHidden();
});

test('a blocked URL import offers the available extension and pasting into a new document', async ({ page, browserName }) => {
  await page.route('**/extension/releases.json', route => route.fulfill({ json: {
    browsers: [browserName === 'webkit' ? 'safari' : 'chrome'],
  } }));
  await enterAnonymousLibrary(page);
  await page.route('**/api/v1/documents', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fulfill({ status: 422, json: { error: { code: 'URL_IMPORT_FAILED', message: 'Failed to fetch the link (status 403)' } } });
  });
  await page.getByRole('button', { name: 'Add Documents', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Documents' });
  await dialog.getByRole('button', { name: 'Import from Web', exact: true }).click();
  await expect(dialog.getByRole('link', { name: 'Get the browser extension' })).toHaveAttribute('href', '/extension');
  await dialog.getByLabel('Source Web URL').fill('https://example.org/chapter');
  await dialog.getByLabel('Document Title (Optional)').fill('A chapter');
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Try Again' })).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Get the browser extension' })).toHaveAttribute('href', '/extension');
  await dialog.getByRole('button', { name: 'Paste the text instead' }).click();
  await expect(dialog.getByPlaceholder('Document title (e.g. notes)')).toHaveValue('A chapter');
});

test('extension page separates its Safari, Chrome, and Firefox install instructions', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/extension');
  await expect(page.getByRole('heading', { name: 'Save the article. Listen right there.' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Safari on Mac' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Chrome', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Firefox', exact: true })).toBeVisible();
  const firstSave = page.getByRole('region', { name: 'Your first listen' });
  await expect(firstSave.getByRole('listitem')).toHaveCount(3);
  await expect(firstSave).toContainText('Save & play on this page');
  expect(await page.locator('body').evaluate(element => element.scrollWidth <= window.innerWidth)).toBe(true);

  const downloads = page.getByRole('region', { name: 'Browser extension downloads' });
  const cards = downloads.getByRole('article');
  await expect(cards).toHaveCount(3);
  // Layout columns, not painted boxes: cards below the fold are still scaled by their scroll reveal.
  const cardLeftEdges = () => cards.evaluateAll(items => items.map(item => (item as HTMLElement).offsetLeft));
  await page.setViewportSize({ width: 680, height: 900 });
  await expect.poll(async () => new Set(await cardLeftEdges()).size).toBe(1);
  await page.setViewportSize({ width: 1024, height: 900 });
  await expect.poll(async () => new Set(await cardLeftEdges()).size).toBe(3);
});
