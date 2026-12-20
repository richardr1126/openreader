import { resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { uploadLibraryFiles } from './support/upload';

/** Find the glyph coordinates for selecting a passage with the mouse. */
function passagePoints(surface: Locator, text: string) {
  return surface.evaluate(async (element, selected) => {
    const doc = element.ownerDocument;
    await doc.fonts.ready;
    // Coordinate-driven mouse actions need the same stable-layout guarantee
    // as Playwright's locator actions. PDF fonts and the fit-to-page resize
    // can finish after the first text layer becomes visible.
    let previous = '';
    let stable = 0;
    while (stable < 2) {
      await new Promise<void>((resolve) => doc.defaultView!.requestAnimationFrame(() => resolve()));
      const rect = element.getBoundingClientRect();
      const current = `${rect.x}:${rect.y}:${rect.width}:${rect.height}`;
      stable = current === previous ? stable + 1 : 0;
      previous = current;
    }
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
          const caretDoc = doc as Document & {
            caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
            caretRangeFromPoint?: (x: number, y: number) => Range | null;
          };
          // The PDF text layer uses a selection font whose box need not have
          // its glyph at the midpoint. Ask the browser where the native caret
          // actually lands, then drive that point with the mouse.
          for (const yPart of [0.5, 0.25, 0.75, 0.1, 0.9]) {
            for (const xPart of trailing ? [0.8, 0.95, 0.6] : [0.2, 0.05, 0.4]) {
              const x = rect.left + rect.width * xPart, y = rect.top + rect.height * yPart;
              const hit = doc.elementFromPoint(x, y);
              if (!hit || (hit !== node.parentElement && !node.parentElement?.contains(hit))) continue;
              const position = caretDoc.caretPositionFromPoint?.(x, y);
              const fallback = position ? null : caretDoc.caretRangeFromPoint?.(x, y);
              if ((position?.offsetNode ?? fallback?.startContainer) === node
                && (position?.offset ?? fallback?.startOffset) === at - cursor + (trailing ? 1 : 0)) {
                return { x: x + (frame?.left ?? 0), y: y + (frame?.top ?? 0) };
              }
            }
          }
          throw new Error(`No selectable caret at the passage ${trailing ? 'end' : 'start'}`);
        }
        cursor += node.length;
      }
      throw new Error('Selection boundary missing');
    }
    return { start: point(start, false), end: point(start + selected.length - 1, true) };
  }, text);
}

async function dragPassage(page: Page, points: Awaited<ReturnType<typeof passagePoints>>) {
  await page.mouse.move(points.start.x, points.start.y);
  await page.mouse.down();
  await page.mouse.move(points.end.x, points.end.y, { steps: 12 });
  await page.mouse.up();
}

async function selectPassage(page: Page, surface: Locator, text: string) {
  await dragPassage(page, await passagePoints(surface, text));
  await expect.poll(() => surface.evaluate((element) => element.ownerDocument.getSelection()?.toString() ?? '')).toBe(text);
}

const cases = [
  { file: 'highlight-source.txt', title: 'highlight-source.txt', surface: 'html', passage: 'https://example.org/path', cut: 'example', left: 'https://', right: '.org/path' },
  { file: 'sample.md', title: 'sample.md', surface: 'html', passage: 'test document with basic', cut: 'document', left: 'test', right: 'with basic' },
  { file: 'french-sample.txt', title: 'french-sample.txt', surface: 'html', passage: 'fenêtres tombait sur le jardin.', cut: 'tombait', left: 'fenêtres', right: 'sur le jardin.' },
  { file: 'sample.pdf', title: 'sample.pdf', surface: 'pdf', passage: 'chapter one text used', cut: 'one text', left: 'chapter', right: 'used' },
  { file: 'sample.docx', title: 'sample.pdf', surface: 'pdf', passage: 'This document demonstrates the ability', cut: 'demonstrates', left: 'This document', right: 'the ability' },
  { file: 'sample.epub', title: 'sample.epub', surface: 'epub', passage: 'anyone anywhere in the United States', cut: 'anywhere', left: 'anyone', right: 'in the United States' },
] as const;

test('a quick Highlight click saves the final selection, not its partial preview', async ({ page }) => {
  const fixture = cases[0];
  await page.clock.install();
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files', fixture.file));
  await page.getByRole('link', { name: fixture.title, exact: true }).click();
  const surface = page.getByTestId('text-reader');
  await selectPassage(page, surface, 'ht');
  const highlight = page.getByRole('button', { name: 'Highlight', exact: true });
  await expect(highlight).toBeVisible();
  const points = await passagePoints(surface, fixture.passage);
  const button = await highlight.boundingBox();
  if (!button) throw new Error('The partial selection must show the Highlight button');
  // Pause the debounce clock so the second drag and real pointer press can
  // land before the button moves, even when the CI runner is busy.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  try {
    // Start outside the partial selection so the browser selects text rather
    // than dragging the already selected text.
    await dragPassage(page, { start: points.end, end: points.start });
    expect(await surface.evaluate((element) => element.ownerDocument.getSelection()?.toString())).toBe(fixture.passage);
    await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
  } finally {
    await page.clock.resume();
  }
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('button', { name: 'Bookmarks and highlights', exact: true }).click();
  const panel = page.getByRole('dialog', { name: 'Bookmarks and highlights', exact: true });
  await panel.getByRole('radio', { name: 'Highlights', exact: true }).click();
  const list = panel.getByRole('list', { name: 'Highlights', exact: true });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list.getByRole('button', { name: fixture.passage, exact: true })).toBeVisible();
});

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
    await page.getByRole('button', { name: 'Bookmarks and highlights', exact: true }).click();
    const panel = page.getByRole('dialog', { name: 'Bookmarks and highlights', exact: true });
    await panel.getByRole('radio', { name: 'Highlights', exact: true }).click();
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
    await page.getByRole('button', { name: 'Bookmarks and highlights', exact: true }).click();
    await panel.getByRole('radio', { name: 'Highlights', exact: true }).click();
    await expect(list.getByRole('listitem')).toHaveCount(2);
    await expect(list.getByRole('button', { name: fixture.left, exact: true })).toBeVisible();
    await expect(list.getByRole('button', { name: fixture.right, exact: true })).toBeVisible();
    await expect.poll(() => surface.evaluate((element) => {
      const view = element.ownerDocument.defaultView as Window & { CSS: typeof CSS & { highlights?: HighlightRegistry } };
      return Array.from(view.CSS.highlights?.get('openreader-saved-highlight') ?? [])
        .map((range) => (range as Range).toString().trim()).filter(Boolean).sort();
    })).toEqual([fixture.left, fixture.right].sort());
  });
}
