import { resolve } from 'node:path';

import { expect, test } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { uploadLibraryFiles } from './support/upload';
import { LIBRARY_PAGE_SIZE } from '../../src/lib/client/api/documents';

test('anonymous user narrows the library by search words and reading status', async ({ page }) => {
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, [
    resolve('tests/files/sample.md'),
    resolve('tests/files/sample.pdf'),
  ]);

  const pdfLink = page.getByRole('link', { name: 'sample.pdf', exact: true });
  const markdownLink = page.getByRole('link', { name: 'sample.md', exact: true });

  // Every word must match, case-insensitively.
  const search = page.getByRole('searchbox', { name: 'Search documents' });
  await search.fill('SAMPLE pdf');
  await expect(pdfLink).toBeVisible();
  await expect(markdownLink).toBeHidden();
  await search.fill('');
  await expect(markdownLink).toBeVisible();

  // Freshly uploaded documents are unread.
  await page.getByRole('combobox', { name: /^Reading status/ }).click();
  await page.getByRole('option', { name: 'In progress', exact: true }).click();
  await expect(pdfLink).toBeHidden();
  await expect(markdownLink).toBeHidden();

  await page.getByRole('combobox', { name: /^Reading status/ }).click();
  await page.getByRole('option', { name: 'Not started', exact: true }).click();
  await expect(pdfLink).toBeVisible();
  await expect(markdownLink).toBeVisible();
});

test('scrolling loads the rest of the library in every view, and search reaches beyond it', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 900, height: 600 });
  await enterAnonymousLibrary(page);
  const total = LIBRARY_PAGE_SIZE * 2 + 1;
  const files = Array.from({ length: total }, (_, index) => ({
    name: `Chapter ${index + 1}.txt`,
    mimeType: 'text/plain',
    buffer: Buffer.from(`A short test text for library chapter number ${index + 1}.`),
  }));
  await uploadLibraryFiles(page, files, { waitForLibraryEntries: false });
  await expect(page.getByText(`${total} items`)).toBeVisible({ timeout: 60_000 });

  const tiles = page.locator('[data-doc-tile]');
  const list = page.getByRole('link', { name: /^Chapter \d+\.txt$/ });
  const last = page.getByRole('link', { name: files.at(-1)!.name, exact: true });
  const loadingMore = page.getByText('Loading more documents');
  // A fresh library shows its first page while the next one is held back.
  let release = () => {};
  const nextPages = /\/api\/v1\/documents\?.*cursor=/;
  const holdNextPages = async () => {
    const held = new Promise<void>((done) => { release = done; });
    await page.route(nextPages, async (route) => { await held; await route.continue(); });
    await page.reload();
    await expect(tiles).toHaveCount(LIBRARY_PAGE_SIZE);
  };

  await holdNextPages();
  const search = page.getByRole('searchbox', { name: 'Search documents' });
  await search.fill(files.at(-1)!.name);
  await expect(last).toBeVisible();
  await expect(list).toHaveCount(1);
  await expect(loadingMore).toHaveCount(0);
  await search.clear();
  await expect(list).toHaveCount(LIBRARY_PAGE_SIZE);
  release();
  await tiles.nth(LIBRARY_PAGE_SIZE - 1).scrollIntoViewIfNeeded();
  await expect.poll(() => tiles.count()).toBeGreaterThan(LIBRARY_PAGE_SIZE);
  await tiles.nth(LIBRARY_PAGE_SIZE * 2 - 1).scrollIntoViewIfNeeded();
  await expect(list).toHaveText(files.map(file => file.name));
  await expect(loadingMore).toHaveCount(0);
  await page.unroute(nextPages);

  // A failed page says so and waits for Retry.
  await page.route(nextPages, (route) => route.abort());
  // A view chosen while the saved one is still loading is not undone by it.
  let sendPreferences = () => {};
  const preferencesHeld = new Promise<void>((done) => { sendPreferences = done; });
  const preferences = '**/api/user/state/preferences';
  await page.route(preferences, async (route) => {
    if (route.request().method() === 'GET') await preferencesHeld;
    await route.continue();
  });
  // The page answers clicks once it has asked for the saved view.
  const asked = page.waitForRequest((request) => request.method() === 'GET' && request.url().endsWith('/api/user/state/preferences'));
  await page.reload();
  await asked;
  const listView = page.getByRole('button', { name: 'List view', exact: true });
  await listView.click();
  await expect(listView).toHaveAttribute('aria-pressed', 'true');
  sendPreferences();
  await expect(tiles).toHaveCount(LIBRARY_PAGE_SIZE);
  await expect(listView).toHaveAttribute('aria-pressed', 'true');
  await page.unroute(preferences);
  await expect(page.getByText('Couldn’t load more documents.')).toBeAttached();
  await expect(list).toHaveCount(LIBRARY_PAGE_SIZE);
  await page.unroute(nextPages);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await tiles.nth(LIBRARY_PAGE_SIZE - 1).scrollIntoViewIfNeeded();
  await expect.poll(() => tiles.count()).toBeGreaterThan(LIBRARY_PAGE_SIZE);
  await tiles.nth(LIBRARY_PAGE_SIZE * 2 - 1).scrollIntoViewIfNeeded();
  await expect(list).toHaveText(files.map(file => file.name));

  // The gallery's row keeps its place as it grows, and follows the arrow keys.
  await holdNextPages();
  await page.getByRole('button', { name: 'Gallery view', exact: true }).click();
  const heading = (name: string) => page.getByRole('heading', { name, exact: true });
  await expect(heading(files[0].name)).toBeVisible();
  const row = tiles.first().locator('..');
  await row.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
  const endOfFirstPage = tiles.nth(LIBRARY_PAGE_SIZE - 1);
  await expect(endOfFirstPage).toBeInViewport();
  release();
  await expect(tiles).toHaveCount(LIBRARY_PAGE_SIZE * 2);
  await expect(endOfFirstPage).toBeInViewport();
  // The arrow keys are the view's only while no button has the focus.
  await heading(files[0].name).click();
  for (const file of files.slice(1, LIBRARY_PAGE_SIZE * 2)) {
    await page.keyboard.press('ArrowRight');
    await expect(heading(file.name)).toBeVisible();
  }
  await expect(tiles).toHaveCount(total);
  await page.keyboard.press('ArrowRight');
  await expect(heading(files.at(-1)!.name)).toBeVisible();
  await expect(tiles.last()).toBeInViewport();
});

test.describe('on a small touch screen that shows the wide toolbar', () => {
  test.use({ hasTouch: true, viewport: { width: 660, height: 900 } });

  test('a tap reaches icon sizes, sorting, and a full-width search', async ({ page }) => {
    await enterAnonymousLibrary(page);
    await uploadLibraryFiles(page, [
      resolve('tests/files/sample.md'),
      resolve('tests/files/sample.pdf'),
    ]);

    const icons = page.getByRole('button', { name: 'Icons view', exact: true });
    const extraLarge = page.getByRole('button', { name: 'Icon size XL', exact: true });
    await icons.tap();
    await extraLarge.tap();
    await expect(extraLarge).toHaveAttribute('aria-pressed', 'true');

    // The sizes also open when the tap is what brings the icons view back.
    await page.getByRole('button', { name: 'List view', exact: true }).tap();
    await expect(extraLarge).toBeHidden();
    await icons.tap();
    await expect(extraLarge).toBeVisible();

    await page.getByRole('combobox', { name: 'Sort by Name', exact: true }).tap();
    await page.getByRole('option', { name: 'Size', exact: true }).tap();
    await expect(page.getByRole('combobox', { name: 'Sort by Size', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Search', exact: true }).tap();
    await page.getByRole('searchbox', { name: 'Search documents' }).fill('pdf');
    await expect(page.getByRole('link', { name: 'sample.pdf', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'sample.md', exact: true })).toBeHidden();
  });
});

test('the phone options close from view when a wider screen hides their button', async ({ page }) => {
  await page.setViewportSize({ width: 466, height: 678 });
  await enterAnonymousLibrary(page);
  const options = page.getByRole('button', { name: 'View, sort, and filter options', exact: true });
  const viewMode = page.getByRole('radiogroup', { name: 'View mode', exact: true });
  await options.click();
  await expect(viewMode).toBeVisible();
  await page.setViewportSize({ width: 900, height: 678 });
  await expect(options).toBeHidden();
  await expect(viewMode).toBeHidden();
  // Closed, not just out of sight.
  await expect(page.getByRole('button', { name: 'View, sort, and filter options', exact: true, includeHidden: true }))
    .toHaveAttribute('aria-expanded', 'false');
  // Folding back shows the button again, but not the menu.
  await page.setViewportSize({ width: 466, height: 678 });
  await expect(options).toBeVisible();
  await expect(viewMode).toBeHidden();
});

test('a view chosen while saved settings fail to load waits for a retry and is then saved', async ({ page }) => {
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files/sample.md'));
  const preferences = '**/api/user/state/preferences';
  await page.route(preferences, (route) => route.request().method() === 'GET'
    ? route.fulfill({ status: 500, json: { error: 'Settings are unavailable' } })
    : route.continue());
  await page.reload();
  await expect(page.getByRole('link', { name: 'sample.md', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'List view', exact: true }).click();
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible();

  await page.unroute(preferences);
  const saved = page.waitForResponse((response) => response.request().method() !== 'GET'
    && response.url().endsWith('/api/user/state/preferences')
    && (response.request().postData() ?? '').includes('"viewMode":"list"'));
  await retry.click();
  expect((await saved).ok()).toBe(true);
  await expect(page.getByRole('button', { name: 'List view', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('the icon sizes open on hover and take the place of the button label', async ({ page }) => {
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files/sample.md'));

  await page.getByRole('button', { name: 'List view', exact: true }).hover();
  await expect(page.getByRole('tooltip')).toHaveText('List view');
  await page.getByRole('button', { name: 'Icons view', exact: true }).hover();
  const large = page.getByRole('button', { name: 'Icon size L', exact: true });
  await expect(large).toBeVisible();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await large.click();
  await expect(large).toHaveAttribute('aria-pressed', 'true');
});
