import { expect, test, type Locator } from '@playwright/test';
import { signInAdmin } from './support/admin';
import { enterAnonymousLibrary } from './support/onboarding';

test.use({ viewport: { width: 466, height: 678 }, hasTouch: true });

async function expectUsableList(list: Locator) {
  await expect(list).toBeVisible();
  await expect.poll(() => list.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThan(30);
  await expect.poll(() => list.evaluate((element) => Number.parseFloat(getComputedStyle(element).getPropertyValue('--available-height')))).toBeGreaterThan(0);
}

test('touch selects remain usable when a standalone viewport reports a negative height', async ({ page, playwright }, testInfo) => {
  await enterAnonymousLibrary(page);
  const admin = await signInAdmin(playwright);
  const suffix = `${testInfo.project.name}-${testInfo.repeatEachIndex}`;
  const name = `Viewport test provider ${suffix}`;
  const provider = await admin.createProvider({
    slug: `viewport-${suffix}`, displayName: name, providerType: 'google-ai-studio',
    defaultModel: 'gemini-3.8-flash-tts',
  });
  try {
    await page.goto('/app/settings?section=api');
    await page.getByRole('combobox', { name: 'Provider', exact: true }).tap();
    const list = page.getByRole('listbox');
    await expectUsableList(list);
    // Exact invalid VisualViewport height measured on a real iPhone Duo Home Screen app.
    // A resize can occur with the popup open, and subsequent opens must also work.
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Object.defineProperty(viewport, 'height', { configurable: true, value: -33554432 });
      viewport.dispatchEvent(new Event('resize'));
    });
    await expectUsableList(list);
    await page.getByRole('option', { name, exact: true }).tap();
    await expect(list).toHaveCount(0);
    const model = page.getByRole('combobox', { name: 'Model', exact: true });
    await expect(model).toBeEnabled();
    await model.tap();
    await expectUsableList(list);
    await page.getByRole('option', { name: 'Gemini 3.8 Flash-Lite TTS', exact: true }).tap();
    await expect(model).toContainText('Gemini 3.8 Flash-Lite TTS');
    await expect(list).toHaveCount(0);
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Reflect.deleteProperty(viewport, 'height');
      viewport.dispatchEvent(new Event('resize'));
    });
    await model.tap();
    await expectUsableList(list);
    await page.getByRole('option', { name: 'Gemini 3.8 Flash TTS', exact: true }).tap();
    await expect(model).toContainText('Gemini 3.8 Flash TTS');
  } finally {
    await admin.deleteProvider(provider.id);
  }
});
