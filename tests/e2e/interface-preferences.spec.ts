import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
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
  await expect.poll(blur).toContain('blur(19px)');

  const setGlass = async (level: string) => {
    await page.goto('/app/settings?section=customize');
    await page.getByRole('slider', { name: 'Glass', exact: true }).fill(level);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.goto('/app');
  };
  await setGlass('100');
  await expect.poll(blur).toContain('blur(8px)');
  await setGlass('0');
  await expect.poll(blur).toBe('none');
});
