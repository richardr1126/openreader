import { subscribeOperationEvents } from '../../../src/lib/client/api/operation-events';
import { WORD_HIGHLIGHT_LEAD_SEC, mergePlaybackGrid, normalizePlaybackGrid, projectPlaybackGridAtTime } from '../../../src/lib/client/tts/playback-grid';
import { createCoalescedPlaybackRefresh, createPlaybackOperationSubscription } from '../../../src/lib/client/tts/playback-refresh';
import { TTS_PLAYBACK_CURSOR_HEARTBEAT_MS } from '../../../src/types/tts';
import { mountArticlePlayerIcons } from './article-player-icons.jsx';
import './article-player-frame.css';

const browser = globalThis.browser ?? globalThis.chrome;
const audio = new Audio();
const listen = document.querySelector('#listen');
const status = document.querySelector('[role="status"]');
const statusLabel = document.querySelector('#status-label');
const statusDetail = document.querySelector('#status-detail');
const jump = document.querySelector('#jump');
const reader = document.querySelector('#reader');
mountArticlePlayerIcons();
const launch = window.location.hash.slice(1);
let grant, session, mapping, grid, anchorSec, ordinal;
let stopped = false, wantsPlay = false, buffering = false, playbackAttempt = 0, displayed = '', raf;
let writes = Promise.resolve(), heartbeat, stopPreparing;
function announce(label, detail = '') {
  if (statusLabel.textContent !== label) statusLabel.textContent = label;
  if (statusDetail.textContent !== detail) statusDetail.textContent = detail;
  if (status.title !== (detail || label)) status.title = detail || label;
}

async function request(intent, payload = {}) {
  const result = await browser.runtime.sendMessage({ action: 'articleFrame', id: grant, launch, intent, ...payload });
  if (!result?.value || result.error) throw new Error(result?.error?.message ?? 'This article player was disconnected.');
  return result.value;
}

const refresh = createCoalescedPlaybackRefresh(async () => {
  if (!grid || !Number.isSafeInteger(ordinal)) return;
  const value = await request('timeline', { minOrdinal: ordinal });
  if (stopped || value.sessionId !== session?.sessionId) return;
  grid = mergePlaybackGrid(grid, normalizePlaybackGrid(value));
  const segment = grid.segments.find(row => row.ordinal === ordinal);
  if (audio.error && segment?.audioState === 'ready' && wantsPlay) reopenAt(segment);
}, { minIntervalMs: 250 });

const events = createPlaybackOperationSubscription({
  subscribe: (operationId, onSnapshot, onError) => subscribeOperationEvents(
    () => request('eventTicket', { operationId }), { operationId, onSnapshot: (_, snapshot) => onSnapshot(snapshot), onError },
  ),
  onSnapshot: () => refresh.request(),
  onError: () => refresh.request(),
});

function cursor(playbackActive) {
  if (!session) return Promise.resolve();
  const write = writes.then(async () => {
    if (stopped && playbackActive !== false) return;
    const result = await request('cursor', { cursor: {
      sessionInstanceId: session.sessionInstanceId, ordinal,
      ...(playbackActive === undefined ? {} : { playbackActive }),
    } });
    if (!stopped && wantsPlay) events.update(result.workerOpId);
  });
  writes = write.catch(() => {});
  return write;
}

function draw() {
  if (!wantsPlay || audio.paused || stopped || !grid) return;
  const hit = projectPlaybackGridAtTime(grid, anchorSec + audio.currentTime, { wordLeadSec: WORD_HIGHLIGHT_LEAD_SEC });
  if (hit.segment) {
    const changed = ordinal !== hit.segment.ordinal;
    ordinal = hit.segment.ordinal;
    if (ordinal > mapping.lastOrdinal) { void pause('Finished'); return; }
    if (changed) void cursor().catch(() => {});
    const word = hit.wordIndex == null ? null : hit.segment.alignment?.words?.[hit.wordIndex];
    const found = word && Number.isInteger(word.charStart) && Number.isInteger(word.charEnd)
      ? { ordinal, start: word.charStart, end: word.charEnd } : null;
    const key = JSON.stringify(found);
    if (key !== displayed) {
      displayed = key;
      void request('word', { word: found }).then(result => { jump.disabled = !result.matched; }).catch(() => {});
    }
    if (!buffering) announce(hit.segment.alignment ? 'Playing' : 'Loading highlights…');
  }
  raf = requestAnimationFrame(draw);
}

async function prepare() {
  const plan = await request('prepare');
  if (stopped) return;
  if (plan.status === 'pending') {
    stopPreparing = subscribeOperationEvents(async () => plan.eventTicket, {
      operationId: plan.operationId,
      onSnapshot: (_, snapshot) => {
        if (snapshot.status === 'succeeded') void prepare().catch(failed);
        if (snapshot.status === 'failed') failed(new Error('OpenReader couldn’t prepare this document.'));
      },
      onError: failed,
    });
    return;
  }
  mapping = await request('map', { segments: plan.segments });
  if (!mapping.covered || mapping.firstOrdinal == null) {
    reader.hidden = false;
    throw new Error('This page doesn’t match the saved reading plan. Open it in OpenReader to listen.');
  }
  ordinal = mapping.firstOrdinal;
  session = await request('session', { start: { planId: plan.planId, planSignature: plan.planSignature, ordinal } });
  grid = normalizePlaybackGrid(await request('timeline'));
  const row = grid.segments.find(segment => segment.ordinal === ordinal);
  if (!row) throw new Error('The reading position is missing from the playback timeline.');
  setMediaSource(row);
  listen.disabled = false;
  play();
}

function setMediaSource(row) {
  const url = new URL(session.audioUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || local && url.protocol === 'http:') || url.username || url.password
      || url.pathname !== '/v1/tts-playback/sessions/' + encodeURIComponent(session.sessionId) + '/audio') {
    throw new Error('OpenReader returned an invalid audio destination.');
  }
  anchorSec = row.startMs / 1000;
  url.searchParams.set('fromOrdinal', String(row.ordinal));
  audio.src = url.href;
}

function reopenAt(row) {
  setMediaSource(row);
  void audio.play().catch(failed);
}

async function pause(message = 'Paused', detail = '') {
  wantsPlay = false;
  ++playbackAttempt;
  buffering = false;
  audio.pause();
  clearInterval(heartbeat);
  cancelAnimationFrame(raf);
  listen.dataset.playing = 'false';
  listen.setAttribute('aria-label', 'Play');
  listen.title = 'Play';
  announce(message, detail);
  await cursor(false).catch(() => {});
}

function failed(error) {
  if (stopped) return;
  if (grant) reader.hidden = false;
  void pause('Can’t play here', error?.message ?? 'Playback couldn’t continue.');
}

function play() {
  const attempt = ++playbackAttempt;
  wantsPlay = true;
  buffering = true;
  listen.dataset.playing = 'true';
  listen.setAttribute('aria-label', 'Pause');
  listen.title = 'Pause';
  reader.hidden = true;
  announce('Preparing audio…');
  // Preserve user activation for Safari. Cursor activation gets queued in the
  // same turn; the worker's existing progressive source waits for its bytes.
  void cursor(true).catch(failed);
  const playback = audio.play();
  void playback.catch(error => {
    if (attempt !== playbackAttempt || !wantsPlay || stopped) return;
    if (error.name === 'NotAllowedError') void pause('Press Play');
    else if (!audio.error) failed(error);
  });
  clearInterval(heartbeat);
  heartbeat = setInterval(() => {
    if (wantsPlay) void cursor().catch(failed);
  }, TTS_PLAYBACK_CURSOR_HEARTBEAT_MS);
}

async function stop() {
  if (stopped) return;
  stopped = true;
  stopPreparing?.();
  refresh.stop();
  events.stop();
  wantsPlay = false;
  clearInterval(heartbeat);
  cancelAnimationFrame(raf);
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
}

audio.addEventListener('playing', () => { buffering = false; cancelAnimationFrame(raf); draw(); });
audio.addEventListener('ended', () => { void pause('Finished'); });
audio.addEventListener('waiting', () => { if (wantsPlay) { buffering = true; announce('Buffering audio…'); } });
audio.addEventListener('error', () => { if (wantsPlay) refresh.request(); });
listen.addEventListener('click', () => { if (wantsPlay) void pause(); else play(); });
jump.addEventListener('click', () => { void request('jump').catch(() => {}); });
reader.addEventListener('click', () => { void request('openReader').catch(failed); });
document.querySelector('#speed').addEventListener('change', event => { audio.playbackRate = Number(event.target.value); });
document.querySelector('#close').addEventListener('click', () => {
  const last = session && { sessionInstanceId: session.sessionInstanceId, ordinal };
  stopped = true;
  wantsPlay = false;
  try {
    clearInterval(heartbeat);
    cancelAnimationFrame(raf);
    audio.pause();
    stopPreparing?.();
    refresh.stop();
    events.stop();
    audio.removeAttribute('src');
    audio.load();
  } finally {
    // Even if media teardown fails, immediately dismiss the control and clear
    // highlighting. The background settles the worker cursor after dismissal.
    void request('close', { cursor: last }).catch(() => {});
  }
});
window.addEventListener('pagehide', () => { void stop(); }, { once: true });
if (window.parent !== window && /^[a-f0-9-]{36}$/.test(launch)) {
  void (async () => {
    const connected = await request('connect');
    if (stopped) return;
    grant = connected.id;
    await prepare();
  })().catch(failed);
}
