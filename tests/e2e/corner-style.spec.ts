import { expect, test } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';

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
