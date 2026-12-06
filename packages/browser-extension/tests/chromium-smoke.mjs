// Installed Chromium extension against an isolated protocol fixture. Does not use an account or production.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const build = process.argv[2] ? resolve(process.argv[2]) : resolve(dirname(fileURLToPath(import.meta.url)), '../dist/chrome');
const profile = await mkdtemp(resolve(tmpdir(), 'openreader-extension-test-'));
const extension = resolve(profile, 'fixture-extension');
await cp(build, extension, { recursive: true });
const manifestPath = resolve(extension, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
// A browser-native host permission prompt is outside DOM automation. Grant only the loopback test host.
manifest.host_permissions = ['http://127.0.0.1/*'];
await writeFile(manifestPath, JSON.stringify(manifest));
let grant = '', authorization, registrations = 0, captured, playback = 'paused', uploaded = 0;
const registeredClients = new Set();
const prose = 'The lighthouse stood at the edge of the valley. We walked slowly while the sun went down. '.repeat(10);
const origin = () => 'http://127.0.0.1:' + server.address().port;
const response = (res, body, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
const server = createServer(async (req, res) => {
  const parts = [];
  for await (const part of req) parts.push(part);
  const form = new URLSearchParams(Buffer.concat(parts).toString());
  const { pathname, searchParams } = new URL(req.url, origin());
  const resource = origin() + '/api/v1';
  const auth = origin() + '/api/auth';
  if (pathname === '/.well-known/oauth-protected-resource/api/v1') return response(res, { resource, authorization_servers: [auth] });
  if (pathname === '/.well-known/oauth-authorization-server/api/auth') return response(res, {
    issuer: auth, token_endpoint: auth + '/oauth2/token', registration_endpoint: auth + '/oauth2/register',
    authorization_endpoint: auth + '/oauth2/authorize',
  });
  const callback = origin() + '/oauth/browser-extension-return';
  if (pathname === '/api/auth/oauth2/register') {
    const body = JSON.parse(Buffer.concat(parts).toString());
    assert.deepEqual(body.redirect_uris, [callback]);
    assert.deepEqual(body.grant_types, ['authorization_code', 'refresh_token']);
    assert.deepEqual(body.resources, [resource]);
    const clientId = 'browser-fixture-' + ++registrations;
    registeredClients.add(clientId);
    return response(res, { client_id: clientId }, 201);
  }
  if (pathname === '/api/auth/oauth2/authorize') {
    if (!registeredClients.has(searchParams.get('client_id'))) return response(res, { error: 'invalid_client' }, 400);
    assert.equal(searchParams.get('redirect_uri'), callback);
    assert.equal(searchParams.get('resource'), resource);
    assert.equal(searchParams.get('code_challenge_method'), 'S256');
    authorization = searchParams;
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<form method="post" action="/approve"><button>Approve fixture</button><button name="deny" value="1">Deny fixture</button></form>');
  }
  if (pathname === '/approve') {
    const target = new URL(callback);
    target.searchParams.set('state', authorization.get('state'));
    if (form.has('deny')) target.searchParams.set('error', 'access_denied');
    else target.searchParams.set('code', 'code-fixture');
    return res.writeHead(303, { Location: target.href }).end();
  }
  if (pathname === '/oauth/browser-extension-return') return res.writeHead(200).end('You can return to OpenReader.');
  if (pathname === '/api/auth/oauth2/token') {
    assert.equal(form.get('grant_type'), 'authorization_code');
    if (!registeredClients.has(form.get('client_id'))) return response(res, { error: 'invalid_client' }, 400);
    assert.equal(form.get('code'), 'code-fixture');
    assert.equal(form.get('redirect_uri'), callback);
    assert.equal(form.get('resource'), resource);
    const proof = createHash('sha256').update(form.get('code_verifier')).digest('base64url');
    assert.equal(proof, authorization.get('code_challenge'));
    grant = authorization.get('scope');
    authorization = null;
    return response(res, { access_token: 'token-fixture', refresh_token: 'refresh-fixture', expires_in: 900, scope: grant });
  }
  if (pathname === '/article') {
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Coast chapter</title><nav>Do not save navigation</nav><article><h1>Coast chapter</h1><p>' + prose + '</p></article>');
  }
  if (pathname === '/html/fixture') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Saved chapter</h1>');
  if (pathname === '/app') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>OpenReader library</h1>');
  if (req.headers.authorization !== 'Bearer token-fixture') return response(res, { error: { code: 'UNAUTHORIZED', message: 'Sign in.' } }, 401);
  if (pathname === '/api/v1/me') return response(res, { id: 'fixture-user' });
  if (pathname === '/api/v1/folders') return response(res, { data: [{ id: 'folder', name: 'Test folder' }], nextCursor: null });
  if (pathname === '/api/v1/uploads' && req.method === 'POST') {
    return response(res, { id: 'upload-fixture', url: '/api/v1/uploads/upload-fixture/file', headers: { 'Content-Type': 'application/pdf' } }, 201);
  }
  if (pathname === '/api/v1/uploads/upload-fixture/file' && req.method === 'PUT') {
    uploaded = Buffer.concat(parts).length;
    return res.writeHead(204).end();
  }
  if (pathname === '/api/v1/documents' && req.method === 'POST') {
    captured = JSON.parse(Buffer.concat(parts).toString());
    return response(res, { id: 'fixture', type: 'html', name: captured.name }, 201);
  }
  const item = { id: 'fixture', type: 'html', name: captured?.name ?? 'Coast chapter.md', webUrl: origin() + '/html/fixture' };
  if (pathname === '/api/v1/documents') return response(res, { data: [{ ...item, name: 'Legacy unsorted row' }], nextCursor: null });
  if (pathname === '/api/v1/documents/fixture') return response(res, item);
  if (pathname === '/api/v1/reader') return response(res, { open: 'reader', source: 'live', document: item, playback, webUrl: item.webUrl });
  if (pathname === '/api/v1/reader/commands') {
    playback = JSON.parse(Buffer.concat(parts).toString()).type === 'play' ? 'playing' : 'paused';
    return response(res, { outcome: 'done', webUrl: null });
  }
  return response(res, { error: { code: 'MISSING', message: 'Unknown fixture route.' } }, 404);
});

const manualPort = Number(process.env.OPENREADER_MANUAL_FIXTURE || 0);
await new Promise((resolveListen, reject) => server.listen(manualPort, '127.0.0.1', resolveListen).on('error', reject));
if (manualPort) {
  console.log('Safari fixture: ' + origin() + '/article');
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close());
  await new Promise(close => server.on('close', close));
  await rm(profile, { recursive: true, force: true });
  process.exit(0);
}
let context, popup;
try {
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true,
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
  await worker.evaluate(legacyOrigin => chrome.storage.local.set({
    openreaderConnection: {
      origin: legacyOrigin, connectionKind: 'browser', clientId: 'old-preview-client',
      redirectUri: legacyOrigin + '/oauth/browser-extension-return' + '.html',
    },
  }), origin());
  const popupUrl = new URL('index.html', worker.url()).href;
  popup = await context.newPage();
  await popup.goto(popupUrl);
  // Use the Safari popup's actual fixed width rather than the default test viewport.
  await popup.setViewportSize({ width: 365, height: 535 });
  await expect(popup.getByRole('button', { name: 'Open library' })).toHaveCount(0);
  await popup.getByRole('textbox', { name: 'Instance URL' }).fill(origin());
  const openSignIn = name => Promise.all([
    context.waitForEvent('page', { predicate: candidate => candidate !== popup }),
    popup.getByRole('button', { name, exact: true }).click(),
  ]).then(([page]) => page);
  const denied = await openSignIn('Connect');
  await denied.getByRole('button', { name: 'Deny fixture' }).click();
  await expect(popup.getByRole('alert')).toContainText('wasn’t approved');
  const abandoned = await openSignIn('Connect');
  await expect(abandoned.getByRole('button', { name: 'Approve fixture' })).toBeVisible();
  await abandoned.goto(origin() + '/app');
  const approval = await openSignIn('Open approval page');
  await approval.getByRole('button', { name: 'Approve fixture' }).click();
  await popup.getByRole('heading', { name: 'Save to OpenReader' }).waitFor({ timeout: 18000 });
  assert.equal(grant, 'documents:read documents:write offline_access');
  const tabs = popup.getByRole('navigation', { name: 'Extension sections' });
  const modes = popup.getByRole('group', { name: 'What to save' });
  for (const [colorScheme, text, fill] of [
    ['light', 'rgb(255, 255, 255)', 'rgb(239, 68, 68)'],
    ['dark', 'rgb(17, 17, 17)', 'rgb(248, 113, 113)'],
  ]) {
    await popup.emulateMedia({ colorScheme });
    const save = tabs.getByRole('button', { name: 'Save', exact: true });
    await expect(save).toHaveAttribute('aria-current', 'page');
    await expect(save).toHaveCSS('color', text);
    await expect(save).toHaveCSS('background-color', fill);
    await expect(popup.locator('body')).toHaveCSS('background-color', text);
    const header = popup.locator('header.top');
    const libraryShortcut = header.getByRole('button', { name: 'Open library' });
    await expect(libraryShortcut).toBeVisible();
    await expect(libraryShortcut).toHaveCSS('font-size', '11px');
    const [brandBox, libraryBox, settingsBox] = await Promise.all([
      header.getByText('OpenReader', { exact: true }).boundingBox(),
      libraryShortcut.boundingBox(),
      header.getByRole('button', { name: 'Settings', exact: true }).boundingBox(),
    ]);
    assert.ok(brandBox.x + brandBox.width < libraryBox.x);
    assert.ok(libraryBox.x - (brandBox.x + brandBox.width) <= 16);
    assert.ok(libraryBox.x + libraryBox.width < settingsBox.x);
    assert.ok(settingsBox.x + settingsBox.width <= 365);
    if (process.env.OPENREADER_EXTENSION_SCREENSHOTS) {
      await popup.screenshot({ path: resolve(process.env.OPENREADER_EXTENSION_SCREENSHOTS, `popup-${colorScheme}.png`), animations: 'disabled' });
    }
    const card = popup.locator('section.card').first();
    await expect(card).toHaveCSS('background-color', colorScheme === 'light' ? 'rgb(247, 250, 252)' : 'rgb(23, 23, 23)');
    const link = modes.getByRole('button', { name: 'Link', exact: true });
    await link.click(); // Remains hovered after activation.
    await expect(link).toHaveAttribute('aria-pressed', 'true');
    await expect(link).toHaveCSS('color', text);
    await expect(link).toHaveCSS('background-color', fill);
    const page = modes.getByRole('button', { name: 'Article', exact: true });
    await expect(page).toHaveAttribute('aria-pressed', 'false');
    await expect(page).not.toHaveCSS('color', text);
    await page.click();
  }

  await approval.goto(origin() + '/article');
  const sourceTab = await worker.evaluate(async url => (await chrome.tabs.query({ url: url + '/*' })).find(t => t.url === url + '/article')?.id, origin());
  await worker.evaluate(id => chrome.tabs.update(id, { active: true }), sourceTab);
  await popup.reload();
  await popup.getByRole('button', { name: /Preview and edit/ }).click();
  assert.match(await popup.getByRole('textbox', { name: 'Text to save' }).inputValue(), /lighthouse/);
  const folderPicker = popup.getByRole('combobox', { name: 'Folder' });
  await expect(folderPicker).toHaveCSS('min-height', '40px');
  await folderPicker.selectOption('folder');
  const listen = popup.getByRole('button', { name: 'Save & Listen' });
  await expect(listen).toHaveCSS('min-height', '40px');
  const [readerTab] = await Promise.all([context.waitForEvent('page'), listen.click()]);
  await readerTab.getByRole('heading', { name: 'Saved chapter' }).waitFor();
  await expect(popup.getByRole('button', { name: 'Open saved document' })).toBeVisible();
  await expect(popup.getByRole('heading', { name: 'Recent saves' })).toHaveCount(0);
  await expect(popup.getByRole('button', { name: 'Legacy unsorted row' })).toHaveCount(0);
  const [library] = await Promise.all([context.waitForEvent('page'), popup.getByRole('button', { name: 'Open library' }).click()]);
  await expect(library.getByRole('heading', { name: 'OpenReader library' })).toBeVisible();
  await library.close();
  await popup.reload();
  await expect(popup.getByRole('button', { name: 'Open library' })).toBeVisible();
  await expect(popup.getByRole('button', { name: 'Open saved document' })).toHaveCount(0);
  assert.equal(await worker.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).some(key => key.startsWith('openreader.recent:'))), false);
  assert.equal(captured.folderId, 'folder');
  assert.equal(captured.source.type, 'text');
  assert.match(captured.source.text, /Original page/);
  assert.doesNotMatch(captured.source.text, /Do not save navigation/);
  await popup.getByRole('button', { name: 'Now Reading' }).click();
  const controlApproval = await openSignIn('Enable reader controls');
  assert.equal(registrations, 2, 'scope upgrade reuses the approved client');
  await controlApproval.getByRole('button', { name: 'Approve fixture' }).click();
  const play = popup.getByRole('button', { name: 'Play', exact: true });
  await play.waitFor({ timeout: 18000 });
  assert.match(grant, /reader:control/);
  await play.click();
  await popup.getByRole('button', { name: 'Pause', exact: true }).click();
  await play.waitFor();
  assert.equal(playback, 'paused');
  await popup.getByRole('button', { name: 'Jump to Reader' }).click();
  assert.equal(await worker.evaluate(async () => (await chrome.tabs.query({ currentWindow: true, active: true }))[0].url), origin() + '/html/fixture');
  await popup.getByRole('button', { name: 'Save', exact: true }).click();
  await popup.getByRole('button', { name: 'PDF', exact: true }).click();
  await popup.getByLabel('Or choose a PDF file').setInputFiles(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../../tests/files/sample.pdf'),
  );
  await popup.getByRole('button', { name: 'Save', exact: true }).last().click();
  await popup.getByText('Saved to your library.', { exact: true }).waitFor();
  assert.ok(uploaded > 0);
  assert.equal(captured.source.type, 'upload');
  // Self-hosted maintenance can prune a previously approved client after it is
  // disconnected. A new local connection must not stay stuck on that ID.
  await popup.getByRole('button', { name: 'Settings' }).click();
  await popup.getByRole('button', { name: 'Sign out here' }).click();
  registeredClients.delete('browser-fixture-2');
  const reconnect = await openSignIn('Connect');
  await reconnect.getByRole('button', { name: 'Approve fixture' }).click();
  await expect(popup.getByRole('heading', { name: 'Save to OpenReader' })).toBeVisible();
  assert.equal(registrations, 3, 'a fresh connection does not reuse a deleted registration');
  console.log('Installed Chromium: sign in, capture, save to folder, open reader, opt in to controls, play/pause, jump and upload a PDF passed.');
} catch (error) {
  if (popup) console.error('Popup at failure:', (await popup.locator('body').innerText().catch(() => '')).slice(0, 1500));
  throw error;
} finally {
  await context?.close();
  await new Promise(close => server.close(close));
  await rm(profile, { recursive: true, force: true });
}
