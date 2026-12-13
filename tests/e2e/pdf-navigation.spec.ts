import { resolve } from 'node:path';

import { expect, test } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { uploadLibraryFiles } from './support/upload';

test('anonymous user navigates PDF pages, zoom, and page modes', async ({ page }) => {
  test.setTimeout(90_000);
  await enterAnonymousLibrary(page);

  await uploadLibraryFiles(page, resolve('tests/files/sample.pdf'));

  const pdfLink = page.getByRole('link', { name: 'sample.pdf', exact: true });
  await expect(pdfLink).toBeVisible();
  await pdfLink.click();

  await expect(page).toHaveURL(/\/pdf\/[a-f0-9]+$/);
  await expect(page.getByRole('heading', { name: 'sample.pdf', exact: true })).toBeVisible({
    timeout: 60_000,
  });

  const previousPage = page.getByRole('button', { name: 'Previous page', exact: true });
  const nextPage = page.getByRole('button', { name: 'Next page', exact: true });
  const pageOne = page.getByRole('region', { name: 'PDF page 1', exact: true });
  const pageTwo = page.getByRole('region', { name: 'PDF page 2', exact: true });
  const reader = page.locator('.pdf-viewer');
  const pager = page.getByRole('group', { name: 'Reading position', exact: true });
  // The reader runs under the player bar, and pads its end so the last page
  // scrolls clear of the pager.
  const expectPageClearOfPager = async () => {
    await expect(pager).toBeVisible();
    await expect.poll(async () => {
      const [readerBox, pagerBox] = await Promise.all([reader.boundingBox(), pager.boundingBox()]);
      if (!readerBox || !pagerBox) return -Infinity;
      const endPadding = await reader.evaluate((element) => parseFloat(getComputedStyle(element).paddingBottom));
      return endPadding - (readerBox.y + readerBox.height - pagerBox.y);
    }).toBeGreaterThanOrEqual(0);
  };

  await expect(pageOne).toBeInViewport();
  await expectPageClearOfPager();
  await expect(previousPage).toBeDisabled();
  const playbackPosition = page.getByRole('slider', { name: 'Playback position', exact: true });
  const originalPosition = await playbackPosition.inputValue();
  await nextPage.click();
  await expect(page.getByText('Chapter Two', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '2 / 2', exact: true })).toBeVisible();
  await expect(nextPage).toBeDisabled();
  await expect(playbackPosition).toHaveValue(originalPosition);
  await expect(page.getByRole('button', { name: 'Follow narration', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Return to narration', exact: true }).click();
  await expect(page.getByRole('button', { name: '1 / 2', exact: true })).toBeVisible();
  await expect(playbackPosition).toHaveValue(originalPosition);
  await nextPage.click();

  await page.getByRole('button', { name: '2 / 2', exact: true }).click();
  const pageNumber = page.getByRole('textbox', { name: 'Page number', exact: true });
  await pageNumber.fill('1');
  await pageNumber.press('Enter');
  await expect(pageNumber).toBeHidden();
  await expect(page.getByRole('button', { name: '1 / 2', exact: true })).toBeFocused();
  await expect(page.getByText('Chapter One', { exact: true })).toBeVisible();

  // Shift with an arrow turns the page; a plain arrow stays a sentence skip.
  await page.keyboard.press('Shift+ArrowRight');
  await expect(page.getByRole('button', { name: '2 / 2', exact: true })).toBeVisible();
  await page.keyboard.press('Shift+ArrowLeft');
  await expect(page.getByRole('button', { name: '1 / 2', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  const zoomControls = page.getByLabel('Zoom controls', { exact: true });
  await zoomControls.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect(zoomControls).toContainText('110%');
  await expectPageClearOfPager();
  await zoomControls.getByRole('button', { name: 'Zoom out', exact: true }).click();
  await expect(zoomControls).toContainText('100%');
  await page.keyboard.press('Escape');
  await expect(zoomControls).toBeHidden();

  const readerSettings = page.getByRole('dialog', { name: 'Document settings', exact: true });
  // The panel slides in; a click during the slide can miss its moving target.
  const openReaderSettings = async () => {
    await page.getByRole('button', { name: 'Open settings', exact: true }).click();
    await expect(readerSettings).toBeInViewport({ ratio: 1 });
  };
  await openReaderSettings();
  const pageMode = readerSettings.getByRole('combobox', { name: 'Page mode', exact: true });
  await expect(pageMode).toHaveText('Single page');
  const documentStorage = readerSettings.getByLabel('Document storage usage', { exact: true });
  await expect(documentStorage).toContainText('Audio for current settings');
  await expect(readerSettings.getByRole('button', { name: 'Reclaim unused audio', exact: true })).toBeVisible();
  await expect(readerSettings.getByRole('button', { name: 'Clear document cache', exact: true })).toBeEnabled();
  await pageMode.click();
  await page.getByRole('option', { name: 'Two pages', exact: true }).click();
  await expect(pageMode).toHaveText('Two pages');
  await readerSettings.getByRole('button', { name: 'Save', exact: true }).click();
  await readerSettings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(pageOne).toBeInViewport();
  await expect(pageTwo).toBeInViewport();
  await expectPageClearOfPager();

  await openReaderSettings();
  await pageMode.click();
  await page.getByRole('option', { name: 'Continuous scroll', exact: true }).click();
  await expect(pageMode).toHaveText('Continuous scroll');
  await readerSettings.getByRole('button', { name: 'Save', exact: true }).click();
  await readerSettings.getByRole('button', { name: 'Close', exact: true }).click();

  await expect(pageOne).toBeInViewport();
  await expectPageClearOfPager();
  await nextPage.click();
  await expect(page.getByRole('button', { name: '2 / 2', exact: true })).toBeVisible();
  await expect(pageTwo).toBeInViewport();
  await expect(page.getByText('Chapter Two', { exact: true })).toBeVisible({ timeout: 15_000 });

  await pageTwo.hover();
  await page.mouse.wheel(0, -10_000);
  await expect(page.getByRole('button', { name: '1 / 2', exact: true })).toBeVisible();
  await expect(pageOne).toBeInViewport();

  await page.getByRole('link', { name: 'Back to documents', exact: true }).click();
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole('link', { name: 'sample.pdf', exact: true })).toBeVisible();
});

test('PDF narration reveals the highlight on the right of a zoomed mixed-size spread', async ({ page }) => {
  test.setTimeout(150_000);
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files/mixed-size-spreads.pdf'));
  await page.getByRole('link', { name: 'mixed-size-spreads.pdf', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'mixed-size-spreads.pdf', exact: true }))
    .toBeVisible({ timeout: 120_000 });

  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Document settings', exact: true });
  await expect(settings).toBeInViewport({ ratio: 1 });
  await settings.getByRole('combobox', { name: 'Page mode', exact: true }).click();
  await page.getByRole('option', { name: 'Two pages', exact: true }).click();
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await settings.getByRole('button', { name: 'Close', exact: true }).click();

  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  const zoom = page.getByLabel('Zoom controls', { exact: true });
  const zoomIn = zoom.getByRole('button', { name: 'Zoom in', exact: true });
  for (let step = 0; step < 10; step += 1) await zoomIn.click();
  await expect(zoom).toContainText('200%');
  await page.keyboard.press('Escape');

  const position = page.getByRole('slider', { name: 'Playback position', exact: true });
  await expect.poll(async () => Number(await position.getAttribute('max'))).toBeGreaterThan(0);
  await position.press('End');
  await position.press('Enter');
  await expect(page.getByRole('button', { name: '2 / 2', exact: true })).toBeVisible();
  const highlight = page.getByRole('region', { name: 'PDF page 2', exact: true })
    .getByTestId('pdf-sentence-highlight').first();
  await expect(highlight).toBeInViewport({ ratio: 0.95 });
  await expect(page.getByRole('button', { name: 'Follow narration', exact: true }))
    .toHaveAttribute('aria-pressed', 'true');
});
