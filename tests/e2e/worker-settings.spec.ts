import { expect, test } from '@playwright/test';
import type { WorkerSettingsSnapshot } from '@openreader/runtime-config/compute-limit-broker';
import { signInAdmin } from './support/admin';
import { enterAnonymousLibrary } from './support/onboarding';

test('an admin can hide the narration storage picker without resetting a reader preference', async ({ page, browser, baseURL, playwright }, testInfo) => {
  // One writer: the flag is shared by every browser project in this run.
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
    await expect(picker).toHaveValue('opus');

    await adminPage.goto('/app/settings?section=providers');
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
    await expect(page.getByRole('switch', { name: 'Playback EQ', exact: true })).toBeVisible();
    await expect(picker).toHaveCount(0);
    expect((await (await page.request.get('/api/user/state/preferences')).json()).preferences.audioStorageFormat).toBe('opus');

    const reset = await adminPage.request.patch('/api/admin/settings', { data: { updates: {}, reset: [key] } });
    expect(reset.status()).toBe(200);
    changed = false;
    await page.reload();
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

test('Advanced shows the running worker’s values without making overrides', async ({ page, playwright }) => {
  expect((await page.request.get('/api/admin/worker-settings')).status()).toBe(401);
  const admin = await signInAdmin(playwright);
  await page.context().addCookies(admin.cookies);
  await page.goto('/app/settings?section=providers');
  const timeout = page.getByRole('spinbutton', { name: 'PDF idle timeout' });
  await expect(page.getByText('Background generation', { exact: true })).toBeVisible();
  await expect(timeout).toBeHidden();
  const response = page.waitForResponse(r => r.url().endsWith('/api/admin/worker-settings'));
  await page.getByText('Advanced', { exact: true }).click();
  const snapshot: WorkerSettingsSnapshot = await (await response).json();
  expect(snapshot.overrides.computePdfTimeoutMs).toBeUndefined();
  const seconds = snapshot.values.computePdfTimeoutMs / 1000;
  await expect(timeout).toHaveValue(String(seconds));
  const save = page.getByRole('button', { name: 'Save (1)', exact: true });
  await expect(save).toBeHidden();
  await timeout.fill(String(seconds + 1));
  await expect(save).toBeVisible();
  await timeout.fill(String(seconds));
  await expect(save).toBeHidden();
});

test('a failed readback does not clear a pending override', async ({ page, playwright }) => {
  const admin = await signInAdmin(playwright);
  await page.context().addCookies(admin.cookies);
  await page.route('**/api/admin/settings', async route => {
    const response = await route.fetch();
    const settings = await response.json();
    settings.values.computePdfTimeoutMs = 315_000;
    settings.sources.computePdfTimeoutMs = 'admin';
    await route.fulfill({ status: response.status(), json: settings });
  });
  await page.goto('/app/settings?section=providers');
  await page.getByText('Advanced', { exact: true }).click();
  await expect(page.getByText(/Pending · In use:/)).toBeVisible();
  await page.route('**/api/admin/worker-settings', route => route.fulfill({ json: null }));
  await page.getByRole('button', { name: 'Refresh values' }).click();
  await expect(page.getByText('Live worker values unavailable.', { exact: true })).toBeVisible();
  await expect(page.getByText('Pending confirmation', { exact: true })).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: 'PDF idle timeout' })).toHaveValue('315');
});

test('the in-use value can be saved again while a reset is pending', async ({ page, playwright }) => {
  const admin = await signInAdmin(playwright);
  await page.context().addCookies(admin.cookies);
  await page.route('**/api/admin/worker-settings', async route => {
    const response = await route.fetch();
    const report: WorkerSettingsSnapshot = await response.json();
    report.overrides.computePdfTimeoutMs = 315_000;
    report.values.computePdfTimeoutMs = 315_000;
    await route.fulfill({ status: response.status(), json: report });
  });
  await page.goto('/app/settings?section=providers');
  await page.getByText('Advanced', { exact: true }).click();
  await expect(page.getByText('Pending · In use: 315 s', { exact: true })).toBeVisible();
  const timeout = page.getByRole('spinbutton', { name: 'PDF idle timeout' });
  await timeout.fill('316');
  await timeout.fill('315');
  await expect(page.getByRole('button', { name: 'Save (1)', exact: true })).toBeVisible();
});
