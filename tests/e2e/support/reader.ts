import type { Page } from '@playwright/test';

/** Opens the reader header's ⋯ menu and chooses one of its rows. */
export async function chooseReaderMenu(page: Page, item: 'Contents' | 'Reader settings' | 'Export audiobook') {
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('button', { name: item, exact: true }).click();
}
