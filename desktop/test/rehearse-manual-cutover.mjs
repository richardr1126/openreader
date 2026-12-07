// Run only on a fresh GitHub-hosted Desktop runner. The workflow stops the
// old app, replaces it using the actual installer, then starts the new app.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const [phase, executable, ...args] = process.argv.slice(2);
assert.ok(['seed', 'verify'].includes(phase));
const sandbox = path.resolve(process.env.RUNNER_TEMP, 'desktop-cutover');
assert.ok(path.resolve(executable).startsWith(sandbox + path.sep));
const receiptFile = path.join(sandbox, 'fixture.json');
const appData = process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support')
  : process.platform === 'win32' ? process.env.APPDATA : (process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'));
const profile = path.join(appData, 'OpenReader');
const docName = 'Manual upgrade fixture.txt';
const bookmark = 'Cutover test bookmark';
const bookmarkId = '2483230e-f189-4daf-a31e-f74a8d7d2db9';
const segmentKey = 'cutover-fixture';
const expectedProgress = 0.375;
if (phase === 'seed') assert.ok(!existsSync(profile), 'A fresh runner profile is required.');
else assert.ok(existsSync(receiptFile) && existsSync(profile), 'The same fixture library is required.');

const port = 9244;
const child = spawn(executable, [`--inspect=127.0.0.1:${port}`, ...args], { stdio: 'inherit' });
const exited = new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
async function until(fn, label, max = 120_000) {
  const deadline = Date.now() + max;
  let last;
  while (Date.now() < deadline) {
    try { const result = await fn(); if (result) return result; } catch (error) { last = error; }
    await delay(350);
  }
  throw Error(label + ' timed out' + (last ? ': ' + last.message : ''));
}
let socket;
try {
  const endpoint = await until(async () => {
    const [target] = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1400) })).json();
    return target?.webSocketDebuggerUrl;
  }, 'Local opt-in inspector');
  socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let seq = 0;
  const evaluate = (expression) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timeout = setTimeout(() => { socket.removeEventListener('message', receive); reject(Error('Local app test timed out')); }, 20_000);
    function receive(event) {
      const msg = JSON.parse(event.data);
      if (msg.id !== id) return;
      clearTimeout(timeout);
      socket.removeEventListener('message', receive);
      if (msg.error || msg.result.exceptionDetails) reject(Error(msg.error?.message ?? msg.result?.exceptionDetails?.exception?.description));
      else resolve(msg.result.result.value);
    }
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  await evaluate("globalThis.fixtureRequire = process.getBuiltinModule('node:module').createRequire(process.resourcesPath + '/app.asar/package.json'); true");
  await until(() => evaluate("fixtureRequire('electron').BrowserWindow.getAllWindows().some(w => /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/app/.test(w.webContents.getURL()))"), 'Packaged library window');
  const renderer = expression => evaluate(`fixtureRequire('electron').BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(expression)})`);
  const app = await evaluate("({version:fixtureRequire('electron').app.getVersion(), profile:fixtureRequire('electron').app.getPath('userData')})");
  assert.equal(path.resolve(app.profile), path.resolve(profile));
  assert.equal(app.version, phase === 'seed' ? '5.6.1' : '5.7.0');
  const api = (url, body) => renderer(`(async () => {
      const res = await fetch(${JSON.stringify(url)}, ${body ? JSON.stringify({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}) : '{}'});
      if (!res.ok) throw Error('Fixture API '+res.status);
      return res.json();
    })()`);

  let id;
  if (phase === 'seed') {
    ({ id } = await api('/api/v1/documents', { name: docName, source: { type: 'text', text: 'A disposable document created before the identity change.' } }));
    assert.match(id, /^[a-f0-9]{64}$/);
  } else {
    ({ id } = JSON.parse(readFileSync(receiptFile, 'utf8')));
    const prefix = '/api/v1/documents/' + encodeURIComponent(id);
    const document = await api(prefix);
    assert.equal(document.name ?? document.document?.name, docName);
    const { progress } = await api(prefix + '/progress');
    assert.equal(progress.segmentKey, segmentKey);
    assert.equal(progress.progress, expectedProgress);
    const { data } = await api(prefix + '/bookmarks');
    assert.ok(data.some(mark => mark.id === bookmarkId && mark.label === bookmark));
    assert.equal(await renderer('Boolean(window.openreaderDesktop)'), true);
  }

  // Test instruments must disconnect before the exact app can shut down.
  await evaluate("setTimeout(() => fixtureRequire('electron').app.quit(), 750); true");
  const disconnected = new Promise(resolve => socket.addEventListener('close', resolve, { once: true }));
  socket.close();
  await Promise.race([disconnected, delay(700)]);
  socket = undefined;
  let quitTimeout;
  try {
    await Promise.race([exited, new Promise((_, reject) => {
      quitTimeout = setTimeout(() => reject(Error('The fixture application did not quit')), 35_000);
    })]);
  } finally {
    clearTimeout(quitTimeout);
  }

  if (phase === 'seed') {
    // The old build has saved marks and progress in SQLite but did not yet
    // expose their public v1 routes. Seed its actual schema after clean quit.
    // This database is restricted to the disposable hosted runner's fixture.
    const db = new DatabaseSync(path.join(profile, 'docstore', 'sqlite3.db'));
    try {
      const { user_id: user } = db.prepare('SELECT user_id FROM documents WHERE id=?').get(id);
      const now = Date.now();
      db.prepare('INSERT INTO user_document_progress (user_id, document_id, segment_key, segment_ordinal, progress, client_updated_at_ms, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)').run(user, id, segmentKey, expectedProgress, now, now, now);
      db.prepare('INSERT INTO user_document_bookmarks (id, user_id, document_id, segment_key, segment_ordinal, label, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)').run(bookmarkId, user, id, segmentKey, bookmark, now, now);
    } finally { db.close(); }
    writeFileSync(receiptFile, JSON.stringify({ id }), { flag: 'wx' });
  }
  console.log(phase === 'seed' ? 'Created a document, bookmark and saved position using the 5.6.1 library.' :
    'PASS: the actual 5.7.0 app opened the original library, document, bookmark and saved position after manual install.');
} finally {
  socket?.close();
  if (child.exitCode === null) child.kill();
}
