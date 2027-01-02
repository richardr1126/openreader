import { subscribeOperationEvents } from '../../../src/lib/client/api/operation-events';
import { WORD_HIGHLIGHT_LEAD_SEC, mergePlaybackGrid, normalizePlaybackGrid, projectPlaybackGridAtTime } from '../../../src/lib/client/tts/playback-grid';
import { createRetiredGapStopper, OPENAI_SPEECH_RETIRED_MESSAGE, PLAYBACK_CURSOR_READ_LIMIT, positionPlaybackMedia } from '../../../src/lib/client/tts/playback-control';
import { createCoalescedPlaybackRefresh, createPlaybackOperationSubscription } from '../../../src/lib/client/tts/playback-refresh';
import { TTS_PLAYBACK_CURSOR_HEARTBEAT_MS } from '../../../src/types/tts';
import { formatPlaybackSpeed, MAX_SPEED, MIN_SPEED } from '../../../src/components/player/PlaybackSpeedPanel';
import { bindArticleTimeline } from './article-timeline.js';
import { mountArticlePlayerIcons, mountArticleSpeedPanel } from './article-player-icons.jsx';
import './article-player-frame.css';

const browser = globalThis.browser ?? globalThis.chrome;
const audio = new Audio();
const listen = document.querySelector('#listen');
const skipBackward = document.querySelector('#skip-backward');
const skipForward = document.querySelector('#skip-forward');
const status = document.querySelector('[role="status"]');
const statusLabel = document.querySelector('#status-label');
const statusDetail = document.querySelector('#status-detail');
const follow = document.querySelector('#follow');
const returnButton = document.querySelector('#return');
const reader = document.querySelector('#reader');
const detailsToggle = document.querySelector('#article-details-toggle');
const detailsPanel = document.querySelector('#article-details');
const speedToggle = document.querySelector('#speed');
const speedPanel = document.querySelector('#article-speed-panel');
const timelineUI = bindArticleTimeline(document, ({ ordinal, offset }) => {
  const row = grid?.segments.find(segment => segment.ordinal === ordinal);
  if (row) seekToRow(row, offset);
});
mountArticlePlayerIcons();
const launch = window.location.hash.slice(1);
let grant, session, mapping, grid, anchorSec, audioStartOrdinal, ordinal, segments;
let voiceName = '', preparing = Promise.resolve(), voiceChangePosition, retiredRetryPosition;
let followRevision = 0, following = true;
let preparationEpoch = 0;
let stopped = false, wantsPlay = false, buffering = false, playbackAttempt = 0, displayed = '', raf;
let writes = Promise.resolve(), heartbeat, stopPreparing;
let recovery, recoveryUsed = false, lastMediaTime = 0, pendingStartOrdinal, pendingStartOffset = 0;
let scrubPositioning;
let panel = null, panelEpoch = 0, speedUI, fullTimelineRequested = false, lastOverviewEvent = '';
let lastFrameAt, lastFrameMediaTime, wakeSync, boundaryWaitUntil, advancedAcrossFrameGap = false;
const DISPLAY_GAP_MS = 1000;
const ACTIVE_FRAME_MS = 250;
const WAKE_PAINT_GRACE_MS = 1500;
const BOUNDARY_TIMING_GRACE_MS = 1000;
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

function renderTimeline(force = false) {
  if (!timelineUI) return;
  const staged = pendingStartOrdinal === undefined ? null : grid?.segments.find(row => row.ordinal === pendingStartOrdinal);
  const documentSec = staged ? staged.startMs / 1000 + pendingStartOffset : anchorSec + audio.currentTime;
  timelineUI.update(grid, mapping, documentSec, audio.playbackRate, canPaint() && !buffering, force);
}

async function showPanel(next) {
  const epoch = ++panelEpoch;
  if (!grant || stopped) return;
  try {
    await request('panel', { expanded: Boolean(next), revision: epoch });
  } catch {
    return;
  }
  if (epoch !== panelEpoch || stopped) return;
  panel = next;
  detailsPanel.hidden = next !== 'details';
  speedPanel.hidden = next !== 'speed';
  detailsToggle.setAttribute('aria-expanded', String(!detailsPanel.hidden));
  speedToggle.setAttribute('aria-expanded', String(!speedPanel.hidden));
  if (next === 'details' && session) {
    fullTimelineRequested = true;
    refresh.request();
  }
  if (next === 'speed') {
    speedUI ??= mountArticleSpeedPanel(speedPanel, setPlaybackSpeed);
    speedUI.render(audio.playbackRate);
  }
}

function setPlaybackSpeed(speed) {
  if (!Number.isFinite(speed) || speed < MIN_SPEED || speed > MAX_SPEED) return;
  audio.defaultPlaybackRate = speed;
  audio.playbackRate = speed;
  document.querySelector('#speed-value').textContent = formatPlaybackSpeed(speed);
  speedToggle.setAttribute('aria-label', 'Playback speed ' + formatPlaybackSpeed(speed));
  speedUI?.render(speed);
  renderTimeline(true);
}

const retiredGap = createRetiredGapStopper({
  getLayout: () => grid,
  stop: () => failed(new Error(OPENAI_SPEECH_RETIRED_MESSAGE)),
});
function stopAtRetiredAudioGap() {
  return wantsPlay && retiredGap.atTime(anchorSec + audio.currentTime, audioStartOrdinal, mapping?.lastOrdinal);
}

const refresh = createCoalescedPlaybackRefresh(async () => {
  if (!grid || !Number.isSafeInteger(ordinal)) return;
  const readingSession = session;
  const sync = wakeSync;
  // The last painted word can predate a long stretch of audible playback.
  const audibleOrdinal = boundaryWaitUntil !== undefined ? mapping.lastOrdinal
    : sync ? Math.min(projectionAt(audio.currentTime).segment?.ordinal ?? ordinal, mapping.lastOrdinal) : ordinal;
  // Earlier estimates in this media stream can still change the positions of
  // every later word. Never let the cursor move the window past one of them.
  const unresolved = grid.segments.find(row => row.ordinal >= audioStartOrdinal
    && row.ordinal < audibleOrdinal && row.durationSource === 'estimated' && row.audioState !== 'error');
  const minOrdinal = unresolved?.ordinal ?? audibleOrdinal;
  const overview = fullTimelineRequested;
  fullTimelineRequested = false;
  try {
    const value = await request('timeline', !overview && audibleOrdinal - minOrdinal < PLAYBACK_CURSOR_READ_LIMIT ? { minOrdinal } : {});
    if (stopped || session !== readingSession || value.sessionId !== session?.sessionId) return;
    grid = mergePlaybackGrid(grid, normalizePlaybackGrid(value));
    const anchor = grid.segments.find(row => row.ordinal === audioStartOrdinal);
    if (anchor) anchorSec = anchor.startMs / 1000;
    if (stopAtRetiredAudioGap()) return;
    renderTimeline(true);
    const segment = grid.segments.find(row => row.ordinal === ordinal);
    if (audio.error && segment?.audioState === 'ready' && wantsPlay && !recovery && !scrubPositioning) {
      if (recoveryUsed) failed(new Error('The audio connection dropped again. Press Play to retry.'));
      else void reopenAt(segment);
    }
  } finally {
    if (sync && wakeSync === sync) {
      wakeSync = undefined;
      // Audio kept moving while the read was in flight. Do not reuse the
      // position used to pick the refresh window.
      if (readingSession === session && canPaint()) {
        projectCurrentAudio();
        lastFrameAt = performance.now();
        lastFrameMediaTime = lastMediaTime;
      }
    }
  }
}, { minIntervalMs: 250 });

const events = createPlaybackOperationSubscription({
  subscribe: (operationId, onSnapshot, onError) => subscribeOperationEvents(
    () => request('eventTicket', { operationId }), { operationId, onSnapshot: (_, snapshot) => onSnapshot(snapshot), onError },
  ),
  onSnapshot: (snapshot, operationId) => {
    const completed = snapshot.completedThroughOrdinal;
    const stamp = [operationId, snapshot.status, completed, snapshot.completedCount].join(':');
    // Match the reader: the normal window updates from SSE, and the overview
    // only needs another read when generation lands outside it or ends.
    if (stamp !== lastOverviewEvent && (snapshot.status === 'succeeded'
        || (Number.isSafeInteger(completed) && (completed < ordinal || completed >= ordinal + PLAYBACK_CURSOR_READ_LIMIT)))) {
      fullTimelineRequested = true;
    }
    lastOverviewEvent = stamp;
    refresh.request();
  },
  onError: () => refresh.request(),
});

function cursor(playbackActive, renewAudio = false) {
  if (!session) return Promise.resolve();
  const activeSession = session;
  const cursorOrdinal = ordinal;
  const write = writes.then(async () => {
    if ((stopped && playbackActive !== false) || session !== activeSession) return;
    const result = await request('cursor', { cursor: {
      sessionInstanceId: activeSession.sessionInstanceId, ordinal: cursorOrdinal,
      ...(renewAudio ? { renewAudio: true } : {}),
      ...(playbackActive === undefined ? {} : { playbackActive }),
    } });
    if (!stopped && wantsPlay && session === activeSession) events.update(result.workerOpId);
    return result;
  });
  writes = write.catch(() => {});
  return write;
}

function projectionAt(mediaTime) {
  return projectPlaybackGridAtTime(grid, anchorSec + mediaTime, { wordLeadSec: WORD_HIGHLIGHT_LEAD_SEC });
}

function canPaint() {
  return wantsPlay && !audio.paused && !audio.ended && !stopped && Boolean(grid);
}

function resyncVisibleAudio() {
  if (document.visibilityState !== 'visible' || !canPaint() || audio.error || wakeSync) return;
  advancedAcrossFrameGap = false;
  wakeSync = { suppressUntil: performance.now() + WAKE_PAINT_GRACE_MS };
  refresh.request();
}

function projectCurrentAudio(paint = true) {
  lastMediaTime = audio.currentTime;
  if (stopAtRetiredAudioGap()) return;
  const hit = projectionAt(lastMediaTime);
  renderTimeline();
  if (hit.segment) {
    if (hit.segment.ordinal > mapping.lastOrdinal) {
      // Estimates anywhere in the active media can shift the final boundary.
      // Give one existing or new read a short chance to correct it. Never
      // paint or send a cursor for provenance, or retry on every frame.
      const estimated = grid.segments.some(row => row.ordinal >= audioStartOrdinal
        && row.ordinal <= mapping.lastOrdinal && row.durationSource === 'estimated' && row.audioState !== 'error');
      if (estimated) {
        const now = performance.now();
        if (boundaryWaitUntil === undefined) {
          boundaryWaitUntil = now + BOUNDARY_TIMING_GRACE_MS;
          if (!refresh.isPending()) refresh.request();
        }
        if (refresh.isPending() && now < boundaryWaitUntil) return;
      }
      void pause('Finished');
      return;
    }
    boundaryWaitUntil = undefined;
    if (!paint) return;
    const changed = ordinal !== hit.segment.ordinal;
    ordinal = hit.segment.ordinal;
    if (changed) { updateSkipButtons(); void cursor().catch(() => {}); }
    const word = hit.wordIndex == null ? null : hit.segment.alignment?.words?.[hit.wordIndex];
    const found = word && Number.isInteger(word.charStart) && Number.isInteger(word.charEnd)
      ? { ordinal, start: word.charStart, end: word.charEnd } : null;
    const key = JSON.stringify([ordinal, found]);
    if (key !== displayed) {
      displayed = key;
      void request('word', { ordinal, word: found }).then(result => {
        returnButton.disabled = !result.matched;
        updateFollowing(result);
      }).catch(() => {});
    }
    if (!buffering) announce(hit.segment.alignment ? voiceName || 'Playing' : 'Loading highlights…');
  }
}

function draw(at = performance.now()) {
  if (!canPaint()) return;
  const mediaTime = audio.currentTime;
  // A display wake doesn't necessarily dispatch visibilitychange in Safari.
  // A long frame gap with an advancing media clock only needs one re-read.
  if (lastFrameAt !== undefined) {
    const frameGap = at - lastFrameAt;
    if (frameGap >= DISPLAY_GAP_MS && mediaTime > lastFrameMediaTime + 0.25) {
      advancedAcrossFrameGap = true;
    } else if (advancedAcrossFrameGap && frameGap >= 0 && frameGap < ACTIVE_FRAME_MS) {
      // Wait for normal animation cadence so a tab throttled to one frame per
      // second doesn't turn into an interval timeline poll.
      advancedAcrossFrameGap = false;
      resyncVisibleAudio();
    }
  }
  lastFrameAt = at;
  lastFrameMediaTime = mediaTime;
  if (!audio.error) lastMediaTime = mediaTime;
  // If the network is still waking up too, don't freeze the highlight for
  // the API timeout: continue projecting the cached timeline after a grace.
  projectCurrentAudio(!wakeSync || performance.now() >= wakeSync.suppressUntil);
  if (canPaint()) raf = requestAnimationFrame(draw);
}

async function prepare(position, epoch = preparationEpoch, readyPlan) {
  const current = () => !stopped && epoch === preparationEpoch;
  if (!current()) return;
  const plan = readyPlan ?? await request('prepare');
  if (!current()) return;
  if (plan.status === 'pending') {
    let first = true;
    stopPreparing = subscribeOperationEvents(async signal => {
      if (first) {
        first = false;
        return plan.eventTicket;
      }
      const fresh = await request('prepare');
      if (!current() || signal.aborted) return null;
      if (fresh.status === 'ready') {
        preparing = prepare(position, epoch, fresh).catch(error => { if (current()) failed(error); });
        return null;
      }
      return fresh.eventTicket;
    }, {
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
  if (timelineUI) document.querySelector('#article-voice').textContent = voiceName || 'Voice unavailable';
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
  pendingStartOrdinal = undefined;
  pendingStartOffset = 0;
  setMediaSource(row);
  renderTimeline(true);
  listen.disabled = false;
  updateSkipButtons();
  voiceChangePosition = undefined;
  retiredRetryPosition = undefined;
  if (!position || position.playing) play();
  else announce(voiceName || 'Paused', 'Paused.');
}

function changeVoice(changes) {
  if (!grant || changes.openreaderDocumentVoiceChange?.newValue?.id !== grant || stopped) return;
  retiredRetryPosition = undefined;
  const epoch = ++preparationEpoch;
  const position = voiceChangePosition ??= {
    ordinal, key: segments?.find(row => row.ordinal === ordinal)?.segmentKey, playing: wantsPlay,
  };
  stopPreparing?.();
  preparing = preparing.catch(() => {}).then(async () => {
    if (stopped || epoch !== preparationEpoch) return;
    listen.disabled = true;
    updateSkipButtons();
    await pause('Changing voice…');
    if (stopped || epoch !== preparationEpoch) return;
    stopPreparing?.();
    events.update(null);
    session = undefined;
    grid = undefined;
    renderTimeline(true);
    displayed = '';
    returnButton.disabled = true;
    void request('word', { ordinal: null, word: null }).catch(() => {});
    audio.removeAttribute('src');
    audio.load();
    await prepare(position, epoch);
  }).catch(error => { if (epoch === preparationEpoch) failed(error); });
}

function skipTarget(direction) {
  if (!grid || !session || !mapping || listen.disabled || stopped) return null;
  const projected = canPaint() && !buffering ? projectionAt(audio.currentTime).segment?.ordinal : undefined;
  const current = projected ?? ordinal;
  const index = grid.segments.findIndex(row => row.ordinal === current);
  const target = index < 0 ? null : grid.segments[index + direction];
  return target && target.ordinal >= mapping.firstOrdinal && target.ordinal <= mapping.lastOrdinal ? target : null;
}

function updateSkipButtons() {
  skipBackward.disabled = !skipTarget(-1);
  skipForward.disabled = !skipTarget(1);
}

function skip(direction) {
  const target = skipTarget(direction);
  if (target) seekToRow(target);
}

function seekToRow(target, offset = 0) {
  if (!grid || !session || listen.disabled || stopped) return;
  const active = wantsPlay;
  scrubPositioning?.abort();
  recovery?.abort();
  recovery = undefined;
  wakeSync = undefined;
  boundaryWaitUntil = undefined;
  cancelAnimationFrame(raf);
  ordinal = target.ordinal;
  pendingStartOrdinal = target.ordinal;
  pendingStartOffset = offset;
  renderTimeline(true);
  // Preview the destination sentence while paused, without marking a word
  // spoken. Active playback will replace this with the audio clock's word.
  displayed = '';
  returnButton.disabled = true;
  const selected = ordinal;
  const selectedSession = session;
  void request('word', { ordinal: selected, word: null }).then(result => {
    if (!stopped && session === selectedSession && ordinal === selected && !wantsPlay
      && pendingStartOrdinal === selected) {
      returnButton.disabled = !result.matched;
      updateFollowing(result);
    }
  }).catch(() => {});
  if (active) {
    // The click still supplies Safari's user activation. Play reopens the
    // canonical worker media at the selected row without creating a session.
    audio.pause();
    play();
  } else {
    announce(voiceName || 'Paused', 'Paused.');
    void cursor(false).catch(() => {});
  }
  updateSkipButtons();
}

function setMediaSource(row) {
  const url = new URL(session.audioUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || local && url.protocol === 'http:') || url.username || url.password
      || url.pathname !== '/v1/tts-playback/sessions/' + encodeURIComponent(session.sessionId) + '/audio') {
    throw new Error('OpenReader returned an invalid audio destination.');
  }
  anchorSec = row.startMs / 1000;
  audioStartOrdinal = row.ordinal;
  url.searchParams.set('fromOrdinal', String(row.ordinal));
  lastMediaTime = 0;
  lastFrameAt = undefined;
  advancedAcrossFrameGap = false;
  audio.src = url.href;
}

async function reopenAt(row) {
  const controller = new AbortController();
  recovery = controller;
  recoveryUsed = true;
  const activeSession = session;
  const current = () => !controller.signal.aborted && !stopped && wantsPlay && session === activeSession;
  try {
    const result = await cursor(true, true);
    if (!current()) return;
    if (!result?.audioUrl) throw new Error('Could not renew the audio connection.');
    // A timing refresh can change the row's start during credential renewal.
    const target = grid?.segments.find(segment => segment.ordinal === row.ordinal);
    if (!target) throw new Error('The current segment is missing from the playback timeline.');
    const offsetSec = Math.max(0, Math.min((target.durationMs - 1) / 1000, anchorSec + lastMediaTime - target.startMs / 1000));
    activeSession.audioUrl = result.audioUrl;
    setMediaSource(target);
    if (offsetSec > 0 && !await positionPlaybackMedia(audio, offsetSec, controller.signal)) return;
    if (current()) await audio.play();
  } catch (error) {
    if (!current()) return;
    if (error?.name === 'NotAllowedError') void pause('Press Play');
    else failed(error);
  } finally {
    if (recovery === controller) recovery = undefined;
  }
}

async function pause(message = 'Paused', detail = '') {
  wantsPlay = false;
  ++playbackAttempt;
  scrubPositioning?.abort();
  scrubPositioning = undefined;
  wakeSync = undefined;
  boundaryWaitUntil = undefined;
  lastFrameAt = undefined;
  advancedAcrossFrameGap = false;
  recovery?.abort();
  recovery = undefined;
  buffering = false;
  audio.pause();
  clearInterval(heartbeat);
  cancelAnimationFrame(raf);
  listen.dataset.playing = 'false';
  listen.setAttribute('aria-label', 'Play');
  listen.title = 'Play';
  updateSkipButtons();
  announce(message, detail);
  renderTimeline(true);
  await cursor(false).catch(() => {});
}

function failed(error) {
  if (stopped) return;
  voiceChangePosition = undefined;
  if (grant) reader.hidden = false;
  if (retiredRetryPosition) listen.disabled = false; // Play retries preparation, not an obsolete media URL.
  void pause('Can’t play here', error?.message ?? 'Playback couldn’t continue.');
}

function play() {
  const target = pendingStartOrdinal === undefined ? null : grid?.segments.find(row => row.ordinal === pendingStartOrdinal);
  if (retiredRetryPosition || (target && grid.stopReason === 'provider_retired' && !target.generated && target.audioState !== 'error')) {
    // Explicit seek into an uncatalogued retired cache island. Prepare one
    // fresh canonical session at that target, rather than reusing a finished
    // window that cannot repair its missing sidecar.
    const epoch = ++preparationEpoch;
    const position = retiredRetryPosition ??= { ordinal: target.ordinal, key: segments?.find(row => row.ordinal === target.ordinal)?.segmentKey, playing: true };
    pendingStartOrdinal = undefined;
    listen.disabled = true;
    updateSkipButtons();
    preparing = preparing.catch(() => {}).then(async () => {
      if (stopped || epoch !== preparationEpoch) return;
      await pause('Checking saved audio…');
      if (stopped || epoch !== preparationEpoch) return;
      stopPreparing?.();
      events.update(null); session = undefined; grid = undefined;
      audio.removeAttribute('src'); audio.load();
      await prepare(position, epoch);
    }).catch(error => { if (epoch === preparationEpoch) failed(error); });
    return;
  }
  if (retiredGap.atOrdinal(pendingStartOrdinal ?? ordinal)) return;
  const offset = pendingStartOrdinal === undefined ? 0 : pendingStartOffset;
  if (pendingStartOrdinal !== undefined) {
    const row = grid?.segments.find(segment => segment.ordinal === pendingStartOrdinal);
    if (!row) return;
    try {
      setMediaSource(row);
      if (offset <= 0) pendingStartOrdinal = undefined;
      renderTimeline(true);
    } catch (error) {
      failed(error);
      return;
    }
  }
  const attempt = ++playbackAttempt;
  recoveryUsed = false;
  wantsPlay = true;
  buffering = true;
  listen.dataset.playing = 'true';
  listen.setAttribute('aria-label', 'Pause');
  listen.title = 'Pause';
  reader.hidden = true;
  announce('Preparing audio…');
  // Preserve user activation for Safari. Cursor activation gets queued in the
  // same turn; the worker's existing progressive source waits for its bytes.
  const failCurrentAttempt = error => {
    if (attempt === playbackAttempt && wantsPlay && !stopped) failed(error);
  };
  void cursor(true).catch(failCurrentAttempt);
  const playback = offset > 0 ? (async () => {
    // A media URL swap can ignore currentTime before metadata, especially
    // with a progressive stream. Wait for the same verified seek used by
    // the reader, and don't let an earlier seek restart a paused player.
    const controller = new AbortController();
    const seekingSession = session;
    scrubPositioning = controller;
    const current = () => !controller.signal.aborted && attempt === playbackAttempt && wantsPlay && !stopped && session === seekingSession;
    try {
      let positioned;
      try {
        positioned = await positionPlaybackMedia(audio, offset, controller.signal);
      } catch (error) {
        if (!current() || !audio.error) throw error;
        // An old signed URL may expire before a scrub. Renew it once for
        // this exact session instead of abandoning the selected position.
        const renewed = await cursor(true, true);
        if (!current()) return;
        const row = grid?.segments.find(segment => segment.ordinal === pendingStartOrdinal);
        if (!row || !renewed?.audioUrl) throw error;
        seekingSession.audioUrl = renewed.audioUrl;
        recoveryUsed = true;
        setMediaSource(row);
        positioned = await positionPlaybackMedia(audio, offset, controller.signal);
      }
      if (!positioned || !current()) return;
      pendingStartOrdinal = undefined;
      pendingStartOffset = 0;
      return await audio.play();
    } catch (error) {
      if (controller.signal.aborted || attempt !== playbackAttempt || stopped) return;
      if (pendingStartOrdinal !== undefined) { failed(error); return; }
      throw error;
    } finally {
      if (scrubPositioning === controller) scrubPositioning = undefined;
    }
  })() : audio.play();
  void playback.catch(error => {
    if (attempt !== playbackAttempt || !wantsPlay || stopped) return;
    if (error.name === 'NotAllowedError') void pause('Press Play');
    else if (audio.error) refresh.request();
    else failed(error);
  });
  clearInterval(heartbeat);
  heartbeat = setInterval(() => {
    if (wantsPlay) void cursor().catch(failCurrentAttempt);
  }, TTS_PLAYBACK_CURSOR_HEARTBEAT_MS);
}

async function stop() {
  if (stopped) return;
  stopped = true;
  scrubPositioning?.abort();
  recovery?.abort();
  stopPreparing?.();
  refresh.stop();
  timelineUI?.dispose();
  speedUI?.dispose();
  events.stop();
  wantsPlay = false;
  clearInterval(heartbeat);
  cancelAnimationFrame(raf);
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
}

document.addEventListener('visibilitychange', resyncVisibleAudio);
window.addEventListener('focus', resyncVisibleAudio);
audio.addEventListener('playing', () => { buffering = false; cancelAnimationFrame(raf); draw(); });
audio.addEventListener('timeupdate', stopAtRetiredAudioGap);
audio.addEventListener('ended', () => { if (!stopAtRetiredAudioGap()) void pause('Finished'); });
audio.addEventListener('waiting', () => { if (wantsPlay && !stopAtRetiredAudioGap()) { buffering = true; announce('Buffering audio…'); } });
audio.addEventListener('error', () => { if (wantsPlay) refresh.request(); });
listen.addEventListener('click', () => { if (wantsPlay) void pause(); else play(); });
skipBackward.addEventListener('click', () => skip(-1));
skipForward.addEventListener('click', () => skip(1));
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
speedToggle.addEventListener('click', () => { void showPanel(panel === 'speed' ? null : 'speed'); });
detailsToggle.addEventListener('click', () => { void showPanel(panel === 'details' ? null : 'details'); });
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !panel) return;
  (panel === 'speed' ? speedToggle : detailsToggle).focus();
  void showPanel(null);
});
document.querySelector('#close').addEventListener('click', () => {
  const last = session && { sessionInstanceId: session.sessionInstanceId, ordinal };
  stopped = true;
  scrubPositioning?.abort();
  wantsPlay = false;
  try {
    clearInterval(heartbeat);
    cancelAnimationFrame(raf);
    audio.pause();
    stopPreparing?.();
    refresh.stop();
    timelineUI?.dispose();
    speedUI?.dispose();
    speedUI = undefined;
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
