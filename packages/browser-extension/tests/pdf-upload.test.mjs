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
