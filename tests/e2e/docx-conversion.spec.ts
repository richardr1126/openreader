import { resolve } from 'node:path';

import { expect, test } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { uploadLibraryFiles } from './support/upload';

test('anonymous user converts a DOCX file and reads the resulting PDF', async ({ page }) => {
  test.setTimeout(180_000);
  await enterAnonymousLibrary(page);

  const isConversionTicket = (url: URL) => /^\/api\/v1\/uploads\/[^/]+\/event-ticket$/.test(url.pathname);
  const isWorkerStream = (url: URL) => /^\/v1\/operations\/[^/]+\/events$/.test(url.pathname);
  const ticketReplies: { url: string }[] = [];
  await page.route(isConversionTicket, async route => {
    const response = await route.fetch();
    if (response.ok()) ticketReplies.push(await response.json());
    await route.fulfill({ response });
  });
  const workerAttempts: string[] = [];
  // Disconnect the first worker request, not the short authorization call.
  // The second attempt still hits the real worker.
  await page.route(isWorkerStream, async route => {
    if (ticketReplies.length > 0 && new URL(ticketReplies[0].url).pathname === new URL(route.request().url()).pathname) {
      workerAttempts.push(route.request().url());
      if (workerAttempts.length === 1) {
        await route.abort('failed');
        return;
      }
    }
    await route.continue();
  });
  const conversionRequests = Promise.all([
    page.waitForRequest(request => isConversionTicket(new URL(request.url()))),
    page.waitForRequest(request => isWorkerStream(new URL(request.url()))),
  ]).then(requests => ({ requests }), cause => ({ cause: cause as unknown }));
  await uploadLibraryFiles(page, resolve('tests/files/sample.docx'), {
    waitForLibraryEntries: false,
  });

  await expect(page.getByText('Uploading', { exact: true })).toBeVisible();
  await expect(page.getByText('sample.docx', { exact: true })).toBeVisible();

  const result = await conversionRequests;
  if ('cause' in result) {
    const visible = await page.getByRole('main').ariaSnapshot({ timeout: 1000 }).catch(() => 'Main region unavailable');
    throw new Error(`DOCX stream did not open. Last visible state:\n${visible.slice(0, 3000)}`, { cause: result.cause });
  }
  const [eventsRequest, workerRequest] = result.requests;
  const eventsUrl = new URL(eventsRequest.url());
  expect(eventsRequest.method()).toBe('GET');
  expect(eventsUrl.searchParams.get('opId')).toBeTruthy();
  expect(eventsUrl.pathname).toMatch(/^\/api\/v1\/uploads\/[0-9a-f-]+\/event-ticket$/);
  const workerUrl = new URL(workerRequest.url());
  expect(workerUrl.origin).not.toBe(eventsUrl.origin);
  expect(workerUrl.pathname).toContain(`/${encodeURIComponent(eventsUrl.searchParams.get('opId')!)}/events`);
  expect(workerUrl.searchParams.has('token')).toBe(true);
  const workerHeaders = await workerRequest.allHeaders();
  expect(workerHeaders.authorization).toBeUndefined();
  expect(workerHeaders.cookie).toBeUndefined();

  const convertedPdfLink = page.getByRole('link', { name: 'sample.pdf', exact: true });
  await expect(convertedPdfLink).toBeVisible({ timeout: 60_000 });
  expect(workerAttempts).toHaveLength(2);
  expect(ticketReplies).toHaveLength(2);
  const issuedFreshTicket = new URL(workerAttempts[0]).searchParams.get('token') !== new URL(workerAttempts[1]).searchParams.get('token');
  expect(issuedFreshTicket).toBe(true);
  await expect(convertedPdfLink).toHaveAttribute('href', /^\/pdf\/[a-f0-9]+$/);
  await expect(page.getByRole('button', { name: 'PDF 1', exact: true })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('1 item');

  await convertedPdfLink.click();
  await expect(page).toHaveURL(/\/pdf\/[a-f0-9]+$/);
  await expect(
    page.getByRole('heading', { name: 'sample.pdf', exact: true }),
  ).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText('Demonstration of DOCX support in', { exact: true })).toBeVisible();
  await expect(
    page.getByText('This document demonstrates the ability of the calibre DOCX Input plugin to', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByRole('slider', { name: 'Playback position', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Previous page', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: /^1 \/ (?:[2-9]|\d{2,})$/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next page', exact: true })).toBeEnabled();
});
