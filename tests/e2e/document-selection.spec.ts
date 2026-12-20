import { resolve } from 'node:path';

import { expect, test } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { uploadLibraryFiles } from './support/upload';

test('anonymous user selects documents, moves them into a folder, and deletes in bulk', async ({ page }) => {
  test.setTimeout(90_000);
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, [
    resolve('tests/files/sample.md'),
    resolve('tests/files/sample.pdf'),
    resolve('tests/files/sample.epub'),
  ]);

  const bar = page.getByRole('toolbar', { name: 'Selected documents' });
  await expect(bar).toBeHidden();

  await page.getByRole('checkbox', { name: 'Select sample.md', exact: true }).click();
  await expect(bar).toContainText('1 selected');

  // With a selection active, a plain click selects instead of opening.
  await page.getByRole('link', { name: 'sample.pdf', exact: true }).click();
  await expect(bar).toContainText('2 selected');
  await expect(page).toHaveURL(/\/app/);

  await bar.getByRole('button', { name: 'Move', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New folder…', exact: true }).click();
  await page.getByRole('textbox').fill('Reading list');

  // The first read of the new folder must not race the real create-and-move request.
  const folderEvents: string[] = [];
  page.on('response', response => {
    if (response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/folders' && response.ok()) {
      folderEvents.push('folder saved');
    }
  });
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === '/api/v1/documents' && url.searchParams.has('folderId')) {
      folderEvents.push('folder requested');
    }
  });
  await page.keyboard.press('Enter');
  await expect(bar).toBeHidden();
  await expect(page.getByRole('button', { name: 'Reading list 2', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'sample.md', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'sample.pdf', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'sample.epub', exact: true })).toHaveCount(0);
  expect(folderEvents.slice(0, 2)).toEqual(['folder saved', 'folder requested']);

  await page.getByRole('button', { name: 'All Documents 3', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Select sample.epub', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();

  await page.keyboard.press('ControlOrMeta+a');
  await expect(bar).toContainText('3 selected');
  await bar.getByRole('button', { name: 'Delete', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Delete Documents', exact: true });
  await expect(confirmation).toContainText('these 3 documents');
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'items' })).toContainText('0 items');
  await expect(bar).toBeHidden();
});

test('a folder write does not override later sidebar navigation', async ({ page }) => {
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, [resolve('tests/files/sample.md')]);

  let releaseSave!: () => void;
  let requestStarted!: () => void;
  const pending = new Promise<void>(resolve => { releaseSave = resolve; });
  const intercepted = new Promise<void>(resolve => { requestStarted = resolve; });
  let releasePdfRead!: () => void;
  let capturedPdfRead!: () => void;
  const pendingPdfRead = new Promise<void>(resolve => { releasePdfRead = resolve; });
  const pdfReadCaptured = new Promise<void>(resolve => { capturedPdfRead = resolve; });
  await page.route(url => url.pathname === '/api/v1/documents' && url.searchParams.get('type') === 'pdf', async route => {
    // Capture a real response from before the write committed, but hold its
    // delivery until the new folder is visible. A post-write read must win.
    const response = await route.fetch();
    capturedPdfRead();
    await pendingPdfRead;
    try {
      await route.fulfill({ response });
    } catch (error) {
      if (response.status() !== 200) throw error;
      // The app can abort this stale request when it issues the new one.
    }
  }, { times: 1 });
  await page.route('**/api/v1/folders', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    requestStarted();
    await pending;
    await route.continue();
  });

  await page.getByRole('checkbox', { name: 'Select sample.md', exact: true }).click();
  await page.getByRole('toolbar', { name: 'Selected documents' }).getByRole('button', { name: 'Move', exact: true }).click();
  await page.getByRole('menuitem', { name: 'New folder…', exact: true }).click();
  await page.getByRole('textbox').fill('Later folder');
  try {
    await page.keyboard.press('Enter');
    await intercepted;
    await page.getByRole('button', { name: 'PDF', exact: true }).click();
    await pdfReadCaptured;
    releaseSave();
    await expect(page.getByRole('button', { name: /^Later folder(?: 1)?$/ })).toBeVisible();
  } finally {
    releaseSave();
    releasePdfRead();
  }

  await expect(page.getByRole('button', { name: 'Later folder 1', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'sample.md', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Later folder 1', exact: true }).click();
  await expect(page.getByRole('link', { name: 'sample.md', exact: true })).toBeVisible();
});

test('a click in the library banner keeps the selection, and a click on empty space clears it', async ({ page }) => {
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, [resolve('tests/files/sample.md'), resolve('tests/files/sample.pdf')]);
  const bar = page.getByRole('toolbar', { name: 'Selected documents' });
  const banner = page.getByRole('complementary', { name: 'New look', exact: true });
  await expect(banner).toBeVisible();

  for (const view of ['Icons view', 'List view']) {
    await page.getByRole('button', { name: view, exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select sample.md', exact: true }).click();
    await expect(bar).toContainText('1 selected');
    await banner.getByText('OpenReader has a new look').click();
    await expect(bar).toContainText('1 selected');
    const scroller = banner.locator('xpath=../..');
    const { height } = (await scroller.boundingBox())!;
    await scroller.click({ position: { x: 5, y: height - 5 } });
    await expect(bar).toBeHidden();
  }

  await page.getByRole('checkbox', { name: 'Select sample.md', exact: true }).click();
  await banner.getByRole('button', { name: 'Dismiss new look banner', exact: true }).click();
  await expect(banner).toBeHidden();
  await expect(bar).toContainText('1 selected');
});
