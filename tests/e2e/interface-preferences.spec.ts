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
  await page.getByRole('radiogroup', { name: 'Library names', exact: true }).getByRole('radio', { name: 'Under cover', exact: true }).click();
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
  await page.getByRole('radiogroup', { name: 'Sidebar', exact: true }).getByRole('radio', { name: 'Docked', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.goto('/app');
  await expect.poll(left).toBe(0);
});
