import { expect, test } from '@playwright/test';
import type { WorkerSettingsSnapshot } from '@openreader/runtime-config/compute-limit-broker';
import { signInAdmin } from './support/admin';
import { declineOptionalCookies } from './support/onboarding';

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
  // The delayed consent banner can cover the footer during a WebKit click.
  await declineOptionalCookies(page);
  await page.getByText('Advanced', { exact: true }).click();
  await expect(page.getByText(/Pending · In use:/)).toBeVisible();
  await page.route('**/api/admin/worker-settings', route => route.fulfill({ json: null }));
  const refresh = page.waitForResponse(response => new URL(response.url()).pathname === '/api/admin/worker-settings');
  await page.getByRole('button', { name: 'Refresh values' }).click();
  expect(await (await refresh).json()).toBeNull();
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
