import { resolve } from 'node:path';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { expect, test } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { uploadLibraryFiles } from './support/upload';
import { chooseReaderMenu } from './support/reader';
import type { ReaderBootstrapResult } from '@/types/reader-bootstrap';

test('a PDF reader at 150 characters narrates the reported long sentence at a comma', async ({ page }) => {
  test.setTimeout(90_000);
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files/issue-346-clause-breaks.pdf'));
  await page.getByRole('link', { name: 'issue-346-clause-breaks.pdf', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeEnabled({ timeout: 60_000 });
  await chooseReaderMenu(page, 'Reader settings');
  const settings = page.getByRole('dialog', { name: 'Document settings', exact: true });
  await settings.getByRole('button', { name: 'Advanced', exact: true }).click();
  const length = settings.getByRole('combobox', { name: 'Max segment length', exact: true });
  await length.click();
  await page.getByRole('option', { name: '150 characters', exact: true }).click();
  const ready = page.waitForResponse(async response => {
    if (!new URL(response.url()).pathname.endsWith('/reader-bootstrap') || !response.ok()) return false;
    const result = await response.json() as ReaderBootstrapResult;
    return result.status === 'ready' && result.payload.playback.request.planning?.maxBlockLength === 150;
  }, { timeout: 60_000 });
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Change and regenerate', exact: true }).click();
  const result = await (await ready).json() as Extract<ReaderBootstrapResult, { status: 'ready' }>;
  const texts = result.payload.plan.segments.map(segment => segment.text);
  expect(texts).toContain('Mrs Joe was prodigiously busy in getting the house ready for the festivities of the day,');
  expect(texts.some(text => text.startsWith('and Joe had been put upon the kitchen door-step'))).toBe(true);
  await expect(length).toHaveText('150 characters');
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeEnabled();

  // Remove only this disposable fixture's plan. The warm app can still have
  // its immutable artifact cached, so model the cold-reader error using the
  // real operation snapshot. The worker independently verifies the lost plan
  // before accepting the repair; the clear and reopen are not mocked.
  const planId = result.payload.plan.planId;
  if (!planId) throw new Error('Expected the fixture to have a durable plan operation.');
  const operationResponse = await page.request.get(`http://127.0.0.1:8081/v1/operations/${encodeURIComponent(planId)}`, {
    headers: { Authorization: 'Bearer openreader-e2e-worker-test-only' },
  });
  expect(operationResponse.ok()).toBe(true);
  const operation = await operationResponse.json() as { opId: string; updatedAt: number };
  const repair = { operationId: operation.opId, updatedAt: operation.updatedAt };
  const key = result.payload.plan.planObjectKey!;
  expect(key).toMatch(/^openreader-e2e\/tts_playback_plan_v1\//);
  const s3 = new S3Client({ endpoint: 'http://127.0.0.1:8333', region: 'us-east-1', forcePathStyle: true,
    credentials: { accessKeyId: 'openreader-e2e', secretAccessKey: 'openreader-e2e-secret' } });
  try { await s3.send(new DeleteObjectCommand({ Bucket: 'openreader-e2e', Key: key })); }
  finally { s3.destroy(); }
  const bootstrap = '**/reader-bootstrap*';
  await page.route(bootstrap, route => route.fulfill({ json: {
    status: 'error', code: 'PLAN_CACHE_MISSING', retryable: false, cacheRepair: repair,
    message: 'The reading plan is missing while cached narration still exists. Clear the document cache to rebuild it safely.',
  } }));
  await page.reload();
  let clearRequests = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/tts/segments/clear') clearRequests += 1;
  });
  const clear = page.getByRole('button', { name: 'Clear document cache', exact: true });
  await expect(clear).toBeVisible();
  await clear.click();
  const confirmation = page.getByRole('dialog', { name: 'Clear document cache?', exact: true });
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirmation).toBeHidden();
  expect(clearRequests).toBe(0);
  await clear.click();
  await page.unroute(bootstrap);
  const cleared = page.waitForResponse(response => new URL(response.url()).pathname === '/api/tts/segments/clear' && response.ok());
  const reopened = page.waitForResponse(async response => {
    if (!new URL(response.url()).pathname.endsWith('/reader-bootstrap') || !response.ok()) return false;
    const body = await response.json() as ReaderBootstrapResult;
    return body.status === 'ready' && body.payload.playback.request.planning?.maxBlockLength === 150;
  }, { timeout: 60_000 });
  await confirmation.getByRole('button', { name: 'Clear cache', exact: true }).click();
  await cleared;
  expect(clearRequests).toBe(1);
  const rebuilt = await (await reopened).json() as Extract<ReaderBootstrapResult, { status: 'ready' }>;
  expect(rebuilt.payload.plan.planId).not.toBe(result.payload.plan.planId);
  expect(rebuilt.payload.plan.segments.map(segment => segment.text)).toEqual(texts);
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeEnabled({ timeout: 60_000 });

  // Another tab holding the previous confirmation cannot erase its replacement.
  const stale = await page.request.post('/api/tts/segments/clear', { data: { documentId: result.payload.documentId, repair } });
  expect(stale.status()).toBe(409);
  const current = await page.request.post(`/api/documents/${result.payload.documentId}/reader-bootstrap`);
  expect((await current.json()).payload.plan.planId).toBe(rebuilt.payload.plan.planId);

  // An already-open reader may hit the same terminal response while changing
  // segment length. Keep the reader visible, but offer repair instead of Retry.
  await chooseReaderMenu(page, 'Reader settings');
  await settings.getByRole('button', { name: 'Advanced', exact: true }).click();
  await length.click();
  await page.getByRole('option', { name: '300 characters', exact: true }).click();
  await page.route(bootstrap, route => route.fulfill({ json: {
    status: 'error', code: 'PLAN_CACHE_MISSING', retryable: false, cacheRepair: repair,
    message: 'The reading plan is missing. Clear the document cache to rebuild it safely.',
  } }));
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Change and regenerate', exact: true }).click();
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  const replanStatus = page.getByRole('status').filter({ hasText: 'Couldn\'t update playback' });
  await expect(replanStatus.getByRole('button', { name: 'Clear document cache', exact: true })).toBeVisible();
  await expect(replanStatus.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
  await replanStatus.getByRole('button', { name: 'Clear document cache', exact: true }).click();
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(clearRequests).toBe(1);
});
