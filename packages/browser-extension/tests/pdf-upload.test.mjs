import assert from 'node:assert/strict';
import test from 'node:test';

test('a presigned PDF upload waits for storage permission and resumes the same receipt', async t => {
  const session = { origin: 'https://reader.example.test', accountId: 'account', connectionId: 'connection', connected: true };
  const address = 'https://storage.example.test/pdf?signature=test-signature';
  const calls = [];
  let granted = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push('transfer');
    assert.equal(url, address);
    assert.equal(options.headers['x-amz-server-side-encryption'], 'AES256');
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.redirect, 'error');
    return new Response(null, { status: 200 });
  });
  globalThis.browser = {
    runtime: { id: 'test', async sendMessage({ action }) {
      calls.push(action);
      return { value: action === 'status' ? session : { id: 'prepared', url: address,
        headers: { 'Content-Type': 'application/pdf', 'x-amz-server-side-encryption': 'AES256' } } };
    } },
    permissions: {
      contains: async () => granted,
      async request({ origins }) {
        assert.deepEqual(origins, ['https://storage.example.test/*']);
        granted = true;
        return true;
      },
    },
  };
  t.after(() => { delete globalThis.browser; });
  const { uploadPdf } = await import('../src/browser.js');
  const file = new File(['sample'], 'test.pdf', { type: 'application/pdf' });
  let prompt;
  await assert.rejects(uploadPdf(session, file, 'test'), error => {
    prompt = error;
    return error.uploadHost === 'storage.example.test';
  });
  assert.deepEqual(calls, ['preparePdf']);
  assert.equal(await prompt.authorizeUpload(), true);
  assert.equal(await prompt.resumeUpload(), 'prepared');
  assert.deepEqual(calls, ['preparePdf', 'status', 'transfer']);
});

test('PDF resume accepts discovery on the same connection and renews an expired upload', async t => {
  const original = { origin: 'https://reader.example.test', accountId: null, connectionId: 'connection', connected: true };
  let current = { ...original, accountId: 'discovered' };
  let prepared = 0;
  const domain = 'https://storage.example.test';
  let granted = false;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, domain + '/upload/2');
    return new Response(null, { status: 200 });
  });
  globalThis.browser = {
    runtime: { id: 'test', async sendMessage(message) {
      if (message.action === 'status') return { value: current };
      assert.equal(message.action, 'preparePdf');
      prepared++;
      assert.equal(message.accountId, prepared === 1 ? null : 'discovered');
      return { value: { id: String(prepared), url: domain + '/upload/' + prepared,
        expiresAt: Date.now() + (prepared === 1 ? -100 : 60000), headers: {} } };
    } },
    permissions: {
      contains: async () => granted,
      request: async () => (granted = true),
    },
  };
  t.after(() => { delete globalThis.browser; });
  const { uploadPdf } = await import('../src/browser.js?renewal');
  const file = new File(['sample'], 'test.pdf');
  let prompt;
  await assert.rejects(uploadPdf(original, file, 'test'), error => Boolean(prompt = error));
  assert.equal(await prompt.authorizeUpload(), true);
  const discovered = current;
  current = { ...discovered, connectionId: 'changed' };
  await assert.rejects(prompt.resumeUpload(), /The active connection changed/);
  current = discovered;
  assert.equal(await prompt.resumeUpload(), '2');
  assert.equal(prepared, 2);
});

test('only a matching connection may refine a previously unknown account', async () => {
  const { sameConnection } = await import('../src/api.js');
  const state = { origin: 'https://reader.example.test', accountId: 'current', connectionId: 'id' };
  assert.equal(sameConnection(state, { ...state, accountId: null }), true);
  assert.equal(sameConnection(state, { ...state, accountId: 'another' }), false);
  assert.equal(sameConnection(state, { ...state, accountId: null, connectionId: null }), false);
  assert.equal(sameConnection(state, { ...state, origin: 'https://other.example.test' }), false);
});
