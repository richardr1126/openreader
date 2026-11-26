import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { declineOptionalCookies } from './support/onboarding';

test('a document kept from connected apps stays private after a reload', async ({ page, request }, testInfo) => {
  test.setTimeout(60_000);
  const { resource, authorization_servers: [issuer] } = await (await request.get('/.well-known/oauth-protected-resource/api/v1')).json();
  const metadata = await (await request.get('/.well-known/oauth-authorization-server/api/auth')).json();
  expect(metadata.issuer).toBe(issuer);
  const redirect = 'http://127.0.0.1:43211/callback';
  // Unique per attempt: documents are content-addressed and app names are what Disconnect finds.
  const runId = crypto.randomUUID().slice(0, 8);
  const name = `Reading agent ${testInfo.project.name} ${runId}`;
  const scope = 'documents:read documents:write reader:read';
  const registered = await request.post(metadata.registration_endpoint, { data: {
    client_name: name, application_type: 'native', redirect_uris: [redirect], token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code'], response_types: ['code'], scope, resources: [resource],
  } });
  expect(registered.status()).toBe(201);
  const { client_id: clientId } = await registered.json();
  const verifier = randomBytes(32).toString('base64url');
  const authorize = new URL(metadata.authorization_endpoint);
  authorize.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', scope, resource,
    state: randomBytes(16).toString('hex'), code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), prompt: 'consent' }).toString();
  await page.route(`${redirect}**`, route => route.fulfill({ contentType: 'text/html', body: '<h1>Returned to agent</h1>' }));
  await page.goto(authorize.toString());
  await declineOptionalCookies(page);
  await page.getByPlaceholder('me@example.com').fill('admin-e2e@example.test');
  await page.getByPlaceholder('Password', { exact: true }).fill('TestAccount#2026');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Allow access', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Returned to agent' })).toBeVisible();
  const exchanged = await request.post(metadata.token_endpoint, { form: { grant_type: 'authorization_code', client_id: clientId,
    redirect_uri: redirect, code: new URL(page.url()).searchParams.get('code')!, code_verifier: verifier, resource } });
  expect(exchanged.status()).toBe(200);
  const bearer = { Authorization: `Bearer ${(await exchanged.json()).access_token}` };

  const created = await request.post('/api/v1/documents', { headers: bearer, data: {
    source: { type: 'text', text: `Dear diary. Today I learned to keep a secret, ${runId}.` }, name: `Journal ${runId}.txt` } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  try {
    await page.goto(`/html/${id}`);
    await expect(page.getByText('Dear diary.', { exact: false })).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Shared with connected apps', exact: true }).click();
    await expect(page.getByText(name, { exact: false })).toBeVisible();
    await page.getByRole('switch', { name: 'Share this document', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Not shared with connected apps', exact: true })).toBeVisible();

    // The app no longer sees the document, live or as the last one opened.
    const context = await request.get('/api/v1/reader', { headers: bearer });
    expect([200, 404]).toContain(context.status());
    expect((await context.json()).document?.id).not.toBe(id);

    // The choice belongs to the document, not to this page.
    await page.reload();
    await expect(page.getByText('Dear diary.', { exact: false })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Not shared with connected apps', exact: true })).toBeVisible();
  } finally {
    const deleted = await request.delete(`/api/v1/documents/${id}`, { headers: bearer });
    expect(deleted.ok(), `${deleted.status()} ${await deleted.text()}`).toBe(true);
    await page.goto('/app/settings?section=account');
    const app = page.getByRole('region', { name: 'Connected apps', exact: true }).getByRole('listitem')
      .filter({ has: page.getByRole('heading', { name, exact: true }) });
    await app.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(app).toHaveCount(0);
  }
});
