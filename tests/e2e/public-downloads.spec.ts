import { devices, expect, test } from '@playwright/test';

const appStore = 'https://apps.apple.com/app/id6815458359';
const testFlight = 'https://testflight.apple.com/join/eJTYjDwV';

test('visitors can find stable Apple downloads, beta access, and Desktop installers', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Get on the App Store', exact: true })).toHaveAttribute('href', appStore);
  await expect(page.getByRole('link', { name: 'TestFlight beta', exact: true })).toHaveAttribute('href', testFlight);
  await page.getByRole('link', { name: 'Desktop downloads', exact: true }).click();
  await expect(page).toHaveURL(/\/download#platforms$/);
  const desktop = page.getByRole('region', { name: 'OpenReader Desktop', exact: true });
  for (const platform of ['macOS', 'Windows', 'Linux']) {
    await expect(desktop.getByRole('heading', { name: platform, exact: true })).toBeVisible();
  }
  const apple = page.getByRole('region', { name: 'OpenReader for Apple devices.' });
  await expect(apple.getByRole('link', { name: 'Get on the App Store' })).toHaveAttribute('href', appStore);
  await expect(apple.getByRole('link', { name: 'Join TestFlight beta' })).toHaveAttribute('href', testFlight);
});

test.describe('on iPhone', () => {
  test.use({ userAgent: devices['iPhone 15'].userAgent, viewport: { width: 390, height: 844 }, hasTouch: true });

  test('the App Store is the recommended download and TestFlight remains accessible', async ({ page }) => {
    await page.goto('/download');
    const stable = page.getByRole('link', { name: 'Get on the App Store' }).first();
    await expect(stable).toHaveAttribute('href', appStore);
    await expect(stable).toBeInViewport();
    const apple = page.getByRole('region', { name: 'OpenReader for Apple devices.' });
    await expect(apple.getByRole('link', { name: 'Join TestFlight beta' })).toHaveAttribute('href', testFlight);
    await page.getByRole('link', { name: 'All Desktop installers' }).click();
    await expect(page).toHaveURL(/\/download#platforms$/);
    await expect(page.getByRole('heading', { name: 'OpenReader Desktop', exact: true })).toBeInViewport();
  });
});
