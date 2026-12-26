import { resolve } from 'node:path';
import { test, expect, type Page, type Locator } from '@playwright/test';

async function enterByTouch(page: Page) {
  await page.goto('/app');
  // On a small screen the delayed consent banner can cover the guest button.
  const decline = page.getByRole('button', { name: 'Decline Non-Essential', exact: true });
  await decline.tap();
  await expect(decline).toBeHidden();
  await page.getByRole('button', { name: 'Continue as guest', exact: true }).tap();
  const privacy = page.getByRole('dialog', { name: 'Privacy & Data Usage', exact: true });
  await privacy.getByRole('checkbox').tap();
  await privacy.getByRole('button', { name: 'Continue', exact: true }).tap();
  await page.getByRole('button', { name: 'Close changelog', exact: true }).tap();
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

test.describe('foldable display', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('Model & Voice stays touch-operable when unfolding and crossing responsive breakpoints', async ({ page }) => {
    test.setTimeout(120_000);
    await enterByTouch(page);
    await page.goto('/app/settings?section=api');
    const control = page.getByRole('combobox', { name: 'Model', exact: true });
    await expect(control).toBeVisible();
    for (const width of [390, 480, 540, 600, 639, 640, 660, 767, 768, 820, 900, 1024, 390]) {
      await test.step(`viewport ${width}px`, async () => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : Math.round(width * 1.22) });
        await control.scrollIntoViewIfNeeded();
        await control.tap();
        await expect(control).toHaveAttribute('aria-expanded', 'true');
        await expect(control).toHaveAttribute('aria-controls', /.+/);
        const list = page.locator(`[id="${await control.getAttribute('aria-controls')}"]`);
        await expect(list).toBeVisible();
        const next = (await control.innerText()).includes('KittenTTS') ? 'Orpheus' : 'KittenTTS';
        await list.getByRole('option', { name: next, exact: true }).tap();
        await expect(control).toHaveAttribute('aria-expanded', 'false');
        await expect(control).toContainText(next);
      });
    }
  });
});

test.describe('library footer actions', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('signed-in footer actions have independent touch targets in the phone and wide drawers', async ({ page, playwright }, testInfo) => {
    test.setTimeout(70_000);
    const { createAccount } = await import('./support/admin');
    const account = await createAccount(playwright, `footer-${testInfo.project.name}`);
    try {
      await page.goto('/signin');
      await page.getByRole('button', { name: 'Decline Non-Essential', exact: true }).tap();
      await page.getByPlaceholder('me@example.com').fill(account.email);
      await page.getByPlaceholder('Password', { exact: true }).fill(account.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).tap();
      await expect(page).toHaveURL(/\/app$/);
      const privacy = page.getByRole('dialog', { name: 'Privacy & Data Usage', exact: true });
      await privacy.getByRole('checkbox').tap();
      await privacy.getByRole('button', { name: 'Continue', exact: true }).tap();
      await page.getByRole('button', { name: 'Close changelog', exact: true }).tap();
      for (const width of [390, 660]) {
        await page.setViewportSize({ width, height: 844 });
        const drawer = page.getByRole('dialog', { name: 'Library', exact: true });
        await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).tap();
        await expect(drawer).toBeVisible();
        const settings = drawer.getByRole('link', { name: 'Settings', exact: true });
        const profile = drawer.getByRole('link', { name: 'Open account settings', exact: true });
        const signOut = drawer.getByRole('button', { name: 'Sign out', exact: true });
        await expect(settings).toBeInViewport({ ratio: 1 });
        await expect(profile).toBeInViewport({ ratio: 1 });
        await expect(settings).not.toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
        await expect(signOut).not.toHaveCSS('border-left-color', 'rgba(0, 0, 0, 0)');
        const a = (await settings.boundingBox())!;
        const b = (await profile.boundingBox())!;
        const c = (await signOut.boundingBox())!;
        expect(Math.round(a.height)).toBeGreaterThanOrEqual(44);
        expect(Math.round(b.height)).toBeGreaterThanOrEqual(44);
        expect(Math.round(c.width)).toBeGreaterThanOrEqual(44);
        expect(Math.abs(b.y - c.y)).toBeLessThanOrEqual(1);
        expect(b.x + b.width).toBeLessThanOrEqual(c.x + 1);
        expect(a.y + a.height).toBeLessThan(b.y);
        await drawer.getByRole('complementary').screenshot({ path: testInfo.outputPath(`footer-${width}.png`), animations: 'disabled' });
        await settings.tap();
        await expect(page).toHaveURL(/\/app\/settings(?:\?|$)/);
        await page.getByRole('link', { name: 'Close settings', exact: true }).tap();
        await expect(page).toHaveURL(/\/app$/);
        await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).tap();
        await profile.tap();
        await expect(page).toHaveURL(/section=account/);
        await page.getByRole('link', { name: 'Close settings', exact: true }).tap();
        await expect(page).toHaveURL(/\/app$/);
      }
      await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).tap();
      await page.getByRole('dialog', { name: 'Library', exact: true }).getByRole('button', { name: 'Sign out', exact: true }).tap();
      await expect(page).toHaveURL(/\/signin(?:\?|$)/);
    } finally {
      await account.remove();
    }
  });
});

// Browser touch activation can arrive without a compatibility mousedown.
async function tapWithoutCompatibilityMouseDown(control: Locator) {
  await expect(control).toBeVisible();
  await control.evaluate(element => {
    element.addEventListener('pointerdown', event => {
      if ((event as PointerEvent).pointerType !== 'touch') return;
      event.preventDefault();
      (element as HTMLElement).focus({ preventScroll: true });
    }, { once: true });
    const events: string[] = [];
    element.addEventListener('mousedown', () => events.push('mousedown'), { once: true });
    element.addEventListener('click', () => events.push('click'), { once: true });
    Object.assign(element, { touchTestEvents: events });
  });
  await control.tap();
  expect(await control.evaluate(element => (element as HTMLElement & { touchTestEvents: string[] }).touchTestEvents)).toEqual(['click']);
}

test.describe('touch click without compatibility mouse events', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 660, height: 800 } });

  test('a focused model selector opens on a touch click even without mousedown', async ({ page }) => {
    await enterByTouch(page);
    await page.goto('/app/settings?section=api');
    const model = page.getByRole('combobox', { name: 'Model', exact: true });
    await tapWithoutCompatibilityMouseDown(model);
    await expect(model).toHaveAttribute('aria-expanded', 'true');
    await expect(model).toHaveAttribute('aria-controls', /.+/);
    const list = page.locator(`[id="${await model.getAttribute('aria-controls')}"]`);
    await list.getByRole('option', { name: 'KittenTTS', exact: true }).tap();
    await expect(model).toContainText('KittenTTS');
    await expect(model).toHaveAttribute('aria-expanded', 'false');
    // A normal touch press must still open exactly once after the click-only path.
    await model.tap();
    await expect(model).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(model).toHaveAttribute('aria-expanded', 'false');
  });

  test('the library folder action menu opens on the same click-only touch path', async ({ page }) => {
    await enterByTouch(page);
    await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).tap();
    const folderActions = page.getByRole('button', { name: 'Folder actions', exact: true });
    await tapWithoutCompatibilityMouseDown(folderActions);
    await expect(folderActions).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(folderActions).toHaveAttribute('aria-expanded', 'false');
  });
});
