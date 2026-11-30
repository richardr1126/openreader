import { resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { uploadLibraryFiles } from './support/upload';

/** Read glyph geometry, then select with the mouse exactly as in the visible journey. */
async function selectPassage(page: Page, surface: Locator, text: string) {
  const points = await surface.evaluate((element, selected) => {
    const doc = element.ownerDocument;
    const walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let node: Node | null;
    let content = '';
    while ((node = walker.nextNode())) { nodes.push(node as Text); content += node.textContent; }
    const start = content.indexOf(selected);
    if (start < 0) throw new Error(`Visible passage not found: ${selected}`);
    function point(at: number, trailing: boolean) {
      let cursor = 0;
      for (const node of nodes) {
        if (at < cursor + node.length) {
          const range = doc.createRange();
          range.setStart(node, at - cursor); range.setEnd(node, at - cursor + 1);
          const rect = range.getBoundingClientRect();
          const frame = doc.defaultView?.frameElement?.getBoundingClientRect();
          // PDF.js's selection font includes extra descent below the printed
          // glyph. Aim within its upper half, where the visible text lies.
          const pdf = element.classList.contains('react-pdf__Page__textContent');
          return { x: (trailing ? rect.right : rect.left) + (frame?.left ?? 0), y: rect.top + rect.height * (pdf ? 0.25 : 0.5) + (frame?.top ?? 0) };
        }
        cursor += node.length;
      }
      throw new Error('Selection boundary missing');
    }
    return { start: point(start, false), end: point(start + selected.length - 1, true) };
  }, text);
  await page.mouse.move(points.start.x, points.start.y);
  await page.mouse.down();
  await page.mouse.move(points.end.x, points.end.y, { steps: 12 });
  await page.mouse.up();
  await expect.poll(() => surface.evaluate((element) => element.ownerDocument.getSelection()?.toString() ?? '')).toBe(text);
}

const cases = [
  { file: 'sample.md', title: 'sample.md', surface: 'html', passage: 'test document with basic', cut: 'document', left: 'test', right: 'with basic' },
  { file: 'french-sample.txt', title: 'french-sample.txt', surface: 'html', passage: 'fenêtres tombait sur le jardin.', cut: 'tombait', left: 'fenêtres', right: 'sur le jardin.' },
  { file: 'sample.pdf', title: 'sample.pdf', surface: 'pdf', passage: 'chapter one text used', cut: 'one text', left: 'chapter', right: 'used' },
  { file: 'sample.docx', title: 'sample.pdf', surface: 'pdf', passage: 'This document demonstrates the ability', cut: 'demonstrates', left: 'This document', right: 'the ability' },
  { file: 'sample.epub', title: 'sample.epub', surface: 'epub', passage: 'anyone anywhere in the United States', cut: 'anywhere', left: 'anyone', right: 'in the United States' },
] as const;

for (const fixture of cases) {
  test(`${fixture.file}: save selected text and remove only the middle of a highlight`, async ({ page }) => {
    test.setTimeout(90_000);
    await enterAnonymousLibrary(page);
    await uploadLibraryFiles(page, resolve('tests/files', fixture.file), { waitForLibraryEntries: fixture.file !== 'sample.docx' });
    await expect(page.getByRole('link', { name: fixture.title, exact: true })).toBeVisible({ timeout: 60_000 });
    await page.getByRole('link', { name: fixture.title, exact: true }).click();
    await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible({ timeout: 60_000 });
    const more = page.getByRole('button', { name: 'Menu', exact: true });
    await expect(more).toBeEnabled({ timeout: 60_000 });
    const surface = fixture.surface === 'epub' ? page.frameLocator('iframe').locator('body')
      : fixture.surface === 'pdf' ? page.locator('.react-pdf__Page__textContent').first() : page.getByTestId('text-reader');
    await selectPassage(page, surface, fixture.passage);
    await page.getByRole('button', { name: 'Highlight', exact: true }).click();
    await more.click();
    await page.getByRole('button', { name: 'View highlights', exact: true }).click();
    const panel = page.getByRole('dialog', { name: 'Highlights', exact: true });
    const list = panel.getByRole('list', { name: 'Highlights', exact: true });
    await expect(list.getByRole('listitem')).toHaveCount(1);
    await expect(list.getByRole('button', { name: fixture.passage, exact: true })).toBeVisible();
    await panel.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(panel).toBeHidden();
    await selectPassage(page, surface, fixture.cut);
    await page.getByRole('button', { name: 'Remove highlighting', exact: true }).click();
    await more.click();
    await page.getByRole('button', { name: 'Save bookmark', exact: true }).click();
    await more.click();
    await expect(page.getByRole('button', { name: 'Remove bookmark', exact: true })).toBeEnabled();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible({ timeout: 60_000 });
    await more.click();
    await expect(page.getByRole('button', { name: 'Remove bookmark', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'View highlights', exact: true }).click();
    await expect(list.getByRole('listitem')).toHaveCount(2);
    await expect(list.getByRole('button', { name: fixture.left, exact: true })).toBeVisible();
    await expect(list.getByRole('button', { name: fixture.right, exact: true })).toBeVisible();
  });
}
