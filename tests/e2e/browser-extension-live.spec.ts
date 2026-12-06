import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import { createAccount } from './support/admin';
import { closeChangelog, declineOptionalCookies } from './support/onboarding';
import { API_SCOPE_LABELS } from '../../src/lib/shared/api-scopes';
import { EXTENSION_READER_SCOPES } from '../../src/lib/shared/extension-consent';

// Both cases build the same unpacked output before copying it to their own profile.
test.describe.configure({ mode: 'default' });
for (const playbackOnFirstApproval of [false, true]) {
test(`the installed extension saves into the real reader with playback ${playbackOnFirstApproval ? 'opted in' : 'off'} on first approval`, async ({ browserName, playwright, baseURL }) => {
  test.skip(browserName !== 'chromium', 'Chromium loads the unpacked extension; Safari requires its signed companion.');
  test.setTimeout(120_000);
  const instance = baseURL!;
  const onPageSmoke = playbackOnFirstApproval && process.env.OPENREADER_CANONICAL_ARTICLE_SMOKE === '1';
  const browserFlow = process.env.OPENREADER_EXTENSION_BROWSER_SIGN_IN === '1';
  const root = resolve('packages/browser-extension');
  execFileSync(process.execPath, [resolve(root, 'scripts/build.mjs'), 'chrome'], { stdio: 'inherit', env: {
    ...process.env, OPENREADER_BROWSER_OAUTH: browserFlow ? '1' : '', OPENREADER_BROWSER_OAUTH_TEST: browserFlow ? '1' : '',
  } });
  const temp = await mkdtemp(resolve(tmpdir(), 'openreader-extension-e2e-'));
  const account = await createAccount(playwright, 'extension-reader');
  try {
    const extensionPath = resolve(temp, 'extension');
    await cp(resolve(root, 'dist/chrome'), extensionPath, { recursive: true });
    const manifestPath = resolve(extensionPath, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    // DOM automation cannot answer Chrome's native permission dialog.
    manifest.host_permissions = ['http://localhost/*'];
    await writeFile(manifestPath, JSON.stringify(manifest));
    const context = await chromium.launchPersistentContext(resolve(temp, 'profile'), {
      channel: 'chromium', headless: true,
      args: ['--disable-extensions-except=' + extensionPath, '--load-extension=' + extensionPath],
    });
    try {
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
      const popup = await context.newPage();
      await popup.goto(new URL('index.html', worker.url()).href);
      await popup.getByRole('textbox', { name: 'Instance URL' }).fill(instance);
      await popup.getByRole('button', { name: 'Connect', exact: true }).click();
      const [approval] = await Promise.all([context.waitForEvent('page'), popup.getByRole('button', { name: 'Open approval page' }).click()]);
      if (browserFlow) {
        await expect(approval.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
        await declineOptionalCookies(approval);
      } else {
        await expect(approval.getByRole('heading', { name: 'Sign in to connect', exact: true })).toBeVisible();
        await declineOptionalCookies(approval);
        await approval.getByRole('link', { name: 'Sign in', exact: true }).click();
      }
      await approval.getByPlaceholder('me@example.com').fill(account.email);
      await approval.getByPlaceholder('Password', { exact: true }).fill(account.password);
      await approval.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(approval.getByRole('heading', { name: browserFlow ? 'Browser sign-in fixture wants to connect' : 'OpenReader Browser Extension wants to connect' })).toBeVisible();
      const saving = ['documents:read', 'documents:write', 'offline_access'];
      await expect(approval.getByRole('checkbox')).toHaveCount(6);
      for (const scope of saving) await expect(approval.getByRole('checkbox', { name: API_SCOPE_LABELS[scope] })).toBeChecked();
      for (const scope of EXTENSION_READER_SCOPES) {
        const checkbox = approval.getByRole('checkbox', { name: API_SCOPE_LABELS[scope] });
        await expect(checkbox).not.toBeChecked();
        if (playbackOnFirstApproval && (!onPageSmoke || scope === 'audio:generate')) await checkbox.check();
      }
      await approval.getByRole('button', { name: 'Allow access', exact: true }).click();
      if (browserFlow) {
        await expect(approval).toHaveURL(/\/oauth\/browser-extension-return\.html$/);
      } else {
        await expect(approval.getByRole('status')).toContainText('Device approved');
      }
      const sections = popup.getByRole('navigation', { name: 'Extension sections' });
      await expect(sections.getByRole('button', { name: 'Listen' })).toHaveAttribute('aria-current', 'page', { timeout: 20000 });
      const grantedScopes = () => worker.evaluate(async () => {
        const chromeApi = (globalThis as unknown as { chrome: { storage: { local: {
          get: (key: string) => Promise<{ openreaderConnection: { token: { scopes: string[] } } }>;
        } } } }).chrome;
        return (await chromeApi.storage.local.get('openreaderConnection')).openreaderConnection.token.scopes.toSorted();
      });
      const allScopes = [...saving, ...EXTENSION_READER_SCOPES].toSorted();
      expect(await grantedScopes()).toEqual(onPageSmoke
        ? [...saving, 'audio:generate'].toSorted() : playbackOnFirstApproval ? allScopes : saving.toSorted());

      const library = await context.newPage();
      await library.goto(new URL('/app', instance).href);
      const privacy = library.getByRole('dialog', { name: 'Privacy & Data Usage', exact: true });
      await expect(privacy).toBeVisible();
      await privacy.getByRole('checkbox', { name: 'I have read and agree to the' }).check();
      await privacy.getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(privacy).toBeHidden();
      await closeChangelog(library);

      const articleUrl = new URL('/extension-article-fixture', instance).href;
      const imageUrl = 'https://fixture-images.example.test/harbor.svg';
      let imageRequests = 0;
      await context.route(imageUrl, route => {
        imageRequests++;
        return route.fulfill({
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="teal"/></svg>',
        });
      });
      const paragraph = 'The lighthouse blinked twice as the ships turned toward the harbor. Beyond the breakwater, the sea was smooth and dark. ';
      await context.route(articleUrl, (route) => route.fulfill({
        contentType: 'text/html',
        body: '<title>Harbor field notes</title><nav>Fixture navigation</nav><article><h1>Harbor field notes</h1><p>' + paragraph.repeat(10) + '</p><figure><img src="data:image/png,placeholder" data-src="' + imageUrl + '" alt="Harbor lookout">' +
          '<figcaption>The view from the headland.</figcaption></figure></article>',
      }));
      await approval.goto(articleUrl);
      const tabId = await worker.evaluate(async (url) => {
        const chromeApi = (globalThis as unknown as {
          chrome: { tabs: { query: (options: { url: string }) => Promise<Array<{ id?: number }>> } };
        }).chrome;
        return (await chromeApi.tabs.query({ url }))[0]?.id;
      }, articleUrl);
      expect(tabId).not.toBeUndefined();
      await worker.evaluate(async (id) => {
        const chromeApi = (globalThis as unknown as {
          chrome: { tabs: { update: (id: number, options: { active: boolean }) => Promise<unknown> } };
        }).chrome;
        await chromeApi.tabs.update(id!, { active: true });
      }, tabId);
      await popup.reload();
      if (onPageSmoke) {
        const prepared = context.waitForEvent('response', {
          predicate: response => /\/api\/v1\/documents\/[a-f0-9]{64}\/playback\/prepare$/.test(response.url()) && response.status() === 200,
        });
        await popup.getByRole('button', { name: 'Save & play on this page' }).click({ timeout: 20000 });
        const controls = approval.frameLocator('iframe[title="OpenReader on-page player"]');
        await expect(controls.getByRole('button', { name: 'Follow narration' })).toHaveAttribute('aria-pressed', 'true', { timeout: 60000 });
        const startHere = controls.getByRole('button', { name: 'Play', exact: true });
        const followHere = controls.getByRole('button', { name: 'Follow narration' });
        const returnHere = controls.getByRole('button', { name: 'Return to narration' });
        const highlighted = () => approval.evaluate(() =>
          (CSS.highlights.get('openreader-canonical-word')?.size ?? 0) > 0
          && (CSS.highlights.get('openreader-canonical-segment')?.size ?? 0) > 0);
        // Chromium may already have autoplayed, in which case the Play
        // button is named Pause. Don't wait for Play to exist in that case.
        await expect.poll(async () => await highlighted()
          || /Press Play/.test(await controls.getByRole('status').innerText()), { timeout: 60000 }).toBe(true);
        if (await startHere.isVisible() && /Press Play/.test(await controls.getByRole('status').innerText())) await startHere.click();
        await popup.goto('about:blank');
        await expect.poll(highlighted, { timeout: 60000 }).toBe(true);
        await expect(returnHere).toBeHidden();
        await approval.locator('body').dispatchEvent('wheel', { deltaY: 450 });
        await expect(followHere).toHaveAttribute('aria-pressed', 'false');
        await expect(returnHere).toBeEnabled();
        await returnHere.focus();
        await returnHere.press('Enter');
        await expect(followHere).toHaveAttribute('aria-pressed', 'true');
        await expect(returnHere).toBeHidden();
        await library.reload();
        await expect(library.getByRole('link', { name: 'Harbor field notes.md', exact: true })).toBeVisible();
        const articlePlan = await (await prepared).json();
        const webBootstrap = await library.request.post('/api/documents/' + articlePlan.documentId + '/reader-bootstrap', {
          headers: { Origin: instance },
        });
        expect(webBootstrap.ok()).toBe(true);
        const webPlan = (await webBootstrap.json()).payload.plan;
        expect(webPlan.planId).toBe(articlePlan.planId);
        expect(webPlan.planSignature).toBe(articlePlan.planSignature);
        await approval.bringToFront();
        const close = controls.getByRole('button', { name: 'Close player' });
        const frameElement = approval.locator('iframe[title="OpenReader on-page player"]');
        await close.evaluate(button => {
          button.addEventListener('click', () => { button.dataset.receivedClick = 'yes'; });
        });
        await close.click();
        try {
          await expect(frameElement).toHaveCount(0, { timeout: 2500 });
        } catch (error) {
          // Chromium's out-of-process extension frame can miss forwarded
          // pointer input in headless runs. Fail on any actual handler bug;
          // otherwise verify that trusted keyboard input dismisses the player.
          if (await close.getAttribute('data-received-click') === 'yes') throw error;
          await close.focus();
          await close.press('Enter');
          await expect(frameElement).toHaveCount(0);
        }
        await approval.bringToFront();
        await popup.goto(new URL('index.html', worker.url()).href);
        await approval.bringToFront();
        await popup.reload();
      }
      await sections.getByRole('button', { name: 'Save', exact: true }).click();
      await popup.getByRole('button', { name: /Preview and edit/ }).click();
      await expect(popup.getByRole('textbox', { name: 'Text to save' })).toHaveValue(/lighthouse blinked twice/);
      await expect(popup.getByRole('textbox', { name: 'Text to save' })).toHaveValue(/!\[Harbor lookout\]\(https:\/\/fixture-images/);
      await expect(popup.getByText('Images are shown as links here.', { exact: false })).toBeVisible();
      expect(imageRequests).toBe(0);
      const [reader] = await Promise.all([context.waitForEvent('page'), popup.getByRole('button', { name: 'Save & Listen' }).click()]);
      await expect(reader).toHaveURL(/\/html\/[a-f0-9]{64}$/);
      await expect(reader.getByRole('heading', { name: 'Harbor field notes.md', exact: true })).toBeVisible({ timeout: 20000 });
      const recents = popup.locator('section.recent-library');
      await expect(recents.getByRole('button', { name: 'Harbor field notes.md', exact: true })).toBeVisible();
      await expect(reader.getByText('The lighthouse blinked twice as the ships turned toward the harbor.').first()).toBeVisible();
      await expect(reader.getByText('Fixture navigation')).toHaveCount(0);
      await expect(reader.getByText('The view from the headland.', { exact: true })).toBeVisible();
      const images = reader.getByRole('group', { name: 'Remote images' });
      await expect(images).toBeVisible();
      expect(imageRequests).toBe(0);
      const requestedImage = reader.waitForRequest(imageUrl);
      await images.getByRole('button', { name: 'Load images', exact: true }).click();
      await requestedImage;
      const photo = reader.getByRole('img', { name: 'Harbor lookout' });
      await expect(photo).toBeVisible();
      await expect.poll(() => photo.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(32);

      if (!playbackOnFirstApproval) {
        await sections.getByRole('button', { name: 'OpenReader tab', exact: true }).click();
        await popup.getByRole('button', { name: 'Enable reader controls' }).click();
        const [readerConsent] = await Promise.all([context.waitForEvent('page'), popup.getByRole('button', { name: 'Open approval page' }).click()]);
        await expect(readerConsent.getByRole('checkbox')).toHaveCount(6);
        for (const scope of allScopes) await expect(readerConsent.getByRole('checkbox', { name: API_SCOPE_LABELS[scope] })).toBeChecked();
        await readerConsent.getByRole('button', { name: 'Allow access', exact: true }).click();
        if (browserFlow) await expect(readerConsent).toHaveURL(/\/oauth\/browser-extension-return\.html$/);
        else await expect(readerConsent.getByRole('status')).toContainText('Device approved');
        await expect.poll(grantedScopes, { timeout: 20000 }).toEqual(allScopes);
      }
      if (!playbackOnFirstApproval && process.env.OPENREADER_EXTENSION_AUDIO_SMOKE === '1') {
        await reader.bringToFront();
        // Load the connected-app grant in this tab. Headless Chromium does not
        // always deliver a visibility change when the tab is brought forward.
        await reader.reload();
        const ask = reader.getByRole('button', { name: 'Share', exact: true });
        if (await ask.isVisible()) await ask.click();
        else {
          await reader.getByRole('button', { name: 'Not shared with connected apps', exact: true }).click({ timeout: 15000 });
          await reader.getByRole('switch', { name: 'Share this document', exact: true }).click();
        }
        await expect(reader.getByRole('button', { name: 'Shared with connected apps', exact: true })).toBeVisible();
        // Ensure the installed popup already sees the shared paused reader,
        // then start it in the app. No refresh click should be needed.
        await expect(popup.getByRole('button', { name: 'Play', exact: true })).toBeVisible({ timeout: 15000 });
        // A direct gesture in the actual reader starts browser audio.
        await reader.getByRole('button', { name: 'Play', exact: true }).click();
        await expect(reader.getByRole('button', { name: 'Pause', exact: true })).toBeVisible({ timeout: 30000 });
        const pauseInPopup = popup.getByRole('button', { name: 'Pause', exact: true });
        await expect(pauseInPopup).toBeVisible({ timeout: 15000 });
        await pauseInPopup.click();
        await expect(reader.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
        await expect(popup.getByRole('button', { name: 'Play', exact: true })).toBeVisible({ timeout: 15000 });
      }

      // An API metadata edit and changes via the signed-in library UI
      // both appear when the extension reloads its recent documents.
      const documentApi = '/api/v1/documents/' + new URL(reader.url()).pathname.split('/').at(-1);
      const headers = { Origin: instance };
      expect((await reader.request.patch(documentApi, { headers, data: { name: 'Renamed harbor notes.md' } })).ok()).toBe(true);
      await popup.reload();
      await sections.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(recents.getByRole('button', { name: 'Renamed harbor notes.md', exact: true })).toBeVisible();
      await library.reload();
      await library.getByRole('button', { name: 'Add Documents', exact: true }).click();
      await library.getByRole('button', { name: 'Create Document', exact: true }).click();
      await library.getByPlaceholder('Document title (e.g. notes)').fill('Saved from the web');
      await library.getByRole('textbox').last().fill('A separate document from the web session.');
      await library.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(library.getByRole('link', { name: 'Saved from the web.md', exact: true })).toBeVisible();
      await library.getByRole('button', { name: 'Actions for Renamed harbor notes.md', exact: true }).click();
      await library.getByRole('menuitem', { name: 'Delete', exact: true }).click();
      await library.getByRole('dialog', { name: 'Delete Document', exact: true })
        .getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(library.getByRole('link', { name: 'Renamed harbor notes.md', exact: true })).toHaveCount(0);
      await popup.reload();
      await sections.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(recents.getByRole('button', { name: 'Saved from the web.md', exact: true })).toBeVisible();
      await expect(recents.getByRole('button', { name: 'Renamed harbor notes.md', exact: true })).toHaveCount(0);
    } finally {
      await context.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
    await account.remove();
  }
});
}
