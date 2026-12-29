import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { closeChangelog, declineOptionalCookies, enterAnonymousLibrary } from './support/onboarding';
import { createAccount } from './support/admin';
import { chooseReaderMenu } from './support/reader';
import { uploadLibraryFiles } from './support/upload';

function eqSaved(page: Page, check: (value: Record<string, unknown>) => boolean) {
  return page.waitForResponse(response => {
    const request = response.request();
    if (request.method() !== 'PUT' || !new URL(request.url()).pathname.endsWith('/api/user/state/preferences')) return false;
    const preferences = request.postDataJSON().patch?.playbackEq;
    return preferences && response.ok() && check(preferences);
  });
}

function bookEqSaved(page: Page, check: (value: Record<string, unknown>) => boolean) {
  return page.waitForResponse(response => {
    const request = response.request();
    if (request.method() !== 'PATCH' || !/^\/api\/documents\/[^/]+\/settings$/.test(new URL(request.url()).pathname)) return false;
    const overrides = request.postDataJSON().settings?.playbackEq;
    return overrides && response.ok() && check(overrides);
  });
}

test('each book inherits global playback EQ until individual settings are overridden and reset', async ({ page }) => {
  test.setTimeout(120_000);
  await enterAnonymousLibrary(page);
  await page.goto('/app/settings?section=api');
  const eq = page.getByRole('switch', { name: 'Playback EQ', exact: true });
  const advanced = page.getByRole('button', { name: 'Advanced', exact: true });
  await expect(advanced).toHaveAttribute('aria-expanded', 'false');
  await expect(eq).toHaveCount(0);
  await advanced.click();
  await expect(eq).toHaveAttribute('aria-checked', 'false');
  const enabled = eqSaved(page, settings => settings.enabled === true);
  await eq.click();
  await enabled;

  const low = page.getByRole('slider', { name: 'Low EQ gain', exact: true });
  const gainSaved = eqSaved(page, settings => settings.lowDb === 2);
  await low.press('ArrowRight');
  await low.press('ArrowRight');
  await expect(low).toHaveValue('2');
  await gainSaved;
  const deess = page.getByRole('switch', { name: 'Reduce harsh S sounds', exact: true });
  const deessSaved = eqSaved(page, settings => settings.deess === true);
  await deess.click();
  await deessSaved;
  await page.reload();
  await expect(advanced).toHaveAttribute('aria-expanded', 'false');
  await expect(eq).toHaveCount(0);
  await advanced.click();
  await expect(low).toHaveValue('2');

  await page.getByRole('link', { name: 'Close settings', exact: true }).click();
  await uploadLibraryFiles(page, [resolve('tests/files/sample.md'), resolve('tests/files/multilingual-sample.txt')]);
  await page.getByRole('link', { name: 'sample.md', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Document settings', exact: true });
  const readerAdvanced = dialog.getByRole('button', { name: 'Advanced', exact: true });
  await chooseReaderMenu(page, 'Reader settings');
  await expect(readerAdvanced).toHaveAttribute('aria-expanded', 'false');
  await expect(dialog.getByRole('switch', { name: 'Playback EQ', exact: true })).toHaveCount(0);
  await readerAdvanced.click();
  await expect(dialog.getByRole('heading', { name: 'Audio', exact: true })).toBeVisible();
  await expect(dialog.getByRole('combobox', { name: 'Narration storage', exact: true })).toHaveCount(0);
  const bookLow = dialog.getByRole('slider', { name: 'Low EQ gain', exact: true });
  const bookEq = dialog.getByRole('switch', { name: 'Playback EQ', exact: true });
  const bookDeess = dialog.getByRole('switch', { name: 'Reduce harsh S sounds', exact: true });
  const resetAll = dialog.getByRole('button', { name: 'Use global EQ', exact: true });
  const bookUrl = page.url();
  await expect(bookLow).toHaveValue('2');
  await expect(bookDeess).toHaveAttribute('aria-checked', 'true');
  await expect(resetAll).toHaveCount(0);

  const ownLow = bookEqSaved(page, settings => settings.lowDb === 3);
  await bookLow.press('ArrowRight');
  expect((await (await ownLow).json()).settings.playbackEq).toEqual({ lowDb: 3 });
  const ownDeess = bookEqSaved(page, settings => settings.deess === false);
  await bookDeess.click();
  expect((await (await ownDeess).json()).settings.playbackEq).toEqual({ lowDb: 3, deess: false });
  const ownDisabled = bookEqSaved(page, settings => settings.enabled === false);
  await bookEq.click();
  expect((await (await ownDisabled).json()).settings.playbackEq).toEqual({ enabled: false, lowDb: 3, deess: false });
  await expect(resetAll).toBeVisible();

  // Another book still uses the account-wide presets, including EQ enablement.
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('link', { name: 'Back to documents', exact: true }).click();
  await page.getByRole('link', { name: 'multilingual-sample.txt', exact: true }).click();
  await chooseReaderMenu(page, 'Reader settings');
  await readerAdvanced.click();
  await expect(bookEq).toHaveAttribute('aria-checked', 'true');
  await expect(bookLow).toHaveValue('2');
  await expect(bookDeess).toHaveAttribute('aria-checked', 'true');
  await expect(resetAll).toHaveCount(0);

  // Later global adjustments reach only the inherited fields of the first book.
  await page.goto('/app/settings?section=api');
  await advanced.click();
  await expect(low).toHaveValue('2');
  await expect(eq).toHaveAttribute('aria-checked', 'true');
  const newGlobal = eqSaved(page, settings => settings.lowDb === 4);
  await low.press('ArrowRight');
  await low.press('ArrowRight');
  await newGlobal;
  const high = page.getByRole('slider', { name: 'High EQ gain', exact: true });
  const newHigh = eqSaved(page, settings => settings.highDb === -1);
  await high.press('ArrowLeft');
  await newHigh;

  await page.goto(bookUrl);
  await chooseReaderMenu(page, 'Reader settings');
  await readerAdvanced.click();
  await expect(bookEq).toHaveAttribute('aria-checked', 'false');
  const inheritedEnabled = bookEqSaved(page, settings => settings.enabled === undefined && settings.lowDb === 3);
  await dialog.getByRole('button', { name: 'Use global Playback EQ', exact: true }).click();
  await inheritedEnabled;
  await expect(bookEq).toHaveAttribute('aria-checked', 'true');
  await expect(bookLow).toHaveValue('3');
  await expect(dialog.getByRole('slider', { name: 'High EQ gain', exact: true })).toHaveValue('-1');
  await expect(bookDeess).toHaveAttribute('aria-checked', 'false');

  const inheritedLow = bookEqSaved(page, settings => settings.lowDb === undefined && settings.deess === false);
  await dialog.getByRole('button', { name: 'Use global Low EQ gain', exact: true }).click();
  await inheritedLow;
  await expect(bookLow).toHaveValue('4');
  const inheritedAll = bookEqSaved(page, settings => Object.keys(settings).length === 0);
  await resetAll.click();
  await inheritedAll;
  await expect(bookDeess).toHaveAttribute('aria-checked', 'true');
  await expect(resetAll).toHaveCount(0);
  await page.reload();
  await chooseReaderMenu(page, 'Reader settings');
  await readerAdvanced.click();
  await expect(bookLow).toHaveValue('4');
  await expect(bookDeess).toHaveAttribute('aria-checked', 'true');
  await expect(resetAll).toHaveCount(0);
});

test('guest and signed-in readers have independent EQ for identical document content', async ({ page, browser, baseURL, playwright }, testInfo) => {
  test.setTimeout(90_000);
  const account = await createAccount(playwright, `book-eq-${testInfo.project.name}`);
  const signedPage = await browser.newPage({ baseURL });
  try {
    await enterAnonymousLibrary(page);
    await uploadLibraryFiles(page, resolve('tests/files/sample.md'));
    await page.getByRole('link', { name: 'sample.md', exact: true }).click();
    await chooseReaderMenu(page, 'Reader settings');
    const bookPath = new URL(page.url()).pathname;
    await page.getByRole('button', { name: 'Advanced', exact: true }).click();
    const guestEq = page.getByRole('switch', { name: 'Playback EQ', exact: true });
    const guestSaved = bookEqSaved(page, settings => settings.enabled === true);
    await guestEq.click();
    await guestSaved;

    await signedPage.goto('/signin');
    await declineOptionalCookies(signedPage);
    await signedPage.getByPlaceholder('me@example.com').fill(account.email);
    await signedPage.getByPlaceholder('Password', { exact: true }).fill(account.password);
    await signedPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    const privacy = signedPage.getByRole('dialog', { name: 'Privacy & Data Usage', exact: true });
    await privacy.getByRole('checkbox', { name: 'I have read and agree to the', exact: true }).check();
    await privacy.getByRole('button', { name: 'Continue', exact: true }).click();
    await closeChangelog(signedPage);
    await uploadLibraryFiles(signedPage, resolve('tests/files/sample.md'));
    await signedPage.getByRole('link', { name: 'sample.md', exact: true }).click();
    await chooseReaderMenu(signedPage, 'Reader settings');
    expect(new URL(signedPage.url()).pathname).toBe(bookPath);
    await signedPage.getByRole('button', { name: 'Advanced', exact: true }).click();
    const signedEq = signedPage.getByRole('switch', { name: 'Playback EQ', exact: true });
    await expect(signedEq).toHaveAttribute('aria-checked', 'false');
    const signedEnabled = bookEqSaved(signedPage, settings => settings.enabled === true);
    await signedEq.click();
    await signedEnabled;
    const signedLowSaved = bookEqSaved(signedPage, settings => settings.lowDb === 1);
    await signedPage.getByRole('slider', { name: 'Low EQ gain', exact: true }).press('ArrowRight');
    await signedLowSaved;
    await page.reload();
    await chooseReaderMenu(page, 'Reader settings');
    await page.getByRole('button', { name: 'Advanced', exact: true }).click();
    await expect(guestEq).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('slider', { name: 'Low EQ gain', exact: true })).toHaveValue('0');
  } finally {
    await signedPage.close();
    await account.remove();
  }
});

test('reopening a book preserves the latest EQ edit when an earlier save is still pending', async ({ page }) => {
  test.setTimeout(90_000);
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, [resolve('tests/files/sample.md'), resolve('tests/files/multilingual-sample.txt')]);
  const book = page.getByRole('link', { name: 'sample.md', exact: true });
  const otherBook = page.getByRole('link', { name: 'multilingual-sample.txt', exact: true });
  await book.click();
  await chooseReaderMenu(page, 'Reader settings');
  const target = new URL(page.url()).pathname.split('/').at(-1)!;
  const dialog = page.getByRole('dialog', { name: 'Document settings', exact: true });
  const advanced = dialog.getByRole('button', { name: 'Advanced', exact: true });
  const low = dialog.getByRole('slider', { name: 'Low EQ gain', exact: true });
  await advanced.click();
  const enabled = bookEqSaved(page, value => value.enabled === true);
  await dialog.getByRole('switch', { name: 'Playback EQ', exact: true }).click();
  await enabled;

  let release!: () => void;
  const firstResponseGate = new Promise<void>(resolve => { release = resolve; });
  let firstHeld = false;
  const gains: number[] = [];
  // Let the first save reach the real server, but delay its acknowledgment
  // while the user edits and navigates through the library.
  await page.route('**/api/documents/*/settings', async route => {
    const request = route.request();
    const gain = request.method() === 'PATCH' && new URL(request.url()).pathname === `/api/documents/${target}/settings`
      ? request.postDataJSON().settings?.playbackEq?.lowDb : undefined;
    if (typeof gain === 'number') gains.push(gain);
    if (gain === 1 && !firstHeld) {
      const response = await route.fetch();
      firstHeld = true;
      await firstResponseGate;
      await route.fulfill({ response });
    } else await route.continue();
  });
  try {
    await low.press('ArrowRight');
    await expect.poll(() => firstHeld).toBe(true);
    await low.press('ArrowRight');
    await expect(low).toHaveValue('2');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('link', { name: 'Back to documents', exact: true }).click();
    await otherBook.click();
    await chooseReaderMenu(page, 'Reader settings');
    await advanced.click();
    const otherEnabled = bookEqSaved(page, value => value.enabled === true);
    await dialog.getByRole('switch', { name: 'Playback EQ', exact: true }).click();
    await otherEnabled;
    const otherGain = bookEqSaved(page, value => value.lowDb === -1);
    await low.press('ArrowLeft');
    await otherGain;
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('link', { name: 'Back to documents', exact: true }).click();
    await book.click();
    await chooseReaderMenu(page, 'Reader settings');
    await advanced.click();
    await expect(low).toHaveValue('2');
    await low.press('ArrowRight');
    await expect(low).toHaveValue('3');
    expect(gains).toEqual([1]);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('link', { name: 'Back to documents', exact: true }).click();
    await otherBook.click();
    await chooseReaderMenu(page, 'Reader settings');
    await advanced.click();
    await expect(low).toHaveValue('-1');
    const latest = bookEqSaved(page, value => value.lowDb === 3);
    release();
    await latest;
    expect(gains).toEqual([1, 3]);
    // A's delayed completion must not change the current book B or its EQ.
    await expect(page.getByRole('heading', { name: 'multilingual-sample.txt', exact: true })).toBeVisible();
    await expect(low).toHaveValue('-1');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('link', { name: 'Back to documents', exact: true }).click();
    await book.click();
    await expect(page.getByRole('heading', { name: 'sample.md', exact: true })).toBeVisible();
    await page.reload();
    await chooseReaderMenu(page, 'Reader settings');
    await advanced.click();
    await expect(low).toHaveValue('3');
  } finally { release(); }
});

test('reopening a book keeps a saved EQ edit when its older bootstrap response arrives afterward', async ({ page }) => {
  test.setTimeout(90_000);
  await enterAnonymousLibrary(page);
  await uploadLibraryFiles(page, resolve('tests/files/sample.md'));
  const book = page.getByRole('link', { name: 'sample.md', exact: true });
  await book.click();
  await chooseReaderMenu(page, 'Reader settings');
  const target = new URL(page.url()).pathname.split('/').at(-1)!;
  const dialog = page.getByRole('dialog', { name: 'Document settings', exact: true });
  const advanced = dialog.getByRole('button', { name: 'Advanced', exact: true });
  const low = dialog.getByRole('slider', { name: 'Low EQ gain', exact: true });
  await advanced.click();
  const enabled = bookEqSaved(page, value => value.enabled === true);
  await dialog.getByRole('switch', { name: 'Playback EQ', exact: true }).click();
  await enabled;

  let releaseSave!: () => void;
  let releaseBootstrap!: () => void;
  const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
  const bootstrapGate = new Promise<void>(resolve => { releaseBootstrap = resolve; });
  let saveHeld = false;
  let staleBootstrapHeld = false;
  await page.route(`**/api/documents/${target}/settings`, async route => {
    if (route.request().method() === 'PATCH' && route.request().postDataJSON().settings?.playbackEq?.lowDb === 1) {
      saveHeld = true;
      await saveGate;
    }
    await route.continue();
  });
  await page.route(`**/api/documents/${target}/reader-bootstrap*`, async route => {
    if (!saveHeld || staleBootstrapHeld) { await route.continue(); return; }
    // Read the real server's old value before the write reaches it, then
    // hold the response until the departed reader's write has committed.
    const response = await route.fetch();
    const snapshot = await response.json();
    if (snapshot.status === 'ready') {
      expect(snapshot.payload.settings.playbackEq).toEqual({ enabled: true });
      staleBootstrapHeld = true;
      await bootstrapGate;
    }
    await route.fulfill({ response });
  });
  try {
    await low.press('ArrowRight');
    await expect.poll(() => saveHeld).toBe(true);
    await expect(low).toHaveValue('1');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('link', { name: 'Back to documents', exact: true }).click();
    await book.click();
    await expect.poll(() => staleBootstrapHeld).toBe(true);
    const committed = bookEqSaved(page, value => value.lowDb === 1);
    releaseSave();
    const saved = await committed;
    expect((await saved.json()).settings.playbackEq).toEqual({ enabled: true, lowDb: 1 });
    releaseBootstrap();
    await chooseReaderMenu(page, 'Reader settings');
    await advanced.click();
    await expect(low).toHaveValue('1');
    // A later normal bootstrap must agree and still inherit unedited fields.
    await page.reload();
    await chooseReaderMenu(page, 'Reader settings');
    await advanced.click();
    await expect(low).toHaveValue('1');
  } finally {
    releaseSave();
    releaseBootstrap();
  }
});

for (const first of ['appearance', 'EQ'] as const) {
  test(`reopening a book while a ${first} save is returning preserves both appearance and EQ`, async ({ page }) => {
    test.setTimeout(90_000);
    await enterAnonymousLibrary(page);
    await uploadLibraryFiles(page, resolve('tests/files/sample.md'));
    const book = page.getByRole('link', { name: 'sample.md', exact: true });
    await book.click();
    await chooseReaderMenu(page, 'Reader settings');
    const target = new URL(page.url()).pathname.split('/').at(-1)!;
    const dialog = page.getByRole('dialog', { name: 'Document settings', exact: true });
    const advanced = dialog.getByRole('button', { name: 'Advanced', exact: true });
    const low = dialog.getByRole('slider', { name: 'Low EQ gain', exact: true });
    const font = dialog.getByRole('combobox', { name: 'Font family', exact: true });
    await advanced.click();
    const enabled = bookEqSaved(page, value => value.enabled === true);
    await dialog.getByRole('switch', { name: 'Playback EQ', exact: true }).click();
    await enabled;

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let firstHeld = false;
    const acknowledgements: string[] = [];
    await page.route(`**/api/documents/${target}/settings`, async route => {
      const request = route.request();
      if (request.method() !== 'PATCH') { await route.continue(); return; }
      const patch = request.postDataJSON().settings;
      const kind = patch.playbackEq?.lowDb === 1 ? 'EQ'
        : patch.typography?.fontFamily === 'mono' ? 'appearance' : null;
      if (!kind) { await route.continue(); return; }
      const response = await route.fetch();
      if (kind === first && !firstHeld) {
        firstHeld = true;
        await gate;
      }
      acknowledgements.push(kind);
      await route.fulfill({ response });
    });
    const change = async (kind: 'appearance' | 'EQ') => {
      if (kind === 'EQ') {
        await low.press('ArrowRight');
        await expect(low).toHaveValue('1');
      } else {
        await font.click();
        await page.getByRole('option', { name: 'Mono', exact: true }).click();
        await dialog.getByRole('region', { name: 'Unsaved changes', exact: true })
          .getByRole('button', { name: 'Save', exact: true }).click();
      }
    };
    try {
      await change(first);
      await expect.poll(() => firstHeld).toBe(true);
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      await page.getByRole('link', { name: 'Back to documents', exact: true }).click();
      await book.click();
      await chooseReaderMenu(page, 'Reader settings');
      await advanced.click();
      const second = first === 'appearance' ? 'EQ' : 'appearance';
      const latest = page.waitForResponse(response => {
        const request = response.request();
        if (request.method() !== 'PATCH' || !new URL(request.url()).pathname.endsWith(`/${target}/settings`)) return false;
        const patch = request.postDataJSON().settings;
        return response.ok() && (second === 'EQ' ? patch.playbackEq?.lowDb === 1 : patch.typography?.fontFamily === 'mono');
      });
      await change(second);
      release();
      const saved = (await (await latest).json()).settings;
      expect(saved.typography.fontFamily).toBe('mono');
      expect(saved.playbackEq).toEqual({ enabled: true, lowDb: 1 });
      expect(acknowledgements).toEqual([first, second]);
      await expect(font).toContainText('Mono');
      await expect(low).toHaveValue('1');
      await expect(dialog.getByRole('region', { name: 'Unsaved changes', exact: true })).toBeHidden();
      await page.reload();
      await chooseReaderMenu(page, 'Reader settings');
      await advanced.click();
      await expect(font).toContainText('Mono');
      await expect(low).toHaveValue('1');
    } finally { release(); }
  });
}
