// The released baseline bundle is not edited or re-signed. Point its updater
// at an ephemeral loopback feed via its opt-in local test inspector.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.platform, 'darwin');
const root = path.join(process.env.RUNNER_TEMP, 'desktop-next-update-rehearsal');
assert.equal(process.argv[2], root);
const installed = path.join(root, 'OpenReader Desktop.app');
const data = path.join(homedir(), 'Library/Application Support/OpenReader');
assert.ok(!existsSync(data), 'The rehearsal needs a fresh runner account.');
function plist(key) {
  return execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :' + key, path.join(installed, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
}
assert.equal(plist('CFBundleShortVersionString'), '5.7.0');
const appId = plist('CFBundleIdentifier');

const feedName = 'latest-desktop-mac.yml';
const config = readFileSync(path.join(installed, 'Contents/Resources/app-update.yml'), 'utf8');
assert.match(config, /^channel: latest-desktop$/m);
const archive = 'OpenReader-Desktop-5.7.1-arm64.zip';
let requestedZIP = false;
const feed = createServer((req, res) => {
  const name = req.url.split('?')[0].slice(1);
  if (![feedName, archive].includes(name)) { res.writeHead(404).end(); return; }
  const file = path.join(root, 'feed', name);
  if (name === archive && req.method === 'GET') requestedZIP = true;
  res.setHeader('Content-Length', statSync(file).size);
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(file).pipe(res);
});
await new Promise((resolve, reject) => { feed.once('error', reject); feed.listen(0, '127.0.0.1', resolve); });

async function poll(fn, label, timeout = 120_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const answer = await fn(); if (answer) return answer; } catch (error) { last = error; }
    await delay(400);
  }
  throw new Error(label + ' timed out' + (last ? ': ' + last.message : ''));
}
const inspector = 'http://127.0.0.1:9233/json/list';
const child = spawn(path.join(installed, 'Contents/MacOS', plist('CFBundleExecutable')), ['--inspect=127.0.0.1:9233'], { stdio: 'inherit' });
let socket;
try {
  const endpoint = await poll(async () => {
    const [target] = await (await fetch(inspector, { signal: AbortSignal.timeout(1500) })).json();
    return target?.webSocketDebuggerUrl;
  }, 'Local app inspector');
  socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let seq = 0;
  function evaluate(source) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { socket.removeEventListener('message', listener); reject(new Error('Local fixture command timed out')); }, 30_000);
      function listener(event) {
        const msg = JSON.parse(event.data);
        if (msg.id !== id) return;
        clearTimeout(timeout);
        socket.removeEventListener('message', listener);
        if (msg.error || msg.result.exceptionDetails) {
          reject(new Error(msg.result?.exceptionDetails?.exception?.description ?? msg.error?.message ?? 'Fixture command failed'));
        } else resolve(msg.result.result.value);
      }
      socket.addEventListener('message', listener);
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: source, awaitPromise: true, returnByValue: true } }));
    });
  }
  const requireApp = "process.getBuiltinModule('node:module').createRequire(process.resourcesPath + '/app.asar/package.json')";
  await evaluate(`globalThis.FixtureRequire = ${requireApp}; true`);
  await poll(() => evaluate(`FixtureRequire('electron').BrowserWindow.getAllWindows().some(w => /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/app/.test(w.webContents.getURL()))`), 'Baseline library');
  const renderer = (code) => `FixtureRequire('electron').BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(code)})`;
  const doc = await evaluate(renderer(`(async () => {
    const res = await fetch('/api/v1/documents', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
      name:'Next update fixture.txt', source:{type:'text',text:'One harmless test document'}
    })});
    if (!res.ok) throw Error('Fixture document: HTTP '+res.status);
    return (await res.json()).id;
  })()`));
  assert.match(doc, /^[a-f0-9]{64}$/);
  const oldPort = await evaluate(renderer('location.port'));
  const runtimeLog = path.join(await evaluate("FixtureRequire('electron').app.getPath('logs')"), 'runtime.log');
  const oldLength = statSync(runtimeLog).size;
  await evaluate(`var fixtureUpdater = FixtureRequire('electron-updater').autoUpdater;
    fixtureUpdater.setFeedURL({provider:'generic',url:'http://127.0.0.1:${feed.address().port}',channel:'latest-desktop'});
    fixtureUpdater.disableDifferentialDownload = true; true`);
  const check = await evaluate(renderer('window.openreaderDesktop.checkForUpdates()'));
  assert.ok(['available','ready'].includes(check?.status), JSON.stringify(check));
  assert.equal(check.version, '5.7.1');
  await poll(async () => (await evaluate(renderer('window.openreaderDesktop.getUpdates()')))?.state?.status === 'ready', 'Signed native update download', 240_000);
  assert.ok(requestedZIP);
  // Electron waits for an attached inspector before exiting. Give the
  // fixture time to disconnect, then use the unmodified preload action.
  await evaluate(`setTimeout(() => { void ${renderer('void window.openreaderDesktop.installUpdate(); true')}.catch(() => {}); }, 750); true`);
  const disconnected = new Promise(resolve => socket.addEventListener('close', resolve, { once: true }));
  socket.close();
  await Promise.race([disconnected, delay(700)]);
  socket = undefined;
  await poll(() => plist('CFBundleShortVersionString') === '5.7.1', 'In-place native installation');
  assert.equal(plist('CFBundleIdentifier'), appId);
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', installed]);
  const port = await poll(async () => {
    const thisLaunch = readFileSync(runtimeLog).subarray(oldLength).toString('utf8');
    const port = /Local:\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(thisLaunch)?.[1];
    // The new app should reuse the existing origin so pairings survive. The
    // original Electron process must have exited, and this log is only new
    // bytes appended after the installation request.
    if (!port || (child.exitCode === null && child.signalCode === null)) return false;
    assert.equal(port, oldPort, 'the relaunch must preserve the library origin');
    return (await fetch('http://127.0.0.1:' + port + '/api/auth/ok', { signal: AbortSignal.timeout(1500) })).ok ? port : false;
  }, 'Automatic relaunch into the existing profile');
  assert.ok(port);
  const id = execFileSync('/usr/bin/sqlite3', ['-readonly', path.join(data, 'docstore/sqlite3.db'),
    "SELECT id FROM documents WHERE name='Next update fixture.txt';"], { encoding: 'utf8' }).trim();
  assert.equal(id, doc);
  console.log('PASS: exact signed 5.7.0 downloaded 5.7.1 from the private feed, installed it in place, relaunched, and retained the fixture document.');
} finally {
  socket?.close();
  feed.closeAllConnections();
  feed.close();
  if (child.exitCode === null) child.kill();
}
