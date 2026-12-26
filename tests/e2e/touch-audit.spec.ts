import { resolve } from 'node:path';
import { test, expect, type Page } from '@playwright/test';

async function enterByTouch(page: Page) {
  await page.goto('/app');
  await page.getByRole('button', { name: 'Continue as guest', exact: true }).tap();
  const privacy = page.getByRole('dialog', { name: 'Privacy & Data Usage', exact: true });
  await privacy.getByRole('checkbox').tap();
  await privacy.getByRole('button', { name: 'Continue', exact: true }).tap();
  await page.getByRole('button', { name: 'Close changelog', exact: true }).tap();
  await page.getByRole('button', { name: 'Decline Non-Essential', exact: true }).tap();
}

async function chooseByTouch(page: Page, name: string | RegExp, option?: string) {
  const control = page.getByRole('combobox', { name, exact: typeof name === 'string' });
  await control.tap();
  await expect(control).toHaveAttribute('aria-expanded', 'true');
  // The previous popup may still be closing; scope to this trigger's listbox.
  await expect(control).toHaveAttribute('aria-controls', /.+/);
  const listId = await control.getAttribute('aria-controls');
  const list = page.locator(`[id="${listId}"]`);
  await expect(list).toBeVisible();
  const item = option ? list.getByRole('option', { name: option, exact: true }) : list.getByRole('option').first();
  await item.tap();
  await expect(control).toHaveAttribute('aria-expanded', 'false');
  if (option) await expect(control).toContainText(option);
}

for (const device of [
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true },
  { name: 'desktop touchscreen', viewport: { width: 1120, height: 820 }, isMobile: false },
]) {
  test.describe(device.name, () => {
    test.use({ hasTouch: true, isMobile: device.isMobile, viewport: device.viewport, actionTimeout: 10_000 });

    test('settings selects, switches, voice controls, library and reader menus respond to touch', async ({ page }) => {
      test.setTimeout(120_000);
      await enterByTouch(page);
      await page.goto('/app/settings?section=api');
      await chooseByTouch(page, 'Provider');
      const model = page.getByRole('combobox', { name: 'Model', exact: true });
      const newModel = (await model.innerText()).includes('KittenTTS') ? 'Orpheus' : 'KittenTTS';
      await chooseByTouch(page, 'Model', newModel);
      const unsaved = page.getByRole('region', { name: 'Unsaved changes', exact: true });
      await unsaved.getByRole('button', { name: 'Discard', exact: true }).tap();
      await chooseByTouch(page, 'Skip bracketed text', 'Both');
      const citations = page.getByRole('switch', { name: 'Skip citations', exact: true });
      await expect(citations).not.toBeChecked();
      await citations.tap();
      await expect(citations).toBeChecked();
      const help = page.getByRole('button', { name: 'About Citations', exact: true });
      await help.tap();
      await expect(page.getByText(/^Skip numeric references such as/)).toBeVisible();
      await help.tap();
      await expect(page.getByText(/^Skip numeric references such as/)).toBeHidden();
      await page.getByRole('button', { name: 'Advanced', exact: true }).tap();
      await chooseByTouch(page, 'Max segment length', '600 characters');
      await unsaved.getByRole('button', { name: 'Save', exact: true }).tap();
      await expect(unsaved).toBeHidden();
      await page.getByRole('link', { name: 'Close settings', exact: true }).tap();
      await expect(page).toHaveURL(/\/app$/);

      // On a phone the upload entry is in the slide-out library drawer.
      if (device.isMobile) await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).tap();
      await page.getByRole('button', { name: 'Add Documents', exact: true }).tap();
      const add = page.getByRole('dialog', { name: 'Add Documents', exact: true });
      await expect(add).toBeVisible();
      await add.getByRole('button', { name: 'Close dialog', exact: true }).tap();
      await expect(add).toBeHidden();
      if (device.isMobile) {
        const library = page.getByRole('dialog', { name: 'Library', exact: true });
        await library.getByRole('button', { name: 'All Documents', exact: true }).tap();
        await expect(library).toBeHidden();
      }
      const chooser = page.waitForEvent('filechooser');
      await page.getByText('Drop your file(s) here, or click to select', { exact: true }).tap();
      await (await chooser).setFiles(resolve('tests/files/sample.md'));
      const doc = page.getByRole('link', { name: 'sample.md', exact: true });
      await expect(doc).toBeVisible();
      if (device.isMobile) {
        const filters = page.getByRole('button', { name: 'View, sort, and filter options', exact: true });
        await filters.tap();
        const status = page.getByRole('radiogroup', { name: 'Reading status', exact: true });
        await status.getByRole('radio', { name: 'In progress', exact: true }).tap();
        await expect(doc).toBeHidden();
        await status.getByRole('radio', { name: 'Any', exact: true }).tap();
        await expect(doc).toBeVisible();
        await filters.tap();
        await expect(status).toBeHidden();
      } else {
        await chooseByTouch(page, /^Reading status:/, 'In progress');
        await expect(doc).toBeHidden();
        await chooseByTouch(page, /^Reading status:/, 'Any status');
        await expect(doc).toBeVisible();
      }
      await doc.tap();
      await expect(page.getByRole('region', { name: 'Document text', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Menu', exact: true }).tap();
      await page.getByRole('button', { name: 'Reader settings', exact: true }).tap();
      const settings = page.getByRole('dialog', { name: 'Document settings', exact: true });
      await expect(settings).toBeVisible();
      await page.getByRole('button', { name: 'Advanced', exact: true }).tap();
      await chooseByTouch(page, 'Max segment length', '600 characters');
      await settings.getByRole('button', { name: 'Close', exact: true }).tap();
      await page.getByRole('button', { name: /^Voice:/ }).first().tap();
      const voice = page.getByRole('dialog', { name: 'Voice', exact: true });
      await expect(voice).toBeVisible();
      await voice.getByRole('button', { name: 'Close', exact: true }).tap();
    });
  });
}

test.describe('hybrid input', () => {
  test.use({ hasTouch: true, viewport: { width: 1120, height: 820 } });

  test('the shared model selector can switch between touch, mouse and keyboard on one device', async ({ page }) => {
    await enterByTouch(page);
    await page.goto('/app/settings?section=api');
    const model = page.getByRole('combobox', { name: 'Model', exact: true });
    await expect(model).toBeVisible();
    await model.focus();
    await model.press('Enter');
    await expect(model).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(model).toHaveAttribute('aria-expanded', 'false');

    // Hit the chevron, not just the center of the label.
    const bounds = (await model.boundingBox())!;
    await model.tap({ position: { x: bounds.width - 12, y: bounds.height / 2 } });
    await expect(model).toHaveAttribute('aria-expanded', 'true');
    await page.getByRole('heading', { name: 'Model & Voice', exact: true }).tap();
    await expect(model).toHaveAttribute('aria-expanded', 'false');

    await model.click();
    await expect(model).toHaveAttribute('aria-expanded', 'true');
    await expect(model).toHaveAttribute('aria-controls', /.+/);
    const modelList = page.locator(`[id="${await model.getAttribute('aria-controls')}"]`);
    const next = (await model.innerText()).includes('KittenTTS') ? 'Orpheus' : 'KittenTTS';
    await modelList.getByRole('option', { name: next, exact: true }).tap();
    await expect(model).toHaveAttribute('aria-expanded', 'false');
    await expect(model).toContainText(next);
    await model.tap();
    await expect(model).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(model).toHaveAttribute('aria-expanded', 'false');
    await expect(model).toBeFocused();
  });
});
