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
