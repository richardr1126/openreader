import { resolve } from 'node:path';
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
});
