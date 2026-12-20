import { resolve } from 'node:path';

import { expect, test } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { uploadLibraryFiles } from './support/upload';
import { chooseReaderMenu } from './support/reader';

test('keyboard user controls reader panels and playback shortcuts', async ({ page }) => {
  test.setTimeout(45_000);
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, [resolve('tests/files/sample.md')]);

  await page.getByRole('link', { name: 'sample.md', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sample Markdown', level: 1 })).toBeVisible({
    timeout: 30_000,
  });
  const playButton = page.getByRole('button', { name: 'Play', exact: true });
  await expect(playButton).toHaveAttribute('aria-keyshortcuts', 'Space');

  const follow = page.getByRole('button', { name: 'Follow narration', exact: true });
  await follow.focus();
  await page.keyboard.press('Space');
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await expect(follow).toBeFocused();
  await follow.click();
  await expect(follow).toHaveAttribute('aria-pressed', 'true');

  // Hold audio startup so the play/pause shortcut can be tested without a TTS provider.
  const preparation = Promise.withResolvers<void>();
  await page.route('**/api/v1/documents/*/playback/sessions', async (route) => {
    await preparation.promise;
    await route.abort();
  });
  const cancelLoading = page.getByRole('button', { name: 'Cancel playback loading', exact: true });
  const expectSpaceControlsPlayback = async () => {
    await page.keyboard.press('Space');
    await expect(cancelLoading).toBeVisible();
    await page.keyboard.press('Space');
    await expect(playButton).toBeVisible();
  };
  try {
    await expectSpaceControlsPlayback();
    await expect(follow).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Skip forward', exact: true }).click();
    await expectSpaceControlsPlayback();
  } finally {
    preparation.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }

  // ⌘F / Ctrl+F opens Find in book rather than the browser's find.
  await page.keyboard.press('ControlOrMeta+f');
  const contents = page.getByRole('dialog', { name: 'Contents' });
  await expect(contents.getByRole('searchbox', { name: 'Find in book', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(contents).toBeHidden();

  // Single keys open the menu's panels and bookmark the sentence being read; the menu shows them.
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Contents', exact: true })).toHaveAttribute('aria-keyshortcuts', 'C Meta+F Control+F');
  await expect(page.getByRole('button', { name: 'Save bookmark', exact: true })).toHaveAttribute('aria-keyshortcuts', 'B');
  await page.keyboard.press('Escape');
  await page.keyboard.press('c');
  await expect(contents).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(contents).toBeHidden();
  await page.keyboard.press('b');
  await expect(page.getByText('Bookmark saved', { exact: true })).toBeVisible();
  const marks = page.getByRole('dialog', { name: 'Bookmarks and highlights' });
  await page.keyboard.press('Shift+B');
  await expect(marks.getByRole('list', { name: 'Bookmarks' }).getByRole('listitem')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(marks).toBeHidden();
  // Escape closes the panel from a control outside it too, once an open menu has taken its own.
  await page.keyboard.press('Shift+B');
  await expect(marks.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
  const menu = page.getByRole('button', { name: 'Menu', exact: true });
  await menu.press('Enter');
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await expect(menu).toBeFocused();
  await expect(marks).not.toHaveAttribute('data-closing');
  await follow.focus();
  await page.keyboard.press('Escape');
  await expect(marks).toBeHidden();
  await page.keyboard.press(',');
  const settings = page.getByRole('dialog', { name: 'Document settings' });
  await expect(settings).toBeVisible();
  await expect(settings.getByRole('switch', { name: 'Keyboard shortcuts' })).toHaveCount(0);
  const bookUrl = page.url();
  await page.goto('/app/settings?section=customize');
  const shortcuts = page.getByRole('switch', { name: 'Keyboard shortcuts' });
  const keys = page.getByLabel('Reader keys');
  await expect(shortcuts).toBeChecked();
  await expect(keys).toContainText('Play or pause');
  await expect(keys).toContainText('Bookmarks and highlights');
  await shortcuts.click();
  await expect(shortcuts).not.toBeChecked();
  await expect(keys).toBeHidden();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Unsaved changes', exact: true })).toBeHidden();
  await page.goto(bookUrl);
  await expect(playButton).toBeVisible();
  await expect(playButton).not.toHaveAttribute('aria-keyshortcuts', /.+/);
  await follow.focus();
  await page.keyboard.press('Space');
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await expect(playButton).toBeVisible();
  await page.keyboard.press(',');
  await expect(settings).toBeHidden();
});

test('a pane a click focused rings only when Tab brings focus to it', async ({ page }) => {
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, [resolve('tests/files/sample.md')]);
  const outline = (element: HTMLElement) => getComputedStyle(element).outlineStyle;

  // The sidebar's edge resizes it, above the library it borders.
  const library = page.locator('#main-content');
  const libraryLeft = async () => (await library.boundingBox())!.x;
  const before = await libraryLeft();
  const edge = (await page.getByRole('separator', { name: 'Resize sidebar', exact: true }).boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 100);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 40, edge.y + 100, { steps: 4 });
  await page.mouse.up();
  await expect.poll(libraryLeft).toBeGreaterThan(before + 30);

  // A click on the library's empty space, then a key, leaves no outline round it.
  const libraryBox = (await library.boundingBox())!;
  await page.mouse.click(libraryBox.x + libraryBox.width - 40, libraryBox.y + libraryBox.height - 40);
  await expect(library).toBeFocused();
  await page.keyboard.press('ArrowDown');
  expect(await library.evaluate(outline)).toBe('none');

  await page.getByRole('link', { name: 'sample.md', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sample Markdown', level: 1 })).toBeVisible({
    timeout: 30_000,
  });
  const text = page.getByRole('region', { name: 'Document text', exact: true });
  await page.getByRole('heading', { name: 'Sample Markdown', level: 1 }).click();
  await expect(text).toBeFocused();
  await page.keyboard.press('ArrowRight');
  expect(await text.evaluate(outline)).toBe('none');
  // Tab away and on round the page, as a keyboard user would, until the text has focus again.
  await page.keyboard.press('Tab');
  for (let presses = 0; presses < 60 && !(await text.evaluate((element) => element === document.activeElement)); presses++) {
    await page.keyboard.press('Tab');
  }
  await expect(text).toBeFocused();
  expect(await text.evaluate(outline)).toBe('solid');
});
