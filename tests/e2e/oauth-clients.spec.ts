import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { declineOptionalCookies, enterAnonymousLibrary } from './support/onboarding';

test('shows the MCP address in Connected apps', async ({ page, context, browserName, baseURL }) => {
  // Playwright's Chromium denies clipboard writes unless granted; WebKit allows them.
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  // Guests see the tab too; signing in is only needed to approve an app.
  await enterAnonymousLibrary(page);
  await page.goto('/app/settings');
  await page.getByRole('button', { name: 'Connected apps', exact: true }).first().click();
  const address = page.getByRole('region', { name: 'MCP address', exact: true });
  // The address comes from BASE_URL, which the Playwright stack sets.
  await expect(address.getByText(new URL('/api/mcp', baseURL).href, { exact: true })).toBeVisible();
  await expect(address.getByText(/Only apps on this computer can reach this address/)).toBeVisible();
  await address.getByRole('button', { name: 'Copy MCP address', exact: true }).click();
  await expect(address.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  await expect(address.getByText('Approving an app needs a registered account.', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Quick setup', exact: true })).toHaveCount(0);
});

test('connects scoped apps with PKCE and device approval, then revokes their access', async ({ page, playwright, request }, testInfo) => {
  // The native client has its own transport, independent of browser cookies.
  const discovery = await request.get('/.well-known/oauth-protected-resource/api/v1');
  expect(discovery.status()).toBe(200);
  const { resource, authorization_servers: [issuer] } = await discovery.json();
  const server = await request.get('/.well-known/oauth-authorization-server/api/auth');
  expect(server.status()).toBe(200);
  const metadata = await server.json();
  expect(metadata.issuer).toBe(issuer);
  const redirect = 'http://127.0.0.1:43210/callback';
  const name = `Reader tool ${testInfo.project.name} ${testInfo.repeatEachIndex}`;
  const registered = await request.post(metadata.registration_endpoint, { data: {
    client_name: name, application_type: 'native', redirect_uris: [redirect], token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
    response_types: ['code'], scope: 'documents:read audio:generate offline_access', resources: [resource],
  } });
  expect(registered.status()).toBe(201);
  const { client_id: clientId } = await registered.json();
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(16).toString('hex');
  const authorize = new URL(metadata.authorization_endpoint);
  authorize.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code',
    scope: 'documents:read audio:generate offline_access', resource, state, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), prompt: 'consent' }).toString();
  await page.route(`${redirect}**`, route => route.fulfill({ contentType: 'text/html', body: '<h1>Returned to reader tool</h1>' }));
  await page.goto(authorize.toString());
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await declineOptionalCookies(page);
  await page.getByPlaceholder('me@example.com').fill('admin-e2e@example.test');
  await page.getByPlaceholder('Password', { exact: true }).fill('TestAccount#2026');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: `${name} wants to connect`, exact: true })).toBeVisible();
  await expect(page.getByText('Unverified app', { exact: true })).toBeVisible();
  await expect(page.getByText('http://127.0.0.1:43210', { exact: true })).toBeVisible();
  await expect(page.getByText('Read your documents, folders, bookmarks, saved progress, voices and audiobooks', { exact: true })).toBeVisible();
  await expect(page.getByText(/OpenReader can’t confirm who made this app/)).toBeVisible();
  // Approving from the wrong account is a mistake a person can only catch here.
  await page.getByRole('button', { name: 'Switch account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await page.getByPlaceholder('me@example.com').fill('admin-e2e@example.test');
  await page.getByPlaceholder('Password', { exact: true }).fill('TestAccount#2026');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByText('First Administrator', { exact: true })).toBeVisible();
  // The person can decline part of what the app asks for.
  await page.getByRole('checkbox', { name: /Generate speech and audiobooks/ }).uncheck();
  await page.getByRole('button', { name: 'Allow access', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Returned to reader tool' })).toBeVisible();
  const callback = new URL(page.url());
  expect(callback.searchParams.get('state')).toBe(state);
  expect(callback.searchParams.get('iss')).toBe(issuer);
  const exchanged = await request.post(metadata.token_endpoint, { form: { grant_type: 'authorization_code',
    client_id: clientId, redirect_uri: redirect, code: callback.searchParams.get('code')!, code_verifier: verifier, resource } });
  expect(exchanged.status()).toBe(200);
  const tokens = await exchanged.json();
  expect(tokens.scope.split(' ').sort()).toEqual(['documents:read', 'offline_access']);
  const bearer = { Authorization: `Bearer ${tokens.access_token}` };
  expect((await page.request.get('/api/v1/me', { headers: bearer })).status()).toBe(200);
  // Even an attached administrator cookie cannot widen the token's read scope.
  expect((await page.request.post('/api/v1/documents', { headers: bearer, data: {} })).status()).toBe(403);
  // A cookie caller and a real read-only token see the same saved reader
  // data, but supplying the cookie alongside the token cannot authorize a write.
  const origin = new URL(resource).origin;
  const created = await page.request.post('/api/v1/documents', { headers: { Origin: origin }, data: {
    name: 'OAuth reader position.md', source: { type: 'text', text: 'A sentence for ' + name + ' ' + randomBytes(8).toString('hex') + '.' },
  } });
  expect(created.status()).toBe(201);
  const doc = '/api/v1/documents/' + (await created.json()).id;
  const position = { segmentKey: 'bookmark-sentence', segmentOrdinal: 0 };
  try {
    expect((await page.request.put(doc + '/progress', { headers: { Origin: origin }, data: position })).status()).toBe(200);
    expect((await page.request.post(doc + '/bookmarks', { headers: { Origin: origin }, data: { ...position, snippet: 'First sentence.' } })).status()).toBe(201);
    const saved = await page.request.get(doc + '/progress', { headers: bearer });
    const bookmarks = await page.request.get(doc + '/bookmarks', { headers: bearer });
    expect(saved.status()).toBe(200);
    expect(bookmarks.status()).toBe(200);
    expect(await saved.json()).toMatchObject({ progress: position });
    expect(await bookmarks.json()).toMatchObject({ data: [{ ...position, snippet: 'First sentence.' }] });
    expect((await page.request.put(doc + '/progress', { headers: bearer, data: position })).status()).toBe(403);
    expect((await page.request.post(doc + '/bookmarks', { headers: bearer, data: { ...position, snippet: 'Forbidden.' } })).status()).toBe(403);
  } finally {
    expect((await page.request.delete(doc, { headers: { Origin: origin } })).status()).toBe(204);
  }
  const external = await playwright.request.newContext({ extraHTTPHeaders: bearer });
  try {
    expect((await external.get(`${new URL(resource).origin}/api/admin/settings`)).status()).toBe(401);
    expect((await external.get(`${new URL(resource).origin}/api/user/connected-apps`)).status()).toBe(403);
  } finally { await external.dispose(); }

  async function disconnect() {
    await page.goto('/app/settings?section=connected-apps');
    const setup = page.getByRole('region', { name: 'Quick setup', exact: true });
    await expect(setup.getByText('claude mcp add --transport http openreader ' + new URL('/api/mcp', origin).href, { exact: true })).toBeVisible();
    const apps = page.getByRole('region', { name: 'Approved apps', exact: true });
    const app = apps.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
    await expect(app.getByText('http://127.0.0.1:43210', { exact: true })).toBeVisible();
    await expect(app.getByText('Read your documents, folders, bookmarks, saved progress, voices and audiobooks', { exact: true })).toBeVisible();
    await app.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(apps.getByRole('heading', { name, exact: true })).toHaveCount(0);
  }
  await disconnect();
  expect((await page.request.get('/api/v1/me', { headers: bearer })).status()).toBe(401);
  expect((await request.post(metadata.token_endpoint, { form: { grant_type: 'refresh_token',
    client_id: clientId, refresh_token: tokens.refresh_token, resource } })).status()).toBe(400);

  const requested = await request.post(metadata.device_authorization_endpoint, { form: {
    client_id: clientId, scope: 'documents:read offline_access', resource,
  } });
  expect(requested.status()).toBe(200);
  const device = await requested.json();
  await page.goto(device.verification_uri_complete);
  await expect(page.getByRole('heading', { name: `${name} wants to connect`, exact: true })).toBeVisible();
  await expect(page.getByText(device.user_code, { exact: true })).toBeVisible();
  await expect(page.getByText(/Only allow a code shown by a device you are using/)).toBeVisible();
  await page.getByRole('button', { name: 'Use a different code', exact: true }).click();
  await page.getByRole('textbox', { name: 'Code shown on your device' }).fill(device.user_code);
  await page.getByRole('button', { name: 'Check code', exact: true }).click();
  await page.getByRole('button', { name: 'Allow access', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Device approved. Return to your device to finish connecting.');
  const deviceToken = await request.post(metadata.token_endpoint, { form: {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: device.device_code, resource,
  } });
  expect(deviceToken.status()).toBe(200);
  const connected = await deviceToken.json();
  const deviceBearer = { Authorization: `Bearer ${connected.access_token}` };
  expect((await page.request.get('/api/v1/me', { headers: deviceBearer })).status()).toBe(200);
  // Reconnecting must never revive the previous grant's JWT.
  expect((await page.request.get('/api/v1/me', { headers: bearer })).status()).toBe(401);
  await disconnect();
  expect((await page.request.get('/api/v1/me', { headers: deviceBearer })).status()).toBe(401);

  // Use the Desktop presentation with the same real authorization server and signed-in owner.
  // The installed app injects this flag in the page; it does not change authorization.
  await page.route('**/oauth/device?**', async route => {
    const response = await route.fetch();
    const html = await response.text();
    expect(html).toContain('"installProfile":"server"');
    await route.fulfill({ response, body: html.replace('"installProfile":"server"', '"installProfile":"desktop"') });
  });
  const desktopRequest = await request.post(metadata.device_authorization_endpoint, { form: {
    client_id: clientId, scope: 'documents:read offline_access', resource,
  } });
  expect(desktopRequest.status()).toBe(200);
  const desktop = await desktopRequest.json();
  await page.goto(desktop.verification_uri_complete);
  await expect(page.getByRole('heading', { name: `${name} wants to connect`, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Allow access', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/settings\?section=connected-apps$/);
  await expect(page.getByRole('region', { name: 'Approved apps', exact: true })
    .getByRole('heading', { name, exact: true })).toBeVisible();
  const desktopToken = await request.post(metadata.token_endpoint, { form: {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: desktop.device_code, resource,
  } });
  expect(desktopToken.status()).toBe(200);
  await disconnect();

  // A submitted approval remains valid if the owner leaves while its response is pending.
  const leavingRequest = await request.post(metadata.device_authorization_endpoint, { form: {
    client_id: clientId, scope: 'documents:read offline_access', resource,
  } });
  expect(leavingRequest.status()).toBe(200);
  const leaving = await leavingRequest.json();
  let releaseApproval!: () => void;
  const holdApproval = new Promise<void>(resolve => { releaseApproval = resolve; });
  let approvalSubmitted!: () => void;
  const submitted = new Promise<void>(resolve => { approvalSubmitted = resolve; });
  await page.route('**/api/auth/device/approve?**', async route => {
    approvalSubmitted();
    await holdApproval;
    await route.continue();
  });
  await page.goto(leaving.verification_uri_complete);
  await expect(page.getByRole('heading', { name: `${name} wants to connect`, exact: true })).toBeVisible();
  const decisionResponse = page.waitForResponse(response => response.url().includes('/api/auth/device/approve?'));
  try {
    await page.getByRole('button', { name: 'Allow access', exact: true }).click();
    await submitted;
    await page.getByRole('link', { name: 'OpenReader', exact: true }).click();
    await expect(page).toHaveURL(/\/app$/);
  } finally {
    releaseApproval();
  }
  expect((await decisionResponse).ok()).toBe(true);
  expect((await request.post(metadata.token_endpoint, { form: {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: leaving.device_code, resource,
  } })).status()).toBe(200);
  await expect(page).toHaveURL(/\/app$/);
  await disconnect();
});

test('a verified app shows its logo from our domain, and falls back to no image', async ({ page }) => {
  const logoUrl = '/api/oauth/client-logo?client_id=connector';
  await page.route('**/api/oauth/request**', route => route.fulfill({ json: { clientId: 'https://connector.example/client.json', name: 'Connector',
    scopes: ['documents:read'], apis: ['Public API'], uncheckedScopes: [], destination: null, verifiedDomain: 'connector.example', logoUrl } }));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  let logoAvailable = true;
  await page.route(`**${logoUrl}`, route => logoAvailable ? route.fulfill({ contentType: 'image/png', body: png }) : route.fulfill({ status: 404 }));
  await page.goto('/oauth/device?user_code=ABCD-EFGH');
  await declineOptionalCookies(page);
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await page.getByPlaceholder('me@example.com').fill('admin-e2e@example.test');
  await page.getByPlaceholder('Password', { exact: true }).fill('TestAccount#2026');
  await page.getByPlaceholder('Password', { exact: true }).press('Enter');
  await expect(page.getByText('Verified as connector.example', { exact: true })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Connector logo', exact: true })).toBeVisible();
  await expect(page.getByText('https://connector.example/client.json', { exact: true })).toBeVisible();

  logoAvailable = false;
  await page.reload();
  await expect(page.getByText('Verified as connector.example', { exact: true })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Connector logo', exact: true })).toHaveCount(0);
});

test('signing in from a device link returns to the same code', async ({ page }) => {
  const userCode = 'ABCD-EFGH';
  await page.goto(`/oauth/device?user_code=${userCode}`);
  await expect(page.getByRole('heading', { name: 'Sign in to connect', exact: true })).toBeVisible();
  await declineOptionalCookies(page);
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await page.getByPlaceholder('me@example.com').fill('admin-e2e@example.test');
  await page.getByPlaceholder('Password', { exact: true }).fill('TestAccount#2026');
  await page.getByPlaceholder('Password', { exact: true }).press('Enter');
  await expect(page).toHaveURL(/\/oauth\/device\?user_code=ABCD-EFGH$/);
  await expect(page.getByRole('textbox', { name: 'Code shown on your device' })).toHaveValue(userCode);
});
