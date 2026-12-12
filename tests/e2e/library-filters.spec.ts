import { resolve } from 'node:path';

import { expect, test } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { uploadLibraryFiles } from './support/upload';
import { LIBRARY_PAGE_SIZE } from '../../src/lib/client/api/documents';

test('anonymous user narrows the library by search words and reading status', async ({ page }) => {
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, [
    resolve('tests/files/sample.md'),
    resolve('tests/files/sample.pdf'),
  ]);

  const pdfLink = page.getByRole('link', { name: 'sample.pdf', exact: true });
  const markdownLink = page.getByRole('link', { name: 'sample.md', exact: true });

  // Every word must match, case-insensitively.
  const search = page.getByRole('searchbox', { name: 'Search documents' });
  await search.fill('SAMPLE pdf');
  await expect(pdfLink).toBeVisible();
  await expect(markdownLink).toBeHidden();
  await search.fill('');
  await expect(markdownLink).toBeVisible();

  // Freshly uploaded documents are unread.
  await page.getByRole('combobox', { name: /^Reading status/ }).click();
  await page.getByRole('option', { name: 'In progress', exact: true }).click();
  await expect(pdfLink).toBeHidden();
  await expect(markdownLink).toBeHidden();

  await page.getByRole('combobox', { name: /^Reading status/ }).click();
  await page.getByRole('option', { name: 'Not started', exact: true }).click();
  await expect(pdfLink).toBeVisible();
  await expect(markdownLink).toBeVisible();
});

test('library search reaches beyond the first server page and Load more continues the sort', async ({ page }) => {
  test.setTimeout(75_000);
  await enterAnonymousLibrary(page);
  const files = Array.from({ length: LIBRARY_PAGE_SIZE + 1 }, (_, index) => ({
    name: `Chapter ${index + 1}.txt`,
    mimeType: 'text/plain',
    buffer: Buffer.from(`A short test text for library chapter number ${index + 1}.`),
  }));
  await uploadLibraryFiles(page, files, { waitForLibraryEntries: false });

  const list = page.getByRole('link', { name: /^Chapter \d+\.txt$/ });
  const last = page.getByRole('link', { name: files.at(-1)!.name, exact: true });
  const more = page.getByRole('button', { name: 'Load more', exact: true });
  await expect(more).toBeVisible({ timeout: 45_000 });
  await expect(list).toHaveCount(LIBRARY_PAGE_SIZE);
  await expect(last).toHaveCount(0);

  const search = page.getByRole('searchbox', { name: 'Search documents' });
  await search.fill(files.at(-1)!.name);
  await expect(last).toBeVisible();
  await expect(list).toHaveCount(1);
  await expect(more).toHaveCount(0);
  await search.clear();
  await expect(last).toHaveCount(0);
  await more.click();
  await expect(list).toHaveText(files.map(file => file.name));
  await expect(more).toHaveCount(0);
});
