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
assert.equal(manifest.incognito, 'not_allowed');
// A browser-native host permission prompt is outside DOM automation. Grant only the loopback test host.
manifest.host_permissions = ['http://127.0.0.1/*'];
await writeFile(manifestPath, JSON.stringify(manifest));
let grant = '', authorization, registrations = 0, captured, playback = 'paused', uploaded = 0;
const registeredClients = new Set();
const receiptId = 'ed86be9b-eb27-4d4d-af51-8706e68ca6da';
const operationId = '3031e6ad-2b4b-4d08-b0bd-bfc3cb460a12';
const importStatusUrl = '/api/v1/uploads/' + receiptId;
const importEventsPath = '/v1/operations/' + operationId + '/events';
const importStreams = new Set();
const readerStreams = new Set();
let readerSnapshotReads = 0, readerOpen = true;
const preparationOp = '8bd96ba7-08bf-4f6b-8545-40631f510b8c';
const preparationPath = '/v1/operations/' + preparationOp + '/events';
let preparationReads = 0, preparationConnections = 0;
let overviewReads = 0, allArticleAudioGenerated = false;
let articleSessions = 0, audioRenewals = 0, expiredAudioRequests = 0, renewedAudioRequests = 0;
let holdVoicePause = false, releaseVoicePause;
const audioPath = '/v1/tts-playback/sessions/article-session/audio';
// Local 24-second PCM fixture, used only to check playback recovery in an installed browser.
const wave = Buffer.alloc(44 + 16_000 * 2 * 24);
wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
wave.writeUInt32LE(16_000, 24); wave.writeUInt32LE(32_000, 28); wave.writeUInt16LE(2, 32);
wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
const articleDefaults = { provider: 'primary', model: 'tts-1', voice: 'alloy' };
const accountModelSpeed = 1.5;
let articleVoice = null, articleModelSpeed = accountModelSpeed, voiceWrites = 0;
const articleProviders = [
  { id: 'primary', type: 'openai', name: 'Main speech', defaultModel: 'tts-1', models: [{ id: 'tts-1', name: 'Standard' }] },
  { id: 'second', type: 'custom-openai', name: 'Another speech provider', defaultModel: 'model-a', models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }] },
];
let pendingSubmissions = 0, importStatusReads = 0, importStreamCount = 0, importFinished = false;
const importReceipt = () => ({
  id: receiptId, statusUrl: importStatusUrl, operationId, status: importFinished ? 'ready' : 'processing',
  document: importFinished ? { id: 'fixture', type: 'html', name: 'Converted fixture.docx', webUrl: origin() + '/html/fixture' } : null,
});
const importEvent = status => 'event: snapshot\nid: ' + (status === 'succeeded' ? 2 : 1) + '\ndata: ' +
  JSON.stringify({ snapshot: { opId: operationId, status } }) + '\n\n';
const articleParagraphs = [
  'The lighthouse stood at the edge of the valley. We walked slowly while the sun went down. '.repeat(5).trim(),
  'After that, the water was calm again. We could see straight through to the rocks below. '.repeat(5).trim(),
];
const articleTimeline = articleParagraphs.map((text, ordinal) => ({
  ordinal, startMs: ordinal * 12_000, endMs: (ordinal + 1) * 12_000, durationMs: 12_000,
  durationSource: 'exact', audioState: 'ready',
  alignment: { words: ordinal === 0
    ? [{ charStart: 0, charEnd: text.indexOf(' '), startSec: 0, endSec: 12 }]
    : [{ charStart: 0, charEnd: 5, startSec: 0, endSec: 6 }, { charStart: 6, charEnd: 10, startSec: 6, endSec: 12 }] },
}));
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
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Coast chapter</title><nav>Do not save navigation</nav><article><h1>Coast chapter</h1><p>' + articleParagraphs.join(' ') + '</p></article>');
  }
  if (pathname === '/html/fixture') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Saved chapter</h1>');
  if (pathname === '/app') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>OpenReader library</h1>');
  if (pathname === importEventsPath && req.url?.includes('token=fixture-worker')) {
    if (req.headers.authorization) return res.writeHead(400).end('Unexpected API credential');
    importStreamCount++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    if (importFinished) return res.end(importEvent('succeeded'));
    importStreams.add(res);
    res.on('close', () => importStreams.delete(res));
    res.write(importEvent('running'));
    return;
  }
  if (pathname === audioPath) {
    assert.equal(req.headers.authorization, undefined);
    if (new URL(req.url, origin()).searchParams.get('token') !== 'renewed') {
      expiredAudioRequests++;
      return res.writeHead(403).end();
    }
    renewedAudioRequests++;
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    if (range) {
      const start = Number(range[1]), end = Math.min(range[2] ? Number(range[2]) : wave.length - 1, wave.length - 1);
      if (start > end) return res.writeHead(416, { 'Content-Range': 'bytes */' + wave.length }).end();
      return res.writeHead(206, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${wave.length}` }).end(wave.subarray(start, end + 1));
    }
    return res.writeHead(200, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': wave.length }).end(wave);
  }
  if (pathname === preparationPath) {
    assert.equal(req.headers.authorization, undefined);
    preparationConnections++;
    assert.equal(new URL(req.url, origin()).searchParams.get('token'), 'initial-preparation');
    // The worker stream expires or disconnects while the plan is finishing.
    return res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': '*' }).end(': closed\n\n');
  }
  if (pathname === '/v1/reader-state/stream') {
    assert.equal(req.headers.authorization, undefined);
    assert.equal(new URL(req.url, origin()).searchParams.get('token'), 'reader-fixture');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': '*' });
    res.write(': ready\n\n');
    readerStreams.add(res);
    res.on('close', () => readerStreams.delete(res));
    return;
  }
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
    if (captured.source?.type === 'url' && captured.source.url.endsWith('/pending-conversion.docx')) {
      pendingSubmissions++;
      return response(res, importReceipt(), 202);
    }
    return response(res, { id: 'fixture', type: 'html', name: captured.name }, 201);
  }
  if (pathname === importStatusUrl) {
    importStatusReads++;
    return response(res, importReceipt());
  }
  if (pathname === importStatusUrl + '/event-ticket' && form.size === 0 &&
      new URL(req.url, origin()).searchParams.get('opId') === operationId) {
    return response(res, { operationId, url: origin() + importEventsPath + '?token=fixture-worker' });
  }
  const item = { id: 'fixture', type: 'html', name: captured?.name ?? 'Coast chapter.md', webUrl: origin() + '/html/fixture' };
  if (pathname === '/api/v1/documents') return response(res, { data: [{ ...item, name: 'Legacy unsorted row' }], nextCursor: null });
  if (pathname === '/api/v1/documents/fixture') return response(res, item);
  const capturedArticle = /^\/api\/v1\/documents\/([a-f0-9]{64})(?:\/playback\/(voice|prepare))?$/.exec(pathname);
  if (capturedArticle) {
    if (capturedArticle[2] === 'voice') {
      if (req.method === 'PUT') {
        voiceWrites++;
        const { selection, modelSpeed, expectedOverride } = JSON.parse(Buffer.concat(parts).toString());
        assert.equal(expectedOverride === null, articleVoice === null);
        articleVoice = selection;
        if (modelSpeed !== undefined) articleModelSpeed = modelSpeed ?? accountModelSpeed;
      }
      const value = articleVoice ?? articleDefaults;
      return response(res, {
        ...value, voiceName: value.voice, title: 'Coast chapter.md', editable: true, overridden: Boolean(articleVoice),
        modelSpeed: articleModelSpeed, maxModelSpeed: 3, defaultModelSpeed: accountModelSpeed,
        override: articleVoice ? { providerRef: value.provider, ttsModel: value.model, voice: value.voice, voiceSpeed: articleModelSpeed } : null,
      });
    }
    if (capturedArticle[2] === 'prepare') {
      preparationReads++;
      if (preparationReads === 1) return response(res, { status: 'pending', operationId: preparationOp,
        eventTicket: { operationId: preparationOp, url: origin() + preparationPath + '?token=initial-preparation' } }, 202);
      return response(res, { status: 'ready', planId: 'article-plan', planSignature: 'article-signature',
        segments: articleParagraphs.map((text, ordinal) => ({ ordinal, text })) });
    }
    if (!capturedArticle[2]) return response(res, { ...item, id: capturedArticle[1], name: 'Coast chapter.md' });
  }
  const articleSession = /^\/api\/v1\/documents\/[a-f0-9]{64}\/playback\/sessions(?:\/article-session\/(cursor|timeline))?$/.exec(pathname);
  if (articleSession) {
    if (!articleSession[1]) {
      articleSessions++;
      return response(res, { sessionId: 'article-session', sessionInstanceId: 'article-instance',
        audioUrl: origin() + audioPath + (articleSessions === 1 ? '?token=expired' : '?token=renewed') }, 202);
    }
    if (articleSession[1] === 'timeline') {
      if (!new URL(req.url, origin()).searchParams.has('minOrdinal')) overviewReads++;
      const segments = allArticleAudioGenerated ? articleTimeline : [
        articleTimeline[0], { ...articleTimeline[1], durationSource: 'estimated', audioState: 'pending', alignment: null },
      ];
      return response(res, { sessionId: 'article-session', status: 'running', durationMs: 24_000, segments });
    }
    const cursor = JSON.parse(Buffer.concat(parts).toString());
    if (holdVoicePause && cursor.playbackActive === false) {
      holdVoicePause = false;
      await new Promise(resolve => { releaseVoicePause = resolve; });
    }
    if (cursor.renewAudio) {
      audioRenewals++;
      assert.equal(cursor.sessionInstanceId, 'article-instance');
    }
    return response(res, { workerOpId: null, ...(cursor.renewAudio ? { audioUrl: origin() + audioPath + '?token=renewed' } : {}) });
  }
  if (pathname === '/api/v1/providers') return response(res, { data: articleProviders });
  if (pathname === '/api/v1/voices') {
    const { searchParams } = new URL(req.url, origin());
    const provider = searchParams.get('provider'), model = searchParams.get('model');
    const voices = provider === 'primary' ? ['alloy', 'nova', ...Array.from({ length: 16 }, (_, index) => 'Example voice ' + (index + 1))] : model === 'model-a' ? ['voice-a'] : ['voice-b'];
    return response(res, { provider, model, status: 'listed', data: voices.map(id => ({ id, name: id })) });
  }
  if (pathname === '/api/v1/reader/event-ticket') return response(res, {
    url: origin() + '/v1/reader-state/stream?token=reader-fixture',
  });
  if (pathname === '/api/v1/reader') {
    readerSnapshotReads++;
    if (!readerOpen) {
      if (new URL(req.url, origin()).searchParams.get('mode') === 'shared-live') {
        return response(res, { error: { code: 'READER_EMPTY' } }, 404);
      }
      return response(res, { open: null, source: 'saved', document: item, playback: null, webUrl: item.webUrl });
    }
    return response(res, { open: 'reader', source: 'live', document: item, playback, webUrl: item.webUrl });
  }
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
  const player = await context.newPage();
  await player.setViewportSize({ width: 320, height: 68 });
  await player.goto(new URL('article-player.html', worker.url()).href);
  const playerBar = player.getByRole('main');
  const speedToggle = player.getByRole('button', { name: 'Playback speed 1x' });
  await speedToggle.focus();
  await expect(speedToggle).toHaveCSS('outline-width', '2px');
  const initialBar = await playerBar.boundingBox();
  assert.equal(initialBar.height, 48);
  await player.evaluate(() => {
    document.querySelector('#status-label').textContent = 'A playback message that would normally wrap over several lines. '.repeat(8);
    document.querySelector('#reader').hidden = false;
  });
  const errorBar = await playerBar.boundingBox();
  const errorLabel = await player.locator('#status-label').boundingBox();
  const closePlayer = await player.getByRole('button', { name: 'Close player' }).boundingBox();
  assert.equal(errorBar.height, initialBar.height);
  assert.ok(errorLabel.height < 20, 'the visible status stays on a single line');
  assert.ok(closePlayer.x + closePlayer.width <= errorBar.x + errorBar.width, 'all controls fit at a narrow width');
  // While playing, the time stays readable and the time, ready-ahead pill and
  // voice keep to the bar's two lines, down to the 273px a page under 300px
  // wide gives the player, where the pill gives way to the time.
  await player.evaluate(() => {
    document.querySelector('#reader').hidden = true;
    document.querySelector('#status-label').textContent = 'alloy';
    document.querySelector('#article-time').textContent = '0:02 / 0:24';
    const ahead = document.querySelector('#article-ahead');
    ahead.querySelector('strong').textContent = '21s';
    ahead.hidden = false;
  });
  for (const width of [320, 273]) {
    await player.setViewportSize({ width, height: 68 });
    const bar = await playerBar.boundingBox();
    const time = await player.locator('#article-details-toggle').boundingBox();
    // 48px shows "0:02 /" in the bar's 10px monospace.
    assert.ok(time.width >= 48, `the elapsed time stays readable at ${width}px`);
    if (process.env.OPENREADER_PLAYER_SCREENSHOTS) {
      for (const scheme of ['light', 'dark']) {
        await player.emulateMedia({ colorScheme: scheme });
        await player.screenshot({ path: resolve(process.env.OPENREADER_PLAYER_SCREENSHOTS, `player-${width}px-${scheme}.png`) });
      }
      await player.emulateMedia({ colorScheme: null });
    }
    const ahead = player.locator('#article-ahead');
    if (width > 300) {
      const pill = await ahead.boundingBox();
      assert.ok(Math.abs((time.y + time.height / 2) - (pill.y + pill.height / 2)) < 2, 'the time and ready-ahead pill share one line');
    } else {
      await expect(ahead).toBeHidden();
    }
    for (const part of ['#article-details-toggle', '#status-label', '#close']) {
      const box = await player.locator(part).boundingBox();
      assert.ok(box.y >= bar.y && box.y + box.height <= bar.y + bar.height
        && box.x + box.width <= bar.x + bar.width, `${part} stays inside the bar at ${width}px`);
    }
  }
  await player.close();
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
  // Hold a real pending status response until the same popup has received the
  // storage event from a successful OAuth approval.
  const waitingPopup = await context.newPage();
  await waitingPopup.addInitScript(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async message => {
      const result = await send(message);
      if (message.action === 'status') {
        document.documentElement.dataset.pendingSnapshot = String(Boolean(result?.value?.pending));
        await new Promise(resolve => { window.releaseSnapshot = resolve; });
      }
      return result;
    };
  });
  await waitingPopup.goto(popupUrl);
  await expect(waitingPopup.locator('html')).toHaveAttribute('data-pending-snapshot', 'true');
  await approval.getByRole('button', { name: 'Approve fixture' }).click();
  const openLibrary = waitingPopup.getByRole('button', { name: 'Open library' });
  await expect(openLibrary).toBeVisible({ timeout: 18000 });
  await waitingPopup.evaluate(async () => {
    window.releaseSnapshot();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(openLibrary).toBeVisible();
  await expect(waitingPopup.getByRole('heading', { name: 'Approve this connection' })).toHaveCount(0);
  await waitingPopup.close();
  const tabs = popup.getByRole('navigation', { name: 'Extension sections' });
  await tabs.getByRole('button', { name: 'Save', exact: true }).click({ timeout: 18000 });
  await popup.getByRole('heading', { name: 'Save to OpenReader' }).waitFor({ timeout: 18000 });
  assert.equal(grant, 'documents:read documents:write offline_access');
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
    const header = popup.locator('main > header');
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
    const card = popup.locator('main > section').first();
    await expect(card).toHaveCSS('backdrop-filter', /blur\(4\.5px\)/);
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
  await tabs.getByRole('button', { name: 'Save', exact: true }).click();
  await popup.getByRole('button', { name: /Preview and edit/ }).click();
  assert.match(await popup.getByRole('textbox', { name: 'Text to save' }).inputValue(), /lighthouse/);
  const folderPicker = popup.getByRole('combobox', { name: 'Folder' });
  await expect(folderPicker).toHaveCSS('min-height', '40px');
  await folderPicker.click();
  await popup.getByRole('option', { name: 'Test folder' }).click();
  await expect(folderPicker).toHaveText(/Test folder/);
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
  await popup.getByRole('button', { name: 'OpenReader tab', exact: true }).click();
  const controlApproval = await openSignIn('Enable reader controls');
  assert.equal(registrations, 2, 'scope upgrade reuses the approved client');
  await controlApproval.getByRole('button', { name: 'Approve fixture' }).click();
  const play = popup.getByRole('button', { name: 'Play', exact: true });
  await play.waitFor({ timeout: 18000 });
  assert.match(grant, /reader:control/);
  await expect.poll(() => readerStreams.size).toBe(1);
  await expect.poll(() => readerSnapshotReads).toBeGreaterThanOrEqual(2);
  const readsBeforeChange = readerSnapshotReads;
  playback = 'playing'; // Started from the reader, not from the popup.
  for (const stream of readerStreams) stream.write('event: changed\ndata: {}\n\n');
  const pause = popup.getByRole('button', { name: 'Pause', exact: true });
  await expect(pause).toBeVisible();
  assert.equal(readerSnapshotReads, readsBeforeChange + 1);
  await pause.click();
  await play.waitFor();
  assert.equal(playback, 'paused');
  readerOpen = false;
  for (const stream of readerStreams) stream.write('event: changed\ndata: {}\n\n');
  await expect(play).toHaveCount(0);
  await popup.getByRole('button', { name: 'Jump to Reader' }).click();
  assert.equal(await worker.evaluate(async () => (await chrome.tabs.query({ currentWindow: true, active: true }))[0].url), origin() + '/html/fixture');
  await popup.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => readerStreams.size).toBe(0);
  await popup.getByRole('button', { name: 'PDF', exact: true }).click();
  await popup.getByLabel('Or choose a PDF file').setInputFiles(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../../tests/files/sample.pdf'),
  );
  await popup.getByRole('button', { name: 'Save', exact: true }).last().click();
  await popup.getByText('Saved to your library.', { exact: true }).waitFor();
  assert.ok(uploaded > 0);
  assert.equal(captured.source.type, 'upload');

  await popup.getByRole('button', { name: 'Link', exact: true }).click();
  await popup.getByRole('textbox', { name: 'Web URL' }).fill(origin() + '/pending-conversion.docx');
  await popup.getByRole('button', { name: 'Save', exact: true }).last().click();
  await expect(popup.getByText('Preparing your document…', { exact: true })).toBeVisible();
  await expect.poll(() => importStreamCount).toBe(1);
  assert.equal(importStatusReads, 0);
  await popup.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(popup.getByRole('button', { name: 'Change connection' })).toBeDisabled();
  await expect(popup.getByRole('button', { name: 'Sign out here' })).toBeDisabled();

  await popup.close();
  popup = await context.newPage();
  await popup.goto(popupUrl);
  await expect(popup.getByText('Preparing your document…', { exact: true })).toBeVisible();
  await expect.poll(() => importStreamCount).toBe(2);
  assert.equal(importStatusReads, 1); // One lookup to resume, not interval polling.
  assert.equal(pendingSubmissions, 1);
  importFinished = true;
  for (const stream of importStreams) stream.end(importEvent('succeeded'));
  await expect(popup.getByText('Saved to your library.', { exact: true })).toBeVisible();
  await expect(popup.getByRole('button', { name: 'Open saved document' })).toBeVisible();
  assert.equal(importStatusReads, 2); // One terminal lookup resolves the real document.
  assert.equal(pendingSubmissions, 1);
  await worker.evaluate(id => chrome.tabs.update(id, { active: true }), sourceTab);
  await popup.reload();
  await popup.getByRole('button', { name: 'Listen', exact: true }).click();
  await popup.getByRole('button', { name: 'Save & play on this page' }).click();
  const articleControls = approval.frameLocator('iframe[title="OpenReader on-page player"]');
  const follow = articleControls.getByRole('button', { name: 'Follow narration' });
  const returnToNarration = articleControls.getByRole('button', { name: 'Return to narration' });
  await expect(follow).toHaveAttribute('aria-pressed', 'true');
  await expect(returnToNarration).toBeHidden();
  const highlightLayers = () => approval.evaluate(() => {
    const segment = CSS.highlights.get('openreader-canonical-segment');
    const word = CSS.highlights.get('openreader-canonical-word');
    const firstText = rangeSet => [...(rangeSet ?? [])][0]?.toString() ?? '';
    const paragraph = document.querySelector('article p');
    const decoration = getComputedStyle(paragraph, '::highlight(openreader-canonical-word)').textDecorationLine;
    return { segment: firstText(segment), word: firstText(word), higherWord: word?.priority > segment?.priority, decoration };
  });
  await expect.poll(highlightLayers).toEqual({
    segment: articleParagraphs[0], word: 'The', higherWord: true, decoration: 'none',
  });
  await approval.locator('body').dispatchEvent('wheel', { deltaY: 450 });
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await expect(returnToNarration).toBeVisible();
  await expect(returnToNarration).toBeEnabled();
  await follow.focus();
  await follow.press('Enter');
  await expect(follow).toHaveAttribute('aria-pressed', 'true');
  await expect(returnToNarration).toBeHidden();
  await expect(articleControls.locator('#status-label')).toHaveText('alloy');
  assert.equal(preparationReads, 2, 'on disconnect, a fresh ready response continues into mapping');
  assert.equal(preparationConnections, 1, 'the expired SSE URL is not reused');
  assert.ok(expiredAudioRequests >= 1 && renewedAudioRequests >= 1, 'audio reopens with the renewed URL');
  assert.equal(audioRenewals, 1);
  assert.equal(articleSessions, 1, 'expired media never creates a second playback session');
  const scrubber = articleControls.getByRole('slider', { name: 'Playback position' });
  await expect(scrubber).toHaveAttribute('aria-valuetext', /of about 0:24/);
  await expect(articleControls.locator('#article-ready')).toHaveCSS('background-image', /50(?:\.0+)?%/);
  await expect(articleControls.locator('#article-ahead')).toBeVisible();
  const shootPlayer = async name => {
    if (!process.env.OPENREADER_PLAYER_SCREENSHOTS) return;
    for (const scheme of ['light', 'dark']) {
      await approval.emulateMedia({ colorScheme: scheme });
      await approval.waitForTimeout(400);
      // The frame grows and shrinks with its panels, so crop a fixed band
      // around where the bar docks rather than the frame's current box.
      const { width, height } = approval.viewportSize();
      await approval.screenshot({
        path: resolve(process.env.OPENREADER_PLAYER_SCREENSHOTS, `${name}-${scheme}.png`),
        clip: { x: width / 2 - 340, y: height - 240, width: 680, height: 240 },
      });
    }
    await approval.emulateMedia({ colorScheme: null });
  };
  await shootPlayer('player');
  const details = articleControls.getByRole('button', { name: 'Playback details' });
  const detailPanel = articleControls.getByRole('region', { name: 'Playback details' });
  const reads = overviewReads;
  allArticleAudioGenerated = true;
  await details.press('Enter');
  await expect(detailPanel).toBeVisible();
  await expect(detailPanel).toContainText('alloy');
  await expect.poll(() => overviewReads).toBe(reads + 1);
  await expect(scrubber).toHaveAttribute('aria-valuetext', /of 0:24/);
  await shootPlayer('player-details');
  await details.press('Escape');
  await expect(detailPanel).toBeHidden();
  const speedButton = articleControls.getByRole('button', { name: 'Playback speed 1x' });
  await speedButton.press('Enter');
  const speedRange = articleControls.getByRole('slider', { name: 'Audio player speed' });
  await expect(speedRange).toBeVisible();
  await expect(speedRange).toHaveAttribute('max', '3');
  await shootPlayer('player-speed');
  await speedRange.press('ArrowRight');
  await expect(articleControls.getByRole('button', { name: 'Playback speed 1.1x' })).toBeVisible();
  await speedRange.press('ArrowLeft');
  await speedRange.press('Escape');
  await expect(speedRange).toBeHidden();
  await expect(speedButton).toBeFocused();
  holdVoicePause = true;

  await popup.setViewportSize({ width: 365, height: 465 });
  await expect(popup.getByRole('heading', { name: 'Voice & playback' })).toBeVisible();
  const providerPicker = popup.getByRole('combobox', { name: 'Provider', exact: true });
  const modelPicker = popup.getByRole('combobox', { name: 'Model', exact: true });
  const voicePicker = popup.getByRole('combobox', { name: 'Voice', exact: true });
  await expect(providerPicker).toHaveText('Main speech');
  await expect(modelPicker).toHaveText('Standard');
  await expect(voicePicker).toHaveText('alloy');
  assert.equal(voiceWrites, 0, 'showing defaults does not write');
  const applyVoice = popup.getByRole('button', { name: 'Apply to this article' });
  await expect(applyVoice).toBeDisabled();
  const voiceMenu = popup.getByRole('listbox');
  for (const [scheme, accent] of [['light', 'rgb(239, 68, 68)'], ['dark', 'rgb(248, 113, 113)']]) {
    await popup.emulateMedia({ colorScheme: scheme });
    await voicePicker.focus();
    await voicePicker.press('ArrowDown');
    const selected = voiceMenu.getByRole('option', { name: 'alloy', exact: true });
    await expect(selected).toHaveAttribute('aria-selected', 'true');
    await expect(selected.locator('svg')).toHaveCSS('color', accent);
    await expect(selected).toHaveCSS('font-weight', '500');
    await expect.poll(async () => {
      const box = await voiceMenu.boundingBox();
      return Boolean(box && box.x >= 0 && box.x + box.width <= 365 && box.y >= 0 && box.y + box.height <= 465);
    }).toBe(true);
    assert.equal(await voiceMenu.evaluate(menu => menu.scrollHeight > menu.clientHeight), true);
    if (process.env.OPENREADER_PICKER_SCREENSHOTS) {
      await popup.screenshot({ path: resolve(process.env.OPENREADER_PICKER_SCREENSHOTS, 'listen-' + scheme + '.png') });
    }
    await voiceMenu.press('Escape');
    await expect(voiceMenu).toBeHidden();
    await expect(voicePicker).toBeFocused();
  }
  await providerPicker.click();
  await popup.getByRole('option', { name: 'Another speech provider', exact: true }).click();
  await expect(voiceMenu).toHaveCount(0);
  await modelPicker.focus();
  await modelPicker.press('ArrowDown');
  // The open list focuses the selected option before it takes keys.
  await expect(voiceMenu.getByRole('option', { name: 'Model A', exact: true })).toBeFocused();
  await popup.keyboard.press('End');
  await expect(voiceMenu.getByRole('option', { name: 'Model B', exact: true })).toBeFocused();
  await popup.keyboard.press('Enter');
  await expect(modelPicker).toHaveText('Model B');
  await expect(voicePicker).toHaveText('voice-b');
  const modelSpeed = popup.getByRole('slider', { name: 'Model speed' });
  await expect(modelSpeed).toHaveValue('1.5');
  await modelSpeed.press('ArrowRight');
  await expect(modelSpeed).toHaveValue('1.6');
  assert.equal(voiceWrites, 0, 'draft edits do not write');
  await applyVoice.click();
  await expect(popup.getByText('Voice saved for this article.')).toBeVisible();
  assert.deepEqual(articleVoice, { provider: 'second', model: 'model-b', voice: 'voice-b' });
  assert.equal(articleModelSpeed, 1.6);
  await modelPicker.click();
  await voiceMenu.getByRole('option', { name: 'Model A', exact: true }).click();
  await expect(modelSpeed).toHaveValue('1.5');
  await expect(voiceMenu).toHaveCount(0);
  await modelPicker.click();
  await voiceMenu.getByRole('option', { name: 'Model B', exact: true }).click();
  await expect(modelSpeed).toHaveValue('1.6');
  await expect.poll(() => Boolean(releaseVoicePause)).toBe(true);
  await popup.getByRole('button', { name: 'Reset to default' }).click();
  await expect(voicePicker).toHaveText('alloy');
  assert.equal(articleVoice, null);
  assert.equal(articleModelSpeed, accountModelSpeed);
  assert.equal(voiceWrites, 2);
  releaseVoicePause();
  await expect(articleControls.locator('#status-label')).toHaveText('alloy');
  assert.equal(articleSessions, 2, 'the latest voice change resumes once with the original play intent');
  await approval.bringToFront();
  await articleControls.getByRole('button', { name: 'Pause', exact: true }).press('Enter');
  await expect(articleControls.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  const back = articleControls.getByRole('button', { name: 'Skip backward', exact: true });
  const next = articleControls.getByRole('button', { name: 'Skip forward', exact: true });
  // CI may spend longer in the voice menus, so playback can reach the
  // second segment before we pause. Start the skip journey at a known row.
  if (await back.isEnabled()) await back.press('Enter');
  await expect(back).toBeDisabled();
  await next.focus();
  await next.press('Enter');
  await expect(articleControls.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  await expect(next).toBeDisabled();
  await expect.poll(async () => {
    const { segment, word } = await highlightLayers();
    return { segment, word };
  }).toEqual({ segment: articleParagraphs[1], word: '' });
  await articleControls.getByRole('button', { name: 'Play', exact: true }).press('Enter');
  await expect.poll(async () => {
    const { segment, word } = await highlightLayers();
    return { segment, word };
  }).toEqual({ segment: articleParagraphs[1], word: 'After' });
  await back.focus();
  await back.press('Enter');
  await expect.poll(async () => (await highlightLayers()).segment).toBe(articleParagraphs[0]);
  await articleControls.getByRole('button', { name: 'Pause', exact: true }).press('Enter');
  await scrubber.evaluate(input => {
    input.value = '18.25';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await scrubber.press('Enter');
  await expect(scrubber).toHaveAttribute('aria-valuetext', '0:18 of 0:24');
  await expect(articleControls.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  await articleControls.getByRole('button', { name: 'Play', exact: true }).press('Enter');
  await expect.poll(async () => (await highlightLayers()).word).toBe('that');
  assert.equal(articleSessions, 2, 'scrubbing and skipping use the same worker session');
  await articleControls.getByRole('button', { name: 'Close player' }).press('Enter');
  await expect(approval.locator('iframe[title="OpenReader on-page player"]')).toHaveCount(0);
  await expect.poll(async () => {
    const { segment, word } = await highlightLayers();
    return { segment, word };
  }).toEqual({ segment: '', word: '' });

  console.log('Installed Chromium: sign in, capture, save to folder, open reader, opt in to controls, play/pause, jump, PDF upload event-driven import resume, and document voice apply/reset with shared light/dark pickers passed.');
  // Self-hosted maintenance can prune a previously approved client after it is
  // disconnected. A new local connection must not stay stuck on that ID.
  await popup.getByRole('button', { name: 'Settings' }).click();
  await popup.getByRole('button', { name: 'Sign out here' }).click();
  registeredClients.delete('browser-fixture-2');
  const reconnect = await openSignIn('Connect');
  await reconnect.getByRole('button', { name: 'Approve fixture' }).click();
  await expect(popup.getByRole('heading', { name: 'Save to OpenReader' })).toBeVisible();
  assert.equal(registrations, 3, 'a fresh connection does not reuse a deleted registration');
} catch (error) {
  if (popup) console.error('Popup at failure:', (await popup.locator('body').innerText().catch(() => '')).slice(0, 1500));
  throw error;
} finally {
  releaseVoicePause?.();
  await context?.close();
  await new Promise(close => server.close(close));
  await rm(profile, { recursive: true, force: true });
}
