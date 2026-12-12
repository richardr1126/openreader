import { expect, test } from '@playwright/test';
import type { WorkerSettingsSnapshot } from '@openreader/runtime-config/compute-limit-broker';
import { signInAdmin } from './support/admin';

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
