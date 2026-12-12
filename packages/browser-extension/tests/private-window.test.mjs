import assert from 'node:assert/strict';
import test from 'node:test';

test('the private-window fallback detects the active tab and never captures it', async t => {
  const previous = globalThis.browser;
  t.after(() => { globalThis.browser = previous; });
  const tab = { id: 7, incognito: true };
  globalThis.browser = {
    runtime: { id: 'test' },
    tabs: { async query() { return [tab]; } },
    storage: { local: { async get() { assert.fail('Private capture must not read saved drafts'); } } },
    scripting: { async executeScript() { assert.fail('Private capture must not inject a script'); } },
  };
  const { activeCapture, activePlaybackArticle, isPrivateWindow } = await import('../src/browser.js');
  assert.equal(await isPrivateWindow(), true);
  assert.deepEqual(await activeCapture(), {});
  assert.deepEqual(await activePlaybackArticle('https://reader.example.test'), {});
  tab.incognito = false;
  assert.equal(await isPrivateWindow(), false);
});
