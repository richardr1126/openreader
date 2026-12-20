import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { expect, test, type Locator } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { chooseReaderMenu } from './support/reader';
import { uploadLibraryFiles } from './support/upload';

test('corner style previews live, discards, and persists after save', async ({ page }) => {
  await enterAnonymousLibrary(page);
  await page.goto('/app/settings?section=customize');
  const corners = page.getByRole('radiogroup', { name: 'Corners', exact: true });
  // The choice itself is pill-shaped; the settings card around it follows the corner scale.
  const radius = () => corners.evaluate((el) => parseFloat(getComputedStyle(el.closest('.rounded-xl')!).borderTopLeftRadius));
  await expect(corners.getByRole('radio', { name: 'Default', exact: true })).toBeChecked();
  const standard = await radius();

  await corners.getByRole('radio', { name: 'Round', exact: true }).click();
  await expect.poll(radius).toBeGreaterThan(standard);
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(corners.getByRole('radio', { name: 'Default', exact: true })).toBeChecked();
  await expect.poll(radius).toBe(standard);

  await corners.getByRole('radio', { name: 'Sharp', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.reload();
  await expect(corners.getByRole('radio', { name: 'Sharp', exact: true })).toBeChecked();
  await expect.poll(radius).toBeLessThan(standard);
});

test('library names sit over the cover by default and move under it when chosen', async ({ page }) => {
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files/sample.md'));
  const cover = page.getByRole('link', { name: 'Open sample.md', exact: true });
  const name = page.locator('[data-doc-tile]').getByText('sample.md', { exact: true });
  const nameTop = async () => (await name.boundingBox())!.y;
  const coverBottom = async () => { const box = (await cover.boundingBox())!; return box.y + box.height; };
  await expect.poll(async () => (await nameTop()) < (await coverBottom())).toBe(true);
  // A text document gets an image cover from the worker, like a PDF or EPUB.
  const coverImage = page.locator('[data-doc-tile]').filter({ hasText: 'sample.md' }).locator('img[src*="/api/documents/blob/preview"]');
  await expect.poll(() => coverImage.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);

  await page.goto('/app/settings?section=customize');
  await page.getByRole('radiogroup', { name: 'Grid and gallery names', exact: true }).getByRole('radio', { name: 'Under cover', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.goto('/app');
  await expect.poll(async () => (await nameTop()) >= (await coverBottom())).toBe(true);
});

test('the library sidebar floats by default and docks to the window edge when chosen', async ({ page }) => {
  await enterAnonymousLibrary(page);
  const sidebar = page.getByRole('complementary').filter({ has: page.getByText('All Documents', { exact: true }) });
  const left = async () => (await sidebar.boundingBox())!.x;
  await expect.poll(left).toBeGreaterThan(0);

  await page.goto('/app/settings?section=customize');
  await page.getByRole('radiogroup', { name: 'Library and Settings sidebar', exact: true }).getByRole('radio', { name: 'Docked', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.goto('/app');
  await expect.poll(left).toBe(0);
});

test('the top bar floats over the library, which runs under it, and docks to the window edge when chosen', async ({ page }) => {
  await enterAnonymousLibrary(page);
  const bar = page.locator('[data-app-header] > .titlebar');
  const gapAbove = async () => (await bar.boundingBox())!.y;
  await expect.poll(gapAbove).toBeGreaterThan(0);
  // The library's content starts at the window's top edge, under the bar.
  expect((await page.locator('#main-content').boundingBox())!.y).toBe(0);

  await page.goto('/app/settings?section=customize');
  await page.getByRole('radiogroup', { name: 'Top bar', exact: true }).getByRole('radio', { name: 'Docked', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.goto('/app');
  await expect.poll(gapAbove).toBe(0);
  expect((await page.locator('#main-content').boundingBox())!.y).toBe(0);
});

test('the bars are solid, and glass only while content scrolls under them', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 380 });
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files/sample.md'));
  const topBar = page.locator('[data-app-header] > .titlebar');
  const glass = (element: HTMLElement) => getComputedStyle(element).backdropFilter !== 'none';
  expect(await topBar.evaluate(glass)).toBe(false);

  await page.getByRole('link', { name: 'Open sample.md', exact: true }).click();
  const text = page.getByRole('region', { name: 'Document text', exact: true });
  await expect(text.getByRole('heading', { name: 'Sample Markdown', level: 1 })).toBeVisible();
  const player = page.getByRole('region', { name: 'Playback controls', exact: true });
  // At the start, text runs on under the player bar but nothing is above it.
  await expect.poll(() => topBar.evaluate(glass)).toBe(false);
  await expect.poll(() => player.evaluate(glass)).toBe(true);

  await text.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await expect.poll(() => topBar.evaluate(glass)).toBe(true);
  await expect.poll(() => player.evaluate(glass)).toBe(false);

  await page.goto('/app/settings?section=customize');
  const settings = page.getByRole('region', { name: 'Customize', exact: true });
  await expect(settings).toBeVisible();
  await expect.poll(() => topBar.evaluate(glass)).toBe(false);
  await settings.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await expect.poll(() => topBar.evaluate(glass)).toBe(true);
});

test('the library scrolls its banner and documents up under the glass top bar', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 200 });
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, ['sample.md', 'sample.pdf', 'sample.epub', 'french-sample.txt', 'turkish-sample.txt']
    .map((file) => resolve('tests/files', file)));
  await expect(page.locator('[data-doc-tile]')).toHaveCount(5);
  const topBar = page.locator('[data-app-header] > .titlebar');
  const glass = (element: HTMLElement) => getComputedStyle(element).backdropFilter !== 'none';
  const barBottom = async () => { const box = (await topBar.boundingBox())!; return box.y + box.height; };
  const banner = page.getByRole('complementary', { name: 'New look', exact: true });
  // The banner opens the view's own scroll, so it goes up under the bar with the documents.
  const scroller = banner.locator('xpath=../..');
  await expect(banner).toBeVisible();
  await expect.poll(() => topBar.evaluate(glass)).toBe(false);

  await scroller.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await expect.poll(() => topBar.evaluate(glass)).toBe(true);
  await expect.poll(async () => (await banner.boundingBox())!.y).toBeLessThan(await barBottom());

  // The list's column headings are a smaller bar that floats the same gap below the top bar.
  await page.getByRole('button', { name: 'List view', exact: true }).click();
  const headings = scroller.locator(':scope > .sticky');
  await expect(headings).toBeVisible();
  await scroller.evaluate((element) => element.scrollTo(0, 0));
  await expect.poll(() => headings.evaluate(glass)).toBe(false);
  await scroller.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await expect.poll(() => headings.evaluate(glass)).toBe(true);
  const gapBelowBar = async () => Math.round((await headings.boundingBox())!.y - await barBottom());
  // Measured to the scroll area's inner edge: a scrollbar that takes up space sits outside it.
  const gapOnRight = () => headings.evaluate((element) => {
    const area = element.parentElement!;
    return Math.round(area.getBoundingClientRect().left + area.clientWidth - element.getBoundingClientRect().right);
  });
  await expect.poll(gapBelowBar).toBe(8);
  expect(await gapOnRight()).toBe(8);

  // Docked, they attach to the bar, with no rows showing between them.
  await page.evaluate(() => document.documentElement.setAttribute('data-header', 'docked'));
  await expect.poll(gapBelowBar).toBe(0);
  expect(await gapOnRight()).toBe(0);
});

test('the text reader keeps a readable column, and its zoom is the saved reading width', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files/sample.md'));
  await page.getByRole('link', { name: 'Open sample.md', exact: true }).click();
  const heading = page.getByRole('region', { name: 'Document text', exact: true })
    .getByRole('heading', { name: 'Sample Markdown', level: 1 });
  await expect(heading).toBeVisible();
  // A wide window still reads in a column, not edge to edge.
  const columnWidth = async () => (await heading.evaluate((element) => element.closest('.html-container')!.getBoundingClientRect().width));
  const fullWidth = await columnWidth();
  expect(fullWidth).toBeLessThan(800);

  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  const zoom = page.getByLabel('Zoom controls', { exact: true });
  await expect(zoom).toContainText('100%');
  await zoom.getByRole('button', { name: 'Zoom out', exact: true }).click();
  await expect(zoom).toContainText('90%');
  await expect.poll(columnWidth).toBeLessThan(fullWidth);

  await page.reload();
  await expect(heading).toBeVisible();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await expect(zoom).toContainText('90%');
});

test('the reader player bar floats by default and docks to the window edge when chosen', async ({ page }) => {
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files/sample.md'));
  await page.getByRole('link', { name: 'Open sample.md', exact: true }).click();
  await page.waitForURL(/\/html\//);
  const readerUrl = page.url();
  const player = page.getByRole('region', { name: 'Playback controls', exact: true });
  const gapBelow = async () => {
    const box = (await player.boundingBox())!;
    return page.viewportSize()!.height - (box.y + box.height);
  };
  await expect.poll(gapBelow).toBeGreaterThan(0);

  await page.goto('/app/settings?section=customize');
  await page.getByRole('radiogroup', { name: 'Reader player bar', exact: true }).getByRole('radio', { name: 'Docked', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.goto(readerUrl);
  await expect.poll(gapBelow).toBe(0);
});

test('the glass slider makes floating panels clearer, and solid at its low end', async ({ page }) => {
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files/sample.md'));
  const nameBar = page.locator('[data-doc-tile]').getByText('sample.md', { exact: true });
  const blur = () => nameBar.evaluate((el) => getComputedStyle(el.closest('.glass-pane')!).backdropFilter);
  await expect.poll(blur).toContain('blur(4px)');

  const setGlass = async (level: string) => {
    await page.goto('/app/settings?section=customize');
    await page.getByRole('slider', { name: 'Glass', exact: true }).fill(level);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.goto('/app');
  };
  await setGlass('100');
  await expect.poll(blur).toContain('blur(0px)');
  await setGlass('0');
  await expect.poll(blur).toBe('none');
});

test('the new look banner opens Customize, switches back to the old look, and stays closed', async ({ page }) => {
  await enterAnonymousLibrary(page);
  const banner = page.getByRole('complementary', { name: 'New look', exact: true });
  await expect(banner.getByRole('link', { name: 'Customize', exact: true })).toHaveAttribute('href', '/app/settings?section=customize');

  await banner.getByRole('button', { name: 'Switch back', exact: true }).click();
  await expect(banner).toBeHidden();
  // After a reload the next announcement takes its place, so the library's banners have loaded.
  await page.reload();
  await expect(page.getByRole('complementary', { name: 'OpenReader for iPhone, iPad, and Mac beta' })
    .or(page.getByRole('complementary', { name: 'OpenReader Browser Extension beta' }))).toBeVisible();
  await expect(banner).toBeHidden();

  await page.goto('/app/settings?section=customize');
  for (const pane of ['Library and Settings sidebar', 'Top bar', 'Reader player bar']) {
    await expect(page.getByRole('radiogroup', { name: pane, exact: true }).getByRole('radio', { name: 'Docked', exact: true })).toBeChecked();
  }
  await expect(page.getByRole('slider', { name: 'Glass', exact: true })).toHaveValue('0');
  await expect(page.getByRole('radiogroup', { name: 'Grid and gallery names', exact: true }).getByRole('radio', { name: 'Under cover', exact: true })).toBeChecked();
});

test("an article's cover is its own picture, not the author's photo", async ({ page }, testInfo) => {
  const picture = (width: number, height: number, color: string) => {
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    context.fillStyle = color;
    context.fillRect(0, 0, width, height);
    return `data:image/png;base64,${canvas.toBuffer('image/png').toString('base64')}`;
  };
  const article = testInfo.outputPath('article.md');
  await writeFile(article, `# Article\n\n![Author photo](${picture(300, 300, '#0000ff')})\n\nBy someone.\n\n![The \\[main\\] picture](${picture(800, 500, '#ff0000')})\n`);
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, article);

  const cover = page.locator('[data-doc-tile]').filter({ hasText: 'article.md' }).locator('img[src*="/api/documents/blob/preview"]');
  // As tall as the tile's page, so a wide picture is not stretched over it.
  await expect.poll(() => cover.evaluate((img: HTMLImageElement) => img.complete && [img.naturalWidth, img.naturalHeight])).toEqual([640, 853]);
  const [red, , blue] = await cover.evaluate(async (img: HTMLImageElement) => {
    const bitmap = await createImageBitmap(await (await fetch(img.src)).blob());
    const canvas = new OffscreenCanvas(1, 1);
    const context = canvas.getContext('2d')!;
    context.drawImage(bitmap, bitmap.width / 2, bitmap.height / 2, 1, 1, 0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  });
  expect(red).toBeGreaterThan(200);
  expect(blue).toBeLessThan(60);
});

test('controls keep clear of a clock and camera beside the page', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium can pretend that part of the screen is covered.');
  const screen = { width: 466, height: 678 };
  const covered = { top: 40, right: 84 };
  await page.setViewportSize(screen);
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('Emulation.setSafeAreaInsetsOverride', { insets: covered });
  const expectClear = async (control: Locator) => {
    await expect(control).toBeVisible();
    await expect.poll(async () => {
      const box = (await control.boundingBox())!;
      return box.y >= covered.top && box.x >= 0 && box.x + box.width <= screen.width - covered.right;
    }).toBe(true);
  };

  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files/sample.md'));
  await expectClear(page.getByRole('button', { name: 'View, sort, and filter options', exact: true }));
  await expectClear(page.getByRole('complementary', { name: 'New look', exact: true }));
  await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Library', exact: true });
  await expectClear(drawer.getByRole('button', { name: 'Add Documents' }));
  // A modal scrolls within the safe area, so nothing scrolls up under the clock.
  await expect.poll(async () => (await drawer.boundingBox())!.y).toBe(covered.top);
  await page.keyboard.press('Escape');
  // On a narrow screen the drawer ends before the covered edge.
  await page.setViewportSize({ width: 320, height: screen.height });
  await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).click();
  // Measured on the drawer's frame, which does not slide in.
  const frame = (await drawer.locator('[data-modal-backdrop]').last().boundingBox())!;
  expect(frame.x + frame.width).toBeLessThanOrEqual(320 - covered.right);
  await page.keyboard.press('Escape');
  await page.setViewportSize(screen);

  await page.getByRole('link', { name: 'Open sample.md', exact: true }).click();
  await page.waitForURL(/\/html\//);
  await expectClear(page.getByRole('region', { name: 'Playback controls', exact: true }));
  await chooseReaderMenu(page, 'Contents');
  await expectClear(page.getByRole('button', { name: 'Close', exact: true }).last());
});
