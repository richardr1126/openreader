import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { articleMarkdown, createImport, extractPage } from '../src/capture-model.js';
import { browserAuthorization, browserAuthorizationResult, CALLBACK_PATH, connectionScopes, desktopApprovalDetails, desktopInstanceOrigin, desktopOpenUrl, hostPermission, instanceOrigin, instanceUrl, publicState, readerControls, tokenRecord } from '../src/api.js';

test('legacy OpenReader instances never get playback scopes on initial connect', () => {
  const saving = ['documents:read', 'documents:write', 'offline_access'];
  const all = [...saving, 'reader:read', 'reader:control', 'audio:generate'];
  assert.deepEqual(connectionScopes(false, false), saving);
  assert.deepEqual(connectionScopes(false, true), all);
  assert.deepEqual(connectionScopes(true, false), all);
});

test('captures article photos and captions but not controls or tracking pixels', () => {
  const prose = 'The lighthouse stood at the edge of the valley. We walked slowly while the sun went down. '.repeat(12);
  const { document } = parseHTML('<html><head><title>A real chapter</title></head><body><nav>Main menu<img src="/navigation-logo.png"></nav><article><h1>Chapter 1</h1><p>' +
    prose + '<a href="/next">Next</a></p><figure><picture><img src="/photo(a).png?v=1&amp;w=2" alt="The [coast]"></picture>' +
    '<figcaption>Looking north from the lighthouse.</figcaption></figure><p>' + prose +
    '</p><img width="1" height="1" src="/pixel.gif"><img src="data:image/png,PLACEHOLDER" data-src="/lazy.jpg" alt="Lazy photo">' +
    '<img src="blob:https://example.org/no-access"><img src="https://user:pass@example.org/private.jpg"><form>Not the story</form></article></body></html>');
  const result = extractPage(document, 'https://example.org/book', ' A selection ');
  assert.match(result.article, /lighthouse/);
  assert.match(result.article, /\[Next\]\(https:\/\/example.org\/next\)/);
  assert.ok(result.article.includes('![The \\[coast\\]](https://example.org/photo%28a%29.png?v=1&amp;w=2)'));
  assert.match(result.article, /Looking north from the lighthouse/);
  assert.ok(result.article.includes('![Lazy photo](https://example.org/lazy.jpg)'));
  assert.doesNotMatch(result.article, /Main menu|navigation-logo|pixel\.gif|PLACEHOLDER|blob:|private\.jpg|Not the story/);
  assert.equal(document.querySelector('figure img').getAttribute('src'), '/photo(a).png?v=1&w=2');
  assert.equal(extractPage(document, 'https://example.org/book', ' A selection ', false).article, '');
  assert.equal(result.selection, 'A selection');
});

test('uses the responsive image URL already chosen by the browser', () => {
  const prose = 'The lighthouse stood at the edge of the valley. '.repeat(22);
  const { document } = parseHTML('<html><body><article><p>' + prose +
    '</p><picture><source srcset="/fallback.webp"><img src="/fallback.jpg" alt="A view"></picture>' +
    '<p>' + prose + '</p></article></body></html>');
  Object.defineProperties(document.querySelector('img'), {
    currentSrc: { value: 'https://cdn.example.org/large.webp' },
    complete: { value: true }, naturalWidth: { value: 900 }, naturalHeight: { value: 600 },
  });
  const article = extractPage(document, 'https://example.org/book').article;
  assert.ok(article.includes('![A view](https://cdn.example.org/large.webp)'));
  assert.doesNotMatch(article, /fallback/);
});

test('article capture preserves only inert semantic ruby markup', () => {
  const article = articleMarkdown('<p>これは<ruby data-id="id"><span>身体</span><rt onclick="bad()">からだ</rt>'
    + '<script>bad()</script></ruby>です。</p>', 'https://example.org/book');
  assert.equal(article, 'これは<ruby>身体<rt>からだ</rt></ruby>です。');
});

test('article capture avoids raw Markdown emphasis delimiters at ruby edges', () => {
  assert.equal(articleMarkdown('<p>日本<strong><ruby>漢字<rt>かんじ</rt></ruby></strong>です。</p>', 'https://example.org/book'),
    '日本<ruby>漢字<rt>かんじ</rt></ruby>です。');
  assert.equal(articleMarkdown('<p>日本<strong><span><span><ruby>漢字<rt>かんじ</rt></ruby></span></span></strong>です。</p>', 'https://example.org/book'),
    '日本<ruby>漢字<rt>かんじ</rt></ruby>です。');
  assert.equal(articleMarkdown('<p>日本<strong>前<span> <ruby>漢字<rt>かんじ</rt></ruby><!-- ignore --></span></strong>です。</p>', 'https://example.org/book'),
    '日本前 <ruby>漢字<rt>かんじ</rt></ruby>です。');
  assert.equal(articleMarkdown('<p>日本<strong><span>前</span><span><ruby>漢字<rt>かんじ</rt></ruby></span><span>後</span></strong>です。</p>', 'https://example.org/book'),
    '日本**前<ruby>漢字<rt>かんじ</rt></ruby>後**です。');
});

test('text capture keeps provenance without asking the server to fetch it', () => {
  const result = createImport({ mode: 'article', text: 'This is a chapter.', name: 'A chapter.md', url: 'https://example.org/read(a)' });
  assert.deepEqual(result, { name: 'A chapter.md', folderId: null, source: {
    type: 'text', text: 'This is a chapter.\n\nSource: [Original page](https://example.org/read%28a%29)\n',
  } });
  assert.throws(() => createImport({ mode: 'article', text: 'é'.repeat(1024 * 1024 + 1) }), /2 MB/);
  assert.throws(() => createImport({ mode: 'link', url: 'javascript:alert(1)' }), /valid web link/);
  assert.equal(createImport({ mode: 'pdf', url: 'https://example.org/text.pdf' }).source.type, 'url');
});

test('instance authorization and navigation stay bound to the chosen origin', () => {
  assert.equal(instanceOrigin(' http://127.0.0.1:3003 '), 'http://127.0.0.1:3003');
  assert.equal(instanceOrigin('https://reader.example/'), 'https://reader.example');
  assert.throws(() => instanceOrigin('http://reader.example'));
  assert.throws(() => instanceOrigin('https://user@reader.example'));
  assert.throws(() => instanceUrl('//elsewhere.example/file', 'https://reader.example'));
  assert.throws(() => instanceUrl('javascript:alert(1)', 'https://reader.example'));
  assert.equal(hostPermission('http://localhost:3003'), 'http://localhost/*');
});

test('Desktop connection only accepts a local instance and its exact approval page', () => {
  const origin = 'http://127.0.0.1:51234';
  assert.equal(desktopInstanceOrigin(origin + '/api/mcp'), origin);
  assert.throws(() => desktopInstanceOrigin('https://reader.example/api/mcp'), /running on this computer/);
  assert.throws(() => desktopInstanceOrigin(origin + '/app'));
  const grant = { device_code: 'secret', user_code: 'ABCD', verification_uri_complete: origin + '/oauth/device?user_code=ABCD', expires_in: 800, interval: 8 };
  const pending = desktopApprovalDetails(grant, origin, true, 0);
  assert.equal(pending.verifyUrl, origin + '/oauth/device?user_code=ABCD&openreader_reader_controls=1');
  assert.equal(pending.expires, 600000);
  assert.equal(pending.next, 8000);
  assert.throws(() => desktopApprovalDetails({ ...grant, verification_uri_complete: 'https://elsewhere.example/oauth/device' }, origin));
  assert.throws(() => desktopApprovalDetails({ ...grant, verification_uri_complete: origin + '/signin' }, origin));
  const state = publicState({ origin, pending: { ...pending, kind: 'desktop' } });
  assert.deepEqual(state.pending, { kind: 'desktop', expires: 600000, retryAt: 8000 });
  assert.doesNotMatch(JSON.stringify(state), /secret|ABCD/);
});

test('Desktop links use only a known library page or a canonical document', () => {
  const origin = 'http://127.0.0.1:51234';
  const id = 'a'.repeat(64);
  assert.equal(desktopOpenUrl('/app', origin), 'openreader-desktop://open/library');
  assert.equal(desktopOpenUrl('/app/settings?section=connected-apps', origin), 'openreader-desktop://open/connections');
  assert.equal(desktopOpenUrl('/pdf/' + id, origin), 'openreader-desktop://open/pdf/' + id);
  assert.equal(desktopOpenUrl('/pdf/' + id + '?at=seg%3A4&page=8&next=/admin', origin),
    'openreader-desktop://open/pdf/' + id + '?at=seg%3A4&page=8');
  assert.equal(desktopOpenUrl('/pdf/' + id + '?at=' + 'x'.repeat(513) + '&page=0', origin),
    'openreader-desktop://open/pdf/' + id);
  assert.equal(desktopOpenUrl('/api/admin/users', origin), null);
  assert.equal(desktopOpenUrl('https://example.org/pdf/' + id, origin), null);
  assert.equal(desktopOpenUrl('/app', 'https://example.org'), null);
});

test('the popup never receives token material and disables remote controls for non-live state', () => {
  const token = tokenRecord({ access_token: 'secret', refresh_token: 'refresh', expires_in: 900, scope: 'documents:write' }, 0);
  const state = publicState({ origin: 'https://reader.example', token, pending: { deviceCode: 'secret', userCode: 'ABCD', expires: 5000 } });
  assert.equal(state.connected, true);
  assert.equal(state.readerEnabled, false);
  assert.doesNotMatch(JSON.stringify(state), /secret|refresh/);
  assert.equal(readerControls({ source: 'saved', open: 'reader', playback: 'playing' }, true), false);
  assert.equal(readerControls({ source: 'live', open: 'reader', playback: 'preparing' }, true), false);
  assert.equal(readerControls({ source: 'live', open: 'reader', playback: 'paused' }, true), true);
});

test('the official OAuth metadata lists the exact extension return route', async () => {
  const metadata = JSON.parse(await readFile(new URL('../../../public/oauth/browser-extension.json', import.meta.url), 'utf8'));
  assert.deepEqual(metadata.redirect_uris, [new URL(metadata.client_id).origin + CALLBACK_PATH]);
  assert.equal(CALLBACK_PATH, '/oauth/browser-extension-return');
});

test('browser sign-in uses PKCE and accepts only the exact callback and matching state', async () => {
  const origin = 'https://reader.example';
  const redirect = origin + CALLBACK_PATH;
  const pending = { kind: 'browser', ...await browserAuthorization({
    authorize: origin + '/api/auth/oauth2/authorize', resource: origin + '/api/v1',
  }, origin + '/oauth/client.json', redirect, ['documents:read']) };
  const url = new URL(pending.verifyUrl);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('state'), pending.state);
  assert.notEqual(url.searchParams.get('code_challenge'), pending.verifier);
  assert.ok(!JSON.stringify(publicState({ origin, pending })).includes(pending.verifier));
  const args = '?code=fixture&state=' + pending.state;
  assert.deepEqual(browserAuthorizationResult(pending, redirect + args), { code: 'fixture' });
  assert.deepEqual(browserAuthorizationResult(pending, redirect + '?error=access_denied&state=' + pending.state), { denied: true });
  for (const value of [redirect + '?code=fixture&state=wrong', redirect + args + '&state=wrong',
    redirect + args + '&code=duplicate', redirect + args + '#fragment',
    redirect + '/wrong' + args, redirect + '.html' + args, 'https://foreign.example/oauth/browser-extension-return' + args]) {
    assert.equal(browserAuthorizationResult(pending, value), null);
  }
});


test('refresh keeps unchanged scopes only when the response omits scope', () => {
  const previous = ['documents:read', 'documents:write'];
  const token = { access_token: 'refreshed', expires_in: 900 };
  assert.deepEqual(tokenRecord(token, 0, previous).scopes, previous);
  assert.deepEqual(tokenRecord({ ...token, scope: 'documents:read' }, 0, previous).scopes, ['documents:read']);
  assert.deepEqual(tokenRecord({ ...token, scope: '' }, 0, previous).scopes, []);
});
