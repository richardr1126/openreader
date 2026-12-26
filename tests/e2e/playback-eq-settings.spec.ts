import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { chooseReaderMenu } from './support/reader';
import { uploadLibraryFiles } from './support/upload';

function eqSaved(page: Page, check: (value: Record<string, unknown>) => boolean) {
  return page.waitForResponse(response => {
    const request = response.request();
    if (request.method() !== 'PUT' || !new URL(request.url()).pathname.endsWith('/api/user/state/preferences')) return false;
    const preferences = request.postDataJSON().patch?.playbackEq;
    return preferences && response.ok() && check(preferences);
  });
}

test('playback EQ shares one persistent preference between app and reader settings', async ({ page }) => {
  test.setTimeout(60_000);
  await enterAnonymousLibrary(page);
  await page.goto('/app/settings?section=api');
  const eq = page.getByRole('switch', { name: 'Playback EQ', exact: true });
  const advanced = page.getByRole('button', { name: 'Advanced', exact: true });
  await expect(advanced).toHaveAttribute('aria-expanded', 'false');
  await expect(eq).toHaveCount(0);
  await advanced.click();
  await expect(eq).toHaveAttribute('aria-checked', 'false');
  const enabled = eqSaved(page, settings => settings.enabled === true);
  await eq.click();
  await enabled;

  const low = page.getByRole('slider', { name: 'Low EQ gain', exact: true });
  const gainSaved = eqSaved(page, settings => settings.lowDb === 2);
  await low.press('ArrowRight');
  await low.press('ArrowRight');
  await expect(low).toHaveValue('2');
  await gainSaved;
  await page.reload();
  await expect(advanced).toHaveAttribute('aria-expanded', 'false');
  await expect(eq).toHaveCount(0);
  await advanced.click();
  await expect(low).toHaveValue('2');

  await page.getByRole('link', { name: 'Close settings', exact: true }).click();
  await uploadLibraryFiles(page, resolve('tests/files/sample.md'));
  await page.getByRole('link', { name: 'sample.md', exact: true }).click();
  await chooseReaderMenu(page, 'Reader settings');
  const dialog = page.getByRole('dialog', { name: 'Document settings', exact: true });
  const readerAdvanced = dialog.getByRole('button', { name: 'Advanced', exact: true });
  await expect(readerAdvanced).toHaveAttribute('aria-expanded', 'false');
  await expect(dialog.getByRole('switch', { name: 'Playback EQ', exact: true })).toHaveCount(0);
  await readerAdvanced.click();
  await expect(dialog.getByRole('heading', { name: 'Audio (all books)', exact: true })).toBeVisible();
  await expect(dialog.getByRole('combobox', { name: 'Narration storage', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('slider', { name: 'Low EQ gain', exact: true })).toHaveValue('2');

  const resetSaved = eqSaved(page, settings => settings.lowDb === 0);
  await dialog.getByRole('button', { name: 'Reset EQ', exact: true }).click();
  await resetSaved;
  await page.goto('/app/settings?section=api');
  await advanced.click();
  await expect(low).toHaveValue('0');
  await expect(eq).toHaveAttribute('aria-checked', 'true');
});
