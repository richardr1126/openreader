// Install the exact archive in an isolated Firefox profile. An XPI must pass
// Firefox's normal signature check; only unsigned CI ZIPs install temporarily.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const archive = process.argv[2];
if (!archive || !/\.(zip|xpi)$/.test(archive)) throw new Error('Pass the Firefox ZIP or signed XPI.');
const addonId = 'browser-extension@openreader.richardr.dev';
const uuid = randomUUID();
const binary = process.env.FIREFOX_BINARY;
const driverBinary = process.env.GECKODRIVER
  || (process.env.GECKOWEBDRIVER && join(process.env.GECKOWEBDRIVER, 'geckodriver'))
  || 'geckodriver';
const driver = spawn(driverBinary, ['--host', '127.0.0.1', '--port', '0', '--allow-system-access'], {
  env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const exited = once(driver, 'close');
// A spawn failure is also handled by the listening promise below.
exited.catch(() => {});
const output = createInterface({ input: driver.stdout });
let origin;
let session;

async function request(path, method, body) {
  const response = await fetch(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  });
  const { value } = await response.json();
  if (!response.ok) throw new Error(method + ' ' + path + ': ' + value?.message);
  return value;
}

try {
  const port = await new Promise((confirm, reject) => {
    const timeout = setTimeout(() => reject(new Error('GeckoDriver did not listen')), 10_000);
    const finish = (callback, result) => {
      clearTimeout(timeout);
      callback(result);
    };
    driver.once('error', error => finish(reject, error));
    driver.once('exit', code => finish(reject, new Error('GeckoDriver stopped: ' + code)));
    output.on('line', line => {
      const match = /Listening on 127\.0\.0\.1:(\d+)/.exec(line);
      if (match) finish(confirm, Number(match[1]));
    });
  });
  origin = 'http://127.0.0.1:' + port;
  const { sessionId, capabilities } = await request('/session', 'POST', { capabilities: { alwaysMatch: {
    browserName: 'firefox',
    'moz:firefoxOptions': {
      ...(binary && { binary }),
      args: ['-headless'],
      prefs: { 'extensions.webextensions.uuids': JSON.stringify({ [addonId]: uuid }) },
    },
  } } });
  session = '/session/' + sessionId;
  assert.equal(await request(session + '/moz/addon/install', 'POST', {
    path: resolve(archive), temporary: archive.endsWith('.zip'),
  }), addonId);
  // Firefox blocks moz-extension: navigation from a normal web page. Open
  // the popup document from browser chrome, then test in page context.
  await request(session + '/moz/context', 'POST', { context: 'chrome' });
  const popup = 'moz-extension://' + uuid + '/index.html';
  await request(session + '/execute/sync', 'POST', {
    script: `gBrowser.selectedBrowser.loadURI(Services.io.newURI(arguments[0]), {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });`,
    args: [popup],
  });
  let loaded = false;
  for (const deadline = Date.now() + 10_000; !loaded && Date.now() < deadline; ) {
    loaded = await request(session + '/execute/sync', 'POST', {
      script: `const target = gBrowser.selectedBrowser;
        return target.currentURI.spec === arguments[0] && !target.webProgress.isLoadingDocument;`,
      args: [popup],
    });
    if (!loaded) await delay(100);
  }
  assert.ok(loaded, 'Firefox did not load the extension popup');
  await request(session + '/moz/context', 'POST', { context: 'content' });
  const result = await request(session + '/execute/async', 'POST', {
    script: `const done = arguments[0];
      browser.runtime.sendMessage({ action: 'status' }).then(
        async status => done({ status, title: document.title, manifest: browser.runtime.getManifest(),
          privateAccess: await browser.extension.isAllowedIncognitoAccess() }),
        error => done({ error: String(error) })
      );`,
    args: [],
  });
  assert.equal(result.error, undefined);
  assert.equal(result.title, 'OpenReader');
  assert.equal(result.manifest.browser_specific_settings.gecko.id, addonId);
  assert.equal(result.manifest.incognito, 'not_allowed');
  assert.equal(result.privateAccess, false);
  assert.deepEqual(result.manifest.background.scripts.map(src => new URL(src, popup).pathname), ['/background.js']);
  assert.equal(result.status.value.connected, false);
  console.log('Firefox ' + capabilities.browserVersion + ': archive installed and popup reached its background script.');
} finally {
  if (session) await request(session, 'DELETE').catch(() => {});
  if (driver.pid && driver.exitCode === null && driver.signalCode === null) driver.kill();
  output.close();
  await Promise.race([exited.catch(() => {}), delay(2_000, undefined, { ref: false })]);
}
