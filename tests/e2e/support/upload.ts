import { basename } from 'node:path';

import { expect, type FileChooser, type Page } from '@playwright/test';

export async function uploadLibraryFiles(
  page: Page,
  files: Parameters<FileChooser['setFiles']>[0],
  options: { waitForLibraryEntries?: boolean } = {},
) {
  const entries = Array.isArray(files) ? files : [files];
  const chooserPromise = page.waitForEvent('filechooser');
  await page
    .getByText('Drop your file(s) here, or click to select', { exact: true })
    .click();
  const chooser = await chooserPromise;
  await chooser.setFiles(files);

  if (options.waitForLibraryEntries === false) return;
  await Promise.all(entries.map((file) =>
    expect(page.getByRole('link', { name: typeof file === 'string' ? basename(file) : file.name, exact: true })).toBeVisible({
      timeout: 30_000,
    }),
  ));
}
