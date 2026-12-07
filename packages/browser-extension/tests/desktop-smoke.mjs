// Installed Chromium against two isolated connection fixtures. The Desktop
// product smoke exercises the real native approval UI separately.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { DEVICE_GRANT } from '../src/api.js';

let answer = 'authorization_pending', grant, previousReads = 0, deviceRequests = 0, desktopSupportsPairing = false;
let issuedCode = 0, finishToken;
const respond = (res, data, status = 200) =>
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
const web = createServer((req, res) => {
  if (req.url === '/api/v1/documents?sort=added&limit=5') {
    assert.equal(req.headers.authorization, 'Bearer web-token');
    previousReads++;
    return respond(res, { sort: 'added', data: [], nextCursor: null });
  }
  respond(res, { data: [], nextCursor: null });
});
const local = createServer(async (req, res) => {
  const origin = address(local);
  const auth = origin + '/api/auth';
  if (req.url === '/.well-known/oauth-protected-resource/api/v1') {
    return respond(res, { resource: origin + '/api/v1', authorization_servers: [auth], openreader_scope_selection_supported: true,
      ...(desktopSupportsPairing ? { openreader_desktop_protocol: 'openreader-desktop' } : {}) });
  }
  if (req.url === '/.well-known/oauth-authorization-server/api/auth') {
    return respond(res, { issuer: auth, token_endpoint: auth + '/oauth2/token', authorization_endpoint: auth + '/oauth2/authorize',
      device_authorization_endpoint: auth + '/device/code', registration_endpoint: auth + '/oauth2/register' });
  }
  if (req.url === '/oauth/device?user_code=PAIR-TEST') {
    return res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Desktop approval fixture</h1>');
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString();
  if (req.url === '/api/auth/oauth2/register') {
    assert.deepEqual(JSON.parse(raw).grant_types, [DEVICE_GRANT, 'refresh_token']);
    return respond(res, { client_id: 'desktop-fixture' }, 201);
  }
  if (req.url === '/api/auth/device/code') {
    const form = new URLSearchParams(raw);
    assert.equal(form.get('resource'), origin + '/api/v1');
    grant = form.get('scope');
    return respond(res, { device_code: 'fixture-device-secret-' + ++issuedCode, user_code: 'PAIR-TEST', verification_uri: origin + '/oauth/device', expires_in: 600, interval: 5 });
  }
  if (req.url === '/api/auth/oauth2/token') {
    deviceRequests++;
    const form = new URLSearchParams(raw);
    assert.equal(form.get('device_code'), 'fixture-device-secret-' + issuedCode);
    assert.equal(form.get('resource'), origin + '/api/v1');
    const token = () => respond(res, { access_token: 'desktop-token', refresh_token: 'desktop-refresh', scope: grant, expires_in: 900 });
    if (answer === 'held') { finishToken = token; return; }
    if (answer !== 'approved') return respond(res, { error: answer }, 400);
    return token();
  }
  if (!req.url.startsWith('/api/v1/')) return respond(res, { error: 'Fixture route not found' }, 404);
  assert.equal(req.headers.authorization, 'Bearer desktop-token');
  if (req.url === '/api/v1/me') return respond(res, { id: 'desktop-owner' });
  if (req.url === '/api/v1/documents?sort=added&limit=5') {
    return respond(res, { sort: 'added', data: [{ id: 'ab'.repeat(32), name: 'LongDesktopTitle'.repeat(40), type: 'html' }], nextCursor: null });
  }
  return respond(res, { data: [], nextCursor: null });
});
const listen = server => new Promise((resolveListen, rejectListen) => {
  server.once('error', rejectListen);
  server.listen(0, '127.0.0.1', () => {
    server.removeListener('error', rejectListen);
    resolveListen();
  });
});
const address = server => 'http://127.0.0.1:' + server.address().port;
let temp, context;
try {
  // Settle both listeners so cleanup cannot race a still-starting server.
  const listening = await Promise.allSettled([listen(web), listen(local)]);
  const failed = listening.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  temp = await mkdtemp(resolve(tmpdir(), 'openreader-desktop-fixture-'));
  const extension = resolve(temp, 'extension');
  const build = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../dist/chrome', import.meta.url));
  await cp(build, extension, { recursive: true });
  const manifestFile = resolve(extension, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  await writeFile(manifestFile, JSON.stringify(manifest));

  context = await chromium.launchPersistentContext(resolve(temp, 'profile'), {
    channel: 'chromium', headless: true, args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await worker.evaluate(origin => chrome.storage.local.set({ openreaderConnection: {
    origin, token: { value: 'web-token', expires: Date.now() + 600_000, scopes: ['documents:read', 'documents:write'] },
    accountId: 'web-reader', connectionId: 'old', connectionKind: 'browser',
  } }), address(web));
  const popup = await context.newPage();
  await popup.goto(new URL('index.html', worker.url()).href);
  const settings = () => popup.getByRole('button', { name: 'Settings', exact: true });
  const desktopAddress = popup.getByRole('textbox', { name: 'Desktop address' });
  const useDesktop = popup.getByRole('button', { name: 'Use OpenReader Desktop', exact: true });
  const start = async () => {
    if (!await desktopAddress.isVisible()) await useDesktop.click();
    await desktopAddress.fill(address(local) + '/api/mcp');
    const [tab] = await Promise.all([context.waitForEvent('page'), popup.getByRole('button', { name: 'Connect to Desktop' }).click()]);
    await expect(tab.getByRole('heading', { name: 'Desktop approval fixture' })).toBeVisible();
    await expect(popup.getByText(/Approve in the app/)).toBeVisible();
    return tab;
  };
  const rpc = (name, payload) => popup.evaluate(async ({ name, payload }) => chrome.runtime.sendMessage({ action: name, ...payload }), { name, payload });
  const verifyOld = async () => {
    const result = await rpc('recentlyAdded', { origin: address(web), accountId: 'web-reader', connectionId: 'old' });
    assert.ok(!result.error);
  };

  await settings().click();
  if (!await desktopAddress.isVisible()) await useDesktop.click();
  await desktopAddress.fill(address(local) + '/api/mcp');
  await popup.getByRole('button', { name: 'Connect to Desktop' }).click();
  await expect(popup.getByRole('alert')).toContainText('Update OpenReader Desktop');
  await verifyOld();
  desktopSupportsPairing = true;
  const cancelled = await start();
  await popup.getByRole('button', { name: 'Cancel', exact: true }).click();
  await cancelled.close();
  await verifyOld();
  assert.equal(deviceRequests, 0, 'cancellation stops the pending grant');

  const denied = await start();
  answer = 'access_denied';
  await expect(popup.getByRole('alert')).toContainText('wasn’t approved', { timeout: 12000 });
  await denied.close();
  await verifyOld();

  answer = 'held';
  const canceledInFlight = await start();
  await expect.poll(() => Boolean(finishToken), { timeout: 12_000 }).toBe(true);
  try {
    const cancel = popup.getByRole('button', { name: 'Cancel', exact: true });
    await cancel.click();
    await expect(cancel).toBeHidden({ timeout: 2_000 });
  } finally {
    finishToken();
  }
  await canceledInFlight.close();
  await verifyOld();

  // Freeze the storage write after the new grant is on disk but before the
  // worker hears it completed. Cancel must restore the old connection.
  await worker.evaluate(() => {
    const set = chrome.storage.local.set.bind(chrome.storage.local);
    chrome.storage.local.set = async items => {
      await set(items);
      if (items.openreaderConnection?.connectionKind === 'desktop' && !globalThis.releaseDesktopWrite) {
        await new Promise(resolve => { globalThis.releaseDesktopWrite = resolve; });
      }
    };
    chrome.runtime.onMessage.addListener(message => {
      if (message.action === 'cancel') globalThis.sawStorageRaceCancel = true;
    });
  });
  answer = 'approved';
  const canceledDuringWrite = await start();
  await expect.poll(() => worker.evaluate(() => Boolean(globalThis.releaseDesktopWrite)), { timeout: 12000 }).toBe(true);
  const cancelDuringWrite = rpc('cancel', {});
  try {
    await expect.poll(() => worker.evaluate(() => globalThis.sawStorageRaceCancel), { timeout: 2000 }).toBe(true);
  } finally {
    await worker.evaluate(() => globalThis.releaseDesktopWrite());
  }
  const canceled = await cancelDuringWrite;
  assert.equal(canceled.value.origin, address(web));
  await canceledDuringWrite.close();
  await verifyOld();

  answer = 'authorization_pending';
  const approved = await start();
  assert.match(grant, /reader:control/);
  answer = 'approved';
  await expect(popup.getByRole('link', { name: 'Open library' })).toHaveAttribute('href', 'openreader-desktop://open/library', { timeout: 12000 });
  await popup.getByRole('button', { name: 'Back', exact: true }).click();
  await popup.getByRole('button', { name: 'Save', exact: true }).click();
  const recentLink = popup.getByRole('link', { name: /LongDesktopTitle/ });
  await expect(recentLink).toHaveAttribute('href', 'openreader-desktop://open/html/' + 'ab'.repeat(32));
  assert.ok(await recentLink.locator('span').evaluate(span =>
    getComputedStyle(span).textOverflow === 'ellipsis' && span.scrollWidth > span.clientWidth));
  assert.ok(previousReads >= 2);
  const status = await rpc('status', {});
  assert.equal(status.value.origin, address(local));
  assert.equal(status.value.accountId, 'desktop-owner');
  assert.equal(status.value.desktop, true);
  assert.doesNotMatch(JSON.stringify(status), /desktop-token|desktop-refresh|fixture-device-secret/);
  await approved.close();
  console.log('Installed Chromium: cancel and deny preserve web saves; Desktop approval switches only after the original extension accepts the grant.');
} finally {
  await context?.close();
  await Promise.all([web, local].map(server => new Promise(close => server.close(close))));
  if (temp) await rm(temp, { recursive: true, force: true });
}
