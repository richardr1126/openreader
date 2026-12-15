import { resolve } from 'node:path';

import { expect, test, type Page } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { uploadLibraryFiles } from './support/upload';
import { chooseReaderMenu } from './support/reader';

/** Adds a delay to every animation frame, as a busy device would, while armed. */
async function installSlowFrames(page: Page) {
  await page.addInitScript(() => {
    const frame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => frame((time) => {
      if (document.documentElement.dataset.slowFrames) setTimeout(() => callback(performance.now()), 400);
      else callback(time);
    });
  });
  return (armed: boolean) => page.evaluate((slow) => {
    if (slow) document.documentElement.dataset.slowFrames = 'true';
    else delete document.documentElement.dataset.slowFrames;
  }, armed);
}

test('anonymous user opens an EPUB and reads its visible book content', async ({ page }) => {
  test.setTimeout(75_000);
  const setSlowFrames = await installSlowFrames(page);
  await enterAnonymousLibrary(page);

  await uploadLibraryFiles(page, resolve('tests/files/sample.epub'));

  const epubLink = page.getByRole('link', { name: 'sample.epub', exact: true });
  await expect(epubLink).toBeVisible();
  await epubLink.click();

  await expect(page).toHaveURL(/\/epub\/[a-f0-9]+$/);
  await expect(page.getByRole('heading', { name: 'sample.epub', exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();
  const position = page.getByRole('group', { name: 'Reading position', exact: true });
  await expect(position.getByRole('button', { name: 'Previous section', exact: true })).toBeVisible();
  await expect(position.getByRole('button', { name: 'Next section', exact: true })).toBeVisible();
  await expect(page.getByRole('slider', { name: 'Playback position', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();

  const book = page.frameLocator('iframe');
  await expect(
    book.getByRole('heading', {
      name: 'The Project Gutenberg eBook of The Wonderful Wizard of Oz',
      exact: true,
    }),
  ).toBeVisible();
  await expect(book.getByRole('heading', { name: 'The Wonderful Wizard of Oz', exact: true })).toBeVisible();
  await expect(book.getByText('by L. Frank Baum', { exact: true })).toBeVisible();
  await expect(book.getByRole('link', { name: 'Chapter I. The Cyclone', exact: true })).toBeVisible();

  await expect.poll(async () => {
    const [container, frame] = await Promise.all([
      page.locator('.epub-container').boundingBox(),
      page.locator('.epub-container iframe').first().boundingBox(),
    ]);
    if (!container || !frame) return Number.POSITIVE_INFINITY;
    return Math.abs(container.height - frame.height);
  }).toBeLessThanOrEqual(1);

  // The book's own links browse; the narration cursor stays on the title.
  const playbackPosition = page.getByRole('slider', { name: 'Playback position', exact: true });
  const originalPosition = await playbackPosition.inputValue();
  await book.getByRole('link', { name: 'Chapter I. The Cyclone', exact: true }).click();
  await expect(book.getByRole('heading', { name: /^Chapter I\b/ })).toBeVisible();
  await chooseReaderMenu(page, 'Contents');
  const contents = page.getByRole('dialog', { name: 'Contents' });
  await expect(contents).toBeInViewport({ ratio: 1 });
  await expect(contents.locator('[aria-current="true"]')).toHaveText('The Wonderful Wizard of Oz');
  await expect(playbackPosition).toHaveValue(originalPosition);
  await contents.getByRole('button', { name: 'Close', exact: true }).click();
  // Resizing while the return is shown but EPUB.js has not committed it keeps the title.
  // Chapter I repeats the book title, so the byline identifies the title page.
  const titlePage = book.getByText('by L. Frank Baum', { exact: true });
  await setSlowFrames(true);
  await page.getByRole('button', { name: 'Return to narration', exact: true }).click();
  await expect(titlePage).toBeVisible();
  await page.setViewportSize({ width: 600, height: 800 });
  await page.waitForFunction(() => window.innerWidth === 600);
  await setSlowFrames(false);
  await expect(titlePage).toBeVisible();
  // At this width the document actions and reading tools share one menu.
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Reader settings', exact: true })).toBeVisible();
  await expect(page.getByLabel('Zoom controls', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(titlePage).toBeVisible();
  await expect(playbackPosition).toHaveValue(originalPosition);
  await chooseReaderMenu(page, 'Export audiobook');
  await expect(page.getByRole('list', { name: 'Audiobook chapters' })
    .getByRole('button', { name: 'Download Chapter I The Cyclone', exact: true })).toBeVisible();
});
