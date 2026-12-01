import { createHash, randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createAccount } from './support/admin';
import { declineOptionalCookies } from './support/onboarding';

/** Approves an app the way a user does, and returns its bearer header. */
async function connectApp(page: Page, request: APIRequestContext, account: { email: string; password: string }, name: string, scope: string) {
  const { resource, authorization_servers: [issuer] } = await (await request.get('/.well-known/oauth-protected-resource/api/v1')).json();
  const metadata = await (await request.get('/.well-known/oauth-authorization-server/api/auth')).json();
  expect(metadata.issuer).toBe(issuer);
  const redirect = 'http://127.0.0.1:43211/callback';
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
  await page.getByPlaceholder('me@example.com').fill(account.email);
  await page.getByPlaceholder('Password', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Allow access', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Returned to agent' })).toBeVisible();
  const exchanged = await request.post(metadata.token_endpoint, { form: { grant_type: 'authorization_code', client_id: clientId,
    redirect_uri: redirect, code: new URL(page.url()).searchParams.get('code')!, code_verifier: verifier, resource } });
  expect(exchanged.status()).toBe(200);
  return { Authorization: `Bearer ${(await exchanged.json()).access_token}` };
}

async function addText(request: APIRequestContext, bearer: Record<string, string>, name: string, text: string): Promise<string> {
  const created = await request.post('/api/v1/documents', { headers: bearer, data: { source: { type: 'text', text }, name } });
  expect(created.status()).toBe(201);
  return (await created.json()).id;
}

async function closePrivacyNotice(page: Page) {
  const privacy = page.getByRole('dialog', { name: 'Privacy & Data Usage' });
  if (await privacy.isVisible()) {
    await privacy.getByRole('checkbox', { name: 'I have read and agree to the' }).check();
    await privacy.getByRole('button', { name: 'Continue' }).click();
  }
}

test('the first app to read asks once, and the answer becomes the default', async ({ page, request, playwright }, testInfo) => {
  test.setTimeout(120_000);
  const account = await createAccount(playwright, `sharing-${testInfo.project.name}`);
  try {
    const name = `Reading agent ${testInfo.project.name}`;
    const bearer = await connectApp(page, request, account, name, 'documents:read documents:write reader:read reader:control');
    const id = await addText(request, bearer, 'Field notes.txt',
      'The first note is about rivers. The second note is about mountains. The third note is about the sea.');
    await page.goto(`/html/${id}`);
    await closePrivacyNotice(page);
    await expect(page.getByText('The first note is about rivers.', { exact: false })).toBeVisible({ timeout: 30_000 });
    // Nothing is shared before the user answers.
    await expect(page.getByRole('button', { name: 'Not shared with connected apps', exact: true })).toBeVisible();

    // The app's first look waits for the user's answer.
    const firstLook = request.get('/api/v1/reader', { headers: bearer, timeout: 90_000 });
    const question = page.getByRole('dialog', { name: `Share your reader with ${name}?` });
    await question.getByRole('button', { name: 'Share', exact: true }).click();
    await expect(question).toHaveCount(0);
    expect((await firstLook).status()).toBe(200);
    await expect(page.getByRole('button', { name: 'Shared with connected apps', exact: true })).toBeVisible();
    await expect.poll(async () => (await (await request.get('/api/v1/reader', { headers: bearer })).json()).source,
      { timeout: 15_000 }).toBe('live');

    // A paused reader still follows a jump to a search match.
    await expect.poll(async () => (await request.get(`/api/v1/documents/${id}/search?q=sea`, { headers: bearer })).status(),
      { timeout: 30_000 }).toBe(200);
    const [match] = (await (await request.get(`/api/v1/documents/${id}/search?q=sea`, { headers: bearer })).json()).data;
    const moved = await request.post('/api/v1/reader/commands', { headers: bearer, data: { type: 'goto', documentId: id, at: match.segmentKey } });
    expect(await moved.json()).toMatchObject({ outcome: 'done' });
    await expect.poll(async () => (await (await request.get('/api/v1/reader', { headers: bearer })).json()),
      { timeout: 15_000 }).toMatchObject({ segmentKey: match.segmentKey, playback: 'paused' });

    // The answer is the default from now on: no second question.
    await page.reload();
    await expect(page.getByText('The first note is about rivers.', { exact: false })).toBeVisible({ timeout: 30_000 });
    expect((await request.get('/api/v1/reader', { headers: bearer })).status()).toBe(200);
    await expect(page.getByRole('dialog', { name: `Share your reader with ${name}?` })).toHaveCount(0);
  } finally {
    await account.remove();
  }
});

test('a document kept from connected apps stays private after a reload', async ({ page, request, playwright }, testInfo) => {
  test.setTimeout(90_000);
  const account = await createAccount(playwright, `private-${testInfo.project.name}`);
  try {
    const name = `Reading agent ${testInfo.project.name}`;
    const bearer = await connectApp(page, request, account, name, 'documents:read documents:write reader:read');
    const id = await addText(request, bearer, 'Journal.txt', 'Dear diary. Today I learned to keep a secret.');
    await page.goto(`/html/${id}`);
    await closePrivacyNotice(page);
    await expect(page.getByText('Dear diary.', { exact: false })).toBeVisible({ timeout: 30_000 });
    // Until the user chooses a default, a book is shared only when they share it.
    await page.getByRole('button', { name: 'Not shared with connected apps', exact: true }).click();
    await expect(page.getByText(name, { exact: false })).toBeVisible();
    const share = page.getByRole('switch', { name: 'Share this document', exact: true });
    await share.click();
    await expect(page.getByRole('button', { name: 'Shared with connected apps', exact: true })).toBeVisible();
    await share.click();
    await expect(page.getByRole('button', { name: 'Not shared with connected apps', exact: true })).toBeVisible();

    // The app no longer sees the document, live or as the last one opened.
    const look = request.get('/api/v1/reader', { headers: bearer, timeout: 90_000 });
    await page.getByRole('dialog', { name: `Share your reader with ${name}?` })
      .getByRole('button', { name: 'Keep private', exact: true }).click();
    const context = await look;
    expect([200, 403]).toContain(context.status());
    expect((await context.json()).document?.id).not.toBe(id);

    // The choice belongs to the document, not to this page.
    await page.reload();
    await expect(page.getByText('Dear diary.', { exact: false })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Not shared with connected apps', exact: true })).toBeVisible();
  } finally {
    await account.remove();
  }
});
