import { expect, test } from '@playwright/test';
import { signInAdmin } from './support/admin';
import { declineOptionalCookies, enterAnonymousLibrary } from './support/onboarding';

test('an admin can hide the narration storage picker without resetting a reader preference', async ({ page, browser, baseURL, playwright }, testInfo) => {
  // Exercise persistence once against the shared server. The separate reader
  // journey below runs in every browser and repeat with context-local inputs.
  test.skip(testInfo.project.name !== 'chromium' || testInfo.repeatEachIndex !== 0);
  test.setTimeout(60_000);
  const admin = await signInAdmin(playwright);
  const adminContext = await browser.newContext({ baseURL });
  await adminContext.addCookies(admin.cookies);
  const adminPage = await adminContext.newPage();
  const key = 'showNarrationStoragePicker';
  let changed = false;
  try {
    await enterAnonymousLibrary(page);
    expect((await page.request.put('/api/user/state/preferences', {
      data: { patch: { audioStorageFormat: 'opus' }, clientUpdatedAtMs: Date.now() },
    })).ok()).toBe(true);
    await page.goto('/app/settings?section=api');
    const picker = page.getByRole('combobox', { name: 'Narration storage', exact: true });
    const advanced = page.getByRole('button', { name: 'Advanced', exact: true });
    await expect(advanced).toHaveAttribute('aria-expanded', 'false');
    await expect(picker).toHaveCount(0);
    await advanced.click();
    await expect(picker).toHaveValue('opus');

    await adminPage.goto('/app/settings?section=providers');
    await declineOptionalCookies(adminPage);
    const toggle = adminPage.getByRole('switch', { name: 'Show narration storage picker', exact: true });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    const saved = adminPage.waitForResponse(response =>
      response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/admin/settings');
    await toggle.click();
    changed = true;
    await adminPage.getByRole('button', { name: 'Save (1)', exact: true }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect((await response.json()).values[key]).toBe(false);
    await page.reload();
    await advanced.click();
    await expect(page.getByRole('switch', { name: 'Playback EQ', exact: true })).toBeVisible();
    await expect(picker).toHaveCount(0);
    expect((await (await page.request.get('/api/user/state/preferences')).json()).preferences.audioStorageFormat).toBe('opus');

    const reset = await adminPage.request.patch('/api/admin/settings', { data: { updates: {}, reset: [key] } });
    expect(reset.status()).toBe(200);
    changed = false;
    await page.reload();
    await advanced.click();
    await expect(picker).toHaveValue('opus');
  } finally {
    try {
      if (changed) {
        const reset = await adminPage.request.patch('/api/admin/settings', { data: { updates: {}, reset: [key] } });
        expect(reset.status()).toBe(200);
      }
    } finally {
      await adminContext.close();
    }
  }
});

test('a reader sees the picker only when enabled and keeps their format', async ({ page }) => {
  await enterAnonymousLibrary(page);
  expect((await page.request.put('/api/user/state/preferences', {
    data: { patch: { audioStorageFormat: 'opus' }, clientUpdatedAtMs: Date.now() },
  })).ok()).toBe(true);

  // Change this reader's bootstrap input, not the global admin setting shared
  // by other browser projects. The admin journey verifies the real write.
  let visible = true;
  await page.route(url => url.pathname === '/app/settings' && url.searchParams.get('section') === 'api', async route => {
    const response = await route.fetch();
    const html = await response.text();
    const flag = /("showNarrationStoragePicker":)(?:true|false)/;
    expect(html).toMatch(flag);
    await route.fulfill({ response, body: html.replace(flag, (_, key) => key + visible) });
  });

  await page.goto('/app/settings?section=api');
  const picker = page.getByRole('combobox', { name: 'Narration storage', exact: true });
  const advanced = page.getByRole('button', { name: 'Advanced', exact: true });
  await expect(advanced).toHaveAttribute('aria-expanded', 'false');
  await expect(picker).toHaveCount(0);
  await advanced.click();
  await expect(picker).toHaveValue('opus');
  await expect(picker.getByRole('option')).toHaveCount(4);

  visible = false;
  await page.reload();
  await advanced.click();
  await expect(page.getByRole('switch', { name: 'Playback EQ', exact: true })).toBeVisible();
  await expect(picker).toHaveCount(0);
  const preferences = await page.request.get('/api/user/state/preferences');
  expect(preferences.ok()).toBe(true);
  expect((await preferences.json()).preferences.audioStorageFormat).toBe('opus');

  visible = true;
  await page.reload();
  await advanced.click();
  await expect(picker).toHaveValue('opus');

  // A changed choice remains a draft when the section is collapsed, just
  // like the other Model & Voice preferences.
  await picker.selectOption('mp3');
  await advanced.click();
  await expect(picker).toHaveCount(0);
  await advanced.click();
  await expect(picker).toHaveValue('mp3');
  const saveBar = page.getByRole('region', { name: 'Unsaved changes', exact: true });
  await saveBar.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(picker).toHaveValue('opus');
  await picker.selectOption('mp3');
  await saveBar.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(saveBar).toBeHidden();
  await page.reload();
  await advanced.click();
  await expect(picker).toHaveValue('mp3');
});
