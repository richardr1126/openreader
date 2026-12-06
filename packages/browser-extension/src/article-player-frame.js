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
const follow = document.querySelector('#follow');
const returnButton = document.querySelector('#return');
const reader = document.querySelector('#reader');
mountArticlePlayerIcons();
const launch = window.location.hash.slice(1);
let grant, session, mapping, grid, anchorSec, ordinal, segments;
let voiceName = '', preparing = Promise.resolve();
let followRevision = 0, following = true;
let preparationEpoch = 0;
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
      void request('word', { word: found }).then(result => {
        returnButton.disabled = !result.matched;
        updateFollowing(result);
      }).catch(() => {});
    }
    if (!buffering) announce(hit.segment.alignment ? voiceName || 'Playing' : 'Loading highlights…');
  }
  raf = requestAnimationFrame(draw);
}

async function prepare(position, epoch = preparationEpoch) {
  const current = () => !stopped && epoch === preparationEpoch;
  if (!current()) return;
  const plan = await request('prepare');
  if (!current()) return;
  if (plan.status === 'pending') {
    stopPreparing = subscribeOperationEvents(async () => plan.eventTicket, {
      operationId: plan.operationId,
      onSnapshot: (_, snapshot) => {
        if (!current()) return;
        if (snapshot.status === 'succeeded') {
          stopPreparing?.();
          preparing = prepare(position, epoch).catch(error => { if (current()) failed(error); });
        }
        if (snapshot.status === 'failed') failed(new Error('OpenReader couldn’t prepare this document.'));
      },
      onError: error => { if (current()) failed(error); },
    });
    return;
  }
  const voice = await request('voice').catch(() => null);
  if (!current()) return;
  voiceName = voice?.voiceName || '';
  segments = plan.segments;
  mapping = await request('map', { segments });
  if (!mapping.covered || mapping.firstOrdinal == null) {
    reader.hidden = false;
    throw new Error('This page doesn’t match the saved reading plan. Open it in OpenReader to listen.');
  }
  if (!current()) return;
  const matching = position?.key ? segments.find(row => row.segmentKey === position.key)?.ordinal : undefined;
  ordinal = Math.max(mapping.firstOrdinal, Math.min(mapping.lastOrdinal, matching ?? position?.ordinal ?? mapping.firstOrdinal));
  session = await request('session', { start: { planId: plan.planId, planSignature: plan.planSignature, ordinal } });
  grid = normalizePlaybackGrid(await request('timeline'));
  const row = grid.segments.find(segment => segment.ordinal === ordinal);
  if (!row) throw new Error('The reading position is missing from the playback timeline.');
  if (!current()) return;
  setMediaSource(row);
  listen.disabled = false;
  if (!position || position.playing) play();
  else announce(voiceName || 'Paused', 'Paused.');
}

function changeVoice(changes) {
  if (!grant || changes.openreaderDocumentVoiceChange?.newValue?.id !== grant || stopped) return;
  const epoch = ++preparationEpoch;
  stopPreparing?.();
  preparing = preparing.catch(() => {}).then(async () => {
    if (stopped) return;
    const position = { ordinal, key: segments?.find(row => row.ordinal === ordinal)?.segmentKey, playing: wantsPlay };
    listen.disabled = true;
    await pause('Changing voice…');
    if (stopped) return;
    stopPreparing?.();
    events.update(null);
    session = undefined;
    grid = undefined;
    displayed = '';
    returnButton.disabled = true;
    void request('word', { word: null }).catch(() => {});
    audio.removeAttribute('src');
    audio.load();
    await prepare(position, epoch);
  }).catch(error => { if (epoch === preparationEpoch) failed(error); });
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
function updateFollowing(state) {
  if (!state || state.revision < followRevision) return;
  followRevision = state.revision;
  following = state.following;
  follow.setAttribute('aria-pressed', String(following));
  if (following && document.activeElement === returnButton) follow.focus();
  returnButton.hidden = following;
}
function onFollowChanged(changes) {
  const update = changes.openreaderDocumentFollowChange?.newValue;
  if (grant && update?.id === grant && !stopped) updateFollowing(update);
}
function setFollowing(enabled) {
  void request('follow', { enabled }).then(updateFollowing).catch(() => {});
}
follow.addEventListener('click', () => setFollowing(!following));
returnButton.addEventListener('click', () => setFollowing(true));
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
  browser.storage.onChanged.addListener(changeVoice);
  browser.storage.onChanged.addListener(onFollowChanged);
  window.addEventListener('pagehide', () => {
    browser.storage.onChanged.removeListener(changeVoice);
    browser.storage.onChanged.removeListener(onFollowChanged);
  }, { once: true });
  void (async () => {
    const connected = await request('connect');
    if (stopped) return;
    grant = connected.id;
    await (preparing = prepare());
  })().catch(failed);
}
