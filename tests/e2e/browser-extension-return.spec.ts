import { expect, test } from '@playwright/test';
import { EXTENSION_RETURN_PATH } from '../../src/lib/shared/extension-consent';

test('the extension return uses the auth card without exposing OAuth data', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cookie-consent', 'accepted'));
  for (const search of [
    '?code=callback-code-test-marker&state=callback-state-test-marker',
    '?error=access_denied&error_description=callback-error-test-marker&state=callback-state-test-marker',
    '',
  ]) {
    const target = EXTENSION_RETURN_PATH + search;
    const response = await page.goto(target);
    expect(response?.status()).toBe(200);
    expect(response?.request().redirectedFrom()).toBeNull();
    expect(response?.headers()['referrer-policy']).toBe('no-referrer');
    expect(response?.headers()['cache-control']).toContain('no-store');
    const html = await response!.text();
    expect(html).not.toMatch(/callback-(code|error|state)-test-marker/);
    await expect(page).toHaveURL(url => url.pathname + url.search === target);
    const heading = page.getByRole('heading', { name: 'Return to the OpenReader extension' });
    await expect(heading).toBeVisible();
    await expect(page.getByRole('link', { name: 'OpenReader' })).toBeVisible();
    await expect(page.getByText('Open OpenReader from your browser toolbar to check your connection.')).toBeVisible();
    await expect(page.locator('script[src*="/_vercel/insights"]')).toHaveCount(0);
  }
});

for (const accepted of [false, true]) {
  test(`the callback restores ${accepted ? 'analytics' : 'the consent banner'} after leaving`, async ({ page }) => {
    if (accepted) await page.addInitScript(() => localStorage.setItem('cookie-consent', 'accepted'));
    await page.goto(EXTENSION_RETURN_PATH);
    const banner = page.getByRole('heading', { name: /cookies and analytics/i });
    const script = page.locator('script[src*="/_vercel/insights"]');
    await expect(banner).toHaveCount(0);
    await expect(script).toHaveCount(0);
    // Confirm navigation preserves this document rather than passing via reload.
    await page.evaluate(() => { document.documentElement.dataset.callbackNavigation = 'same-document'; });
    await page.getByRole('link', { name: 'OpenReader' }).click();
    await expect(page).not.toHaveURL(url => url.pathname === EXTENSION_RETURN_PATH);
    await expect(page.locator('html')).toHaveAttribute('data-callback-navigation', 'same-document');
    if (accepted) {
      await expect(script).toHaveCount(1);
      await expect(banner).toHaveCount(0);
    } else {
      await expect(banner).toBeVisible();
      await expect(script).toHaveCount(0);
    }
  });
}
