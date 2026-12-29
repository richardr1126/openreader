import { resolve } from 'node:path';

import { expect, test, type Page } from '@playwright/test';
import { enterAnonymousLibrary } from './support/onboarding';
import { addDocumentFile, openReader } from './support/documents';
import { chooseReaderMenu } from './support/reader';

async function startAndCancelPlayback(page: Page) {
  const playButton = page.getByRole('button', { name: 'Play', exact: true });
  await expect(playButton).toBeEnabled({ timeout: 30_000 });
  await playButton.focus();
  await page.keyboard.press('Enter');

  const cancelButton = page.getByRole('button', {
    name: 'Cancel playback loading',
    exact: true,
  });
  const pauseButton = page.getByRole('button', { name: 'Pause', exact: true });
  const stopButton = cancelButton.or(pauseButton);
  await expect(stopButton).toBeVisible({ timeout: 30_000 });
  await expect(stopButton).toBeFocused();
  await page.keyboard.press('Space');
  await expect(playButton).toBeVisible();
  await expect(playButton).toBeFocused();
}

type PlaybackSessionResponse = {
  sessionId: string;
  timelineUrl: string;
};

type PlaybackSeekLayout = {
  durationMs: number;
  segments: Array<{ generated?: boolean; audioState?: string }>;
};

async function readPlaybackPosition(page: Page) {
  return Number(await page.getByRole('slider', {
    name: 'Playback position',
    exact: true,
  }).inputValue());
}

async function readGeneratedSegmentCount(page: Page, timelineUrl: string) {
  return await page.evaluate(async (url) => {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Timeline request failed: ${response.status}`);
    const layout = await response.json() as PlaybackSeekLayout;
    return layout.segments.filter((segment) => (
      segment.generated === true || segment.audioState === 'ready'
    )).length;
  }, timelineUrl);
}

async function readEpubWordHighlight(page: Page) {
  return await page.frameLocator('iframe').locator('body').evaluate((body) => {
    type HighlightRegistry = {
      get: (name: string) => Iterable<Range> | undefined;
    };
    const view = body.ownerDocument.defaultView as (Window & {
      CSS: typeof CSS & { highlights?: HighlightRegistry };
    }) | null;
    const highlight = view?.CSS?.highlights?.get('openreader-epub-word');
    return highlight
      ? Array.from(highlight).map((range) => range.toString()).join(' ').trim()
      : '';
  });
}

async function setHighlightMode(page: Page, sentence: boolean, words: boolean) {
  await chooseReaderMenu(page, 'Reader settings');
  const settings = page.getByRole('dialog', { name: 'Document settings', exact: true });
  await expect(settings).toBeInViewport({ ratio: 1 });
  for (const [name, enabled] of [['Narration highlighting', sentence], ['Highlight words', words]] as const) {
    const toggle = settings.getByRole('switch', { name, exact: true });
    await expect(toggle).toBeEnabled();
    if (await toggle.getAttribute('aria-checked') !== String(enabled)) await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', String(enabled));
  }
  const save = settings.getByRole('button', { name: 'Save', exact: true });
  if (await save.isVisible()) {
    await save.click();
    await expect(save).toBeHidden();
  }
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(settings).toBeHidden();
}

/** Clearing the cache with a layout redo must leave a plan that plays. */
async function redoPdfLayoutAndPlay(page: Page) {
  await chooseReaderMenu(page, 'Reader settings');
  const settings = page.getByRole('dialog', { name: 'Document settings', exact: true });
  await settings.getByRole('button', { name: 'Clear document cache', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Clear document cache?', exact: true });
  const redo = confirm.getByRole('switch', { name: 'Also redo page layout detection', exact: true });
  await redo.click();
  await expect(redo).toHaveAttribute('aria-checked', 'true');
  await confirm.getByRole('button', { name: 'Clear cache', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Cache cleared. Redoing the page layout.' })).toBeVisible();
  const play = page.getByRole('button', { name: 'Play', exact: true });
  await expect(play).toBeEnabled({ timeout: 60_000 });
  await play.click();
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  await expect(pause).toBeVisible({ timeout: 60_000 });
  await pause.click();
}

function playbackSessionCreated(page: Page) {
  return page.waitForResponse((response) => response.request().method() === 'POST'
    && /^\/api\/v1\/documents\/[^/]+\/playback\/sessions$/.test(new URL(response.url()).pathname) && response.status() === 202, { timeout: 60_000 });
}

async function expectPlaybackAdvancing(page: Page) {
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible({ timeout: 60_000 });
  const from = await readPlaybackPosition(page);
  await expect.poll(() => readPlaybackPosition(page), { timeout: 30_000 }).toBeGreaterThan(from + 1);
  await expect(page.getByRole('status').filter({ hasText: 'Try Play again' })).toHaveCount(0);
}

/**
 * A tab opened before another tab redid the PDF layout holds the earlier plan,
 * and the redo cancels its session. Its next Play re-plans and plays.
 */
async function verifyStaleReaderRecovery(page: Page) {
  const stale = await page.context().newPage();
  await stale.goto(page.url());
  const play = stale.getByRole('button', { name: 'Play', exact: true });
  const pause = stale.getByRole('button', { name: 'Pause', exact: true });
  await expect(play).toBeEnabled({ timeout: 60_000 });
  await play.click();
  await expect(pause).toBeVisible({ timeout: 60_000 });
  await pause.click();
  await expect(play).toBeVisible();

  await page.bringToFront();
  await redoPdfLayoutAndPlay(page);
  await stale.bringToFront();
  await chooseReaderMenu(stale, 'Export audiobook');
  const exportDialog = stale.getByRole('dialog', { name: 'Export audiobook', exact: true });
  await expect(exportDialog.getByRole('status').filter({
    hasText: 'The document\'s page layout changed since this tab opened it.',
  })).toBeVisible({ timeout: 30_000 });
  await expect(exportDialog.getByRole('button', { name: 'Reload', exact: true })).toBeVisible();
  await chooseReaderMenu(stale, 'Export audiobook');
  await expect(exportDialog).toBeHidden();

  let replanned = playbackSessionCreated(stale);
  await play.click();
  await replanned;
  await expectPlaybackAdvancing(stale);

  // Playing, it pauses once the cancellation reaches it rather than taking the
  // session from the tab that redid the layout; Play then re-plans.
  let staleStarts = 0;
  stale.on('request', (request) => {
    if (request.method() === 'POST' && /^\/api\/v1\/documents\/[^/]+\/playback\/sessions$/.test(new URL(request.url()).pathname)) staleStarts += 1;
  });
  await page.bringToFront();
  await redoPdfLayoutAndPlay(page);
  await stale.bringToFront();
  await expect(play).toBeVisible({ timeout: 30_000 });
  expect(staleStarts).toBe(0);
  replanned = playbackSessionCreated(stale);
  await play.click();
  await replanned;
  await expectPlaybackAdvancing(stale);
  await stale.close();
}

async function readEpubSegmentHighlightCount(page: Page) {
  return page.frameLocator('iframe').locator('body').evaluate((body) => {
    const view = body.ownerDocument.defaultView as (Window & {
      CSS: typeof CSS & { highlights?: { get(name: string): { size: number } | undefined } };
    }) | null;
    return view?.CSS.highlights?.get('openreader-epub-segment')?.size ?? 0;
  });
}

async function verifyWordOnlyPlayback(page: Page, surface: 'html' | 'pdf') {
  await setHighlightMode(page, false, true);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  await expect(pause).toBeVisible({ timeout: 60_000 });
  const word = page.locator(surface === 'pdf' ? '.pdf-word-highlight-overlay' : '.openreader-html-highlight-word');
  await expect(word.first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(surface === 'pdf' ? '.pdf-text-highlight-overlay' : '.openreader-html-highlight-sentence')).toHaveCount(0);
  if (surface === 'pdf') {
    const beforeBrowsing = await readPlaybackPosition(page);
    let newSessions = 0;
    const watchSessions = (request: import('@playwright/test').Request) => {
      if (request.method() === 'POST' && /^\/api\/v1\/documents\/[^/]+\/playback\/sessions$/.test(new URL(request.url()).pathname)) newSessions += 1;
    };
    page.on('request', watchSessions);
    await page.getByRole('button', { name: 'Next page', exact: true }).click();
    await expect(page.getByRole('button', { name: '2 / 2', exact: true })).toBeVisible();
    await expect(pause).toBeVisible();
    await expect.poll(() => readPlaybackPosition(page)).toBeGreaterThan(beforeBrowsing + 1);
    await expect(page.getByRole('button', { name: '2 / 2', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Return to narration', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Follow narration', exact: true })).toHaveAttribute('aria-pressed', 'true');
    expect(newSessions).toBe(0);
    page.off('request', watchSessions);
  }
  await pause.click();
  await setHighlightMode(page, true, true);
}

async function countBlankEpubSegmentFrames(page: Page, durationMs: number) {
  return await page.frameLocator('iframe').locator('body').evaluate(async (body, duration) => {
    type HighlightRegistry = { get: (name: string) => { size: number } | undefined };
    const view = body.ownerDocument.defaultView as (Window & {
      CSS: typeof CSS & { highlights?: HighlightRegistry };
    }) | null;
    if (!view) return -1;
    let blank = 0;
    const end = performance.now() + duration;
    while (performance.now() < end) {
      await new Promise((resolve) => view.requestAnimationFrame(resolve));
      if (!view.CSS.highlights?.get('openreader-epub-segment')?.size) blank += 1;
    }
    return blank;
  }, durationMs);
}

async function verifyEpubPlayback(page: Page) {
  let releaseOverview!: () => void;
  const overviewGate = new Promise<void>((resolve) => { releaseOverview = resolve; });
  let overviewRequested = false;
  let overviewReleased = false;
  await page.route('**/api/v1/documents/*/playback/sessions/*/timeline*', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has('minOrdinal')) {
      expect(Number(url.searchParams.get('limit'))).toBeLessThanOrEqual(64);
      // Exercise remote metadata latency instead of only loopback delivery.
      if (!overviewReleased) await new Promise((resolve) => setTimeout(resolve, 150));
    } else {
      overviewRequested = true;
      await overviewGate;
    }
    await route.continue();
  });
  const playButton = page.getByRole('button', { name: 'Play', exact: true });
  const position = page.getByRole('slider', { name: 'Playback position', exact: true });
  const initialViewportHeading = page.frameLocator('iframe').getByRole('heading').first();
  await expect(initialViewportHeading).toBeInViewport();
  // Readiness includes the timeline; the visible reader must already have it.
  expect(Number(await position.getAttribute('max'))).toBeGreaterThan(0);
  const documentDuration = Number(await position.getAttribute('max'));

  const sessionResponsePromise = page.waitForResponse((response) => (
    response.request().method() === 'POST'
    && /^\/api\/v1\/documents\/[^/]+\/playback\/sessions$/.test(new URL(response.url()).pathname)
  ));

  await playButton.click();
  const loadingButton = page.getByRole('button', {
    name: 'Cancel playback loading',
    exact: true,
  });
  await expect(loadingButton).toBeVisible({ timeout: 5_000 });
  await expect(loadingButton.locator('svg').first()).toHaveCSS('animation-name', 'spin');
  await expect(page.getByText(/^(Preparing|Loading) audio…$/)).toBeVisible();

  const sessionResponse = await sessionResponsePromise;
  expect(sessionResponse.ok()).toBe(true);
  const session = await sessionResponse.json() as PlaybackSessionResponse;
  expect(session.timelineUrl).toBeTruthy();

  const pauseButton = page.getByRole('button', { name: 'Pause', exact: true });
  await expect(pauseButton).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => overviewRequested).toBe(true);
  const startedAt = await readPlaybackPosition(page);
  await expect.poll(() => readPlaybackPosition(page), { timeout: 15_000 })
    .toBeGreaterThan(startedAt + 1);

  await expect.poll(() => readEpubWordHighlight(page), { timeout: 15_000 })
    .not.toBe('');
  const firstHighlightedWord = await readEpubWordHighlight(page);
  await expect.poll(() => readEpubWordHighlight(page), { timeout: 15_000 })
    .not.toBe(firstHighlightedWord);
  // Audible playback and exact-word delivery must precede the unrelated
  // overview, while cached ranges remain visible once that read is released.
  overviewReleased = true;
  releaseOverview();
  // Keep the handler installed for this page's lifetime, forwarding subsequent
  // reads immediately. Removing interception while gated routes drain can make
  // Playwright continue the same request twice.

  // Generation keeps publishing seek-layout updates while audio plays. Those
  // must not re-run rendered placement, which blanked the segment highlight
  // for several frames every few seconds.
  expect(await countBlankEpubSegmentFrames(page, 4_000)).toBe(0);

  // Appearance switches retain the running audio and mapping while each paint
  // layer is independently enabled or removed.
  await setHighlightMode(page, false, true);
  await expect.poll(() => readEpubSegmentHighlightCount(page)).toBe(0);
  await expect.poll(() => readEpubWordHighlight(page)).not.toBe('');
  await setHighlightMode(page, false, false);
  await expect.poll(() => readEpubWordHighlight(page)).toBe('');
  await setHighlightMode(page, true, false);
  await expect.poll(() => readEpubSegmentHighlightCount(page)).toBeGreaterThan(0);
  await expect.poll(() => readEpubWordHighlight(page)).toBe('');
  await setHighlightMode(page, true, true);
  await expect.poll(() => readEpubWordHighlight(page)).not.toBe('');
  await expect(pauseButton).toBeVisible();

  await pauseButton.click();
  await expect(playButton).toBeVisible();
  const pausedAt = await readPlaybackPosition(page);
  await page.waitForTimeout(1_500);
  expect(await readPlaybackPosition(page)).toBeCloseTo(pausedAt, 0);

  // A segment that was already synthesizing may finish after pause. Once that
  // boundary settles, no further background generation should continue.
  await page.waitForTimeout(4_000);
  const settledGeneratedCount = await readGeneratedSegmentCount(page, session.timelineUrl);
  await page.waitForTimeout(4_000);
  expect(await readGeneratedSegmentCount(page, session.timelineUrl))
    .toBe(settledGeneratedCount);

  // Reopened before Play, the scrubber already shows the cached audio and
  // rests on the paused sentence instead of 0:00.
  await page.reload();
  await expect(playButton).toBeEnabled({ timeout: 60_000 });
  await expect(page.getByTestId('scrubber-ready-bands')).toBeAttached();
  await expect.poll(() => readPlaybackPosition(page), { timeout: 15_000 }).toBeGreaterThan(0);
  expect(await readPlaybackPosition(page)).toBeLessThanOrEqual(Math.ceil(pausedAt));

  // Hold preparation after the server has answered. Every loading interaction
  // must replace the target before activation, without losing the timeline.
  let releasePreparation!: () => void;
  const preparationGate = new Promise<void>((resolve) => { releasePreparation = resolve; });
  let preparationHeld = false;
  let preparedOrdinal = -1;
  let preparations = 0;
  let resumedSessionId = '';
  let activationOrdinal = -1;
  let mediaOrdinal = -1;
  await page.route('**/api/v1/documents/*/playback/sessions', async (route) => {
    preparations += 1;
    if (preparationHeld) return route.continue();
    preparedOrdinal = route.request().postDataJSON().ordinal;
    const response = await route.fetch();
    resumedSessionId = (await response.json() as PlaybackSessionResponse).sessionId;
    preparationHeld = true;
    await preparationGate;
    await route.fulfill({ response });
  });
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (preparationHeld && mediaOrdinal < 0 && /\/tts-playback\/sessions\/[^/]+\/audio$/.test(url.pathname)) {
      mediaOrdinal = Number(url.searchParams.get('fromOrdinal'));
    }
    if (request.method() === 'POST' && /\/api\/v1\/documents\/[^/]+\/playback\/sessions\/[^/]+\/cursor$/.test(url.pathname)) {
      const body = request.postDataJSON();
      if (body.playbackActive === true && activationOrdinal < 0) activationOrdinal = body.ordinal;
    }
  });
  await playButton.click();
  await expect.poll(() => preparationHeld).toBe(true);
  await expect(loadingButton).toBeVisible();
  expect(Number(await position.getAttribute('max'))).toBeGreaterThan(0);
  await position.focus();
  await page.keyboard.press('PageUp');
  const scrubbedAt = await readPlaybackPosition(page);
  await page.getByRole('button', { name: 'Skip forward', exact: true }).click();
  await page.getByRole('button', { name: 'Skip forward', exact: true }).click();
  expect(await readPlaybackPosition(page)).toBeGreaterThan(scrubbedAt);
  // Readiness can stay at zero or full while the browser is loading. Keep
  // showing activity through retargeting, with the user's motion preference.
  await expect(loadingButton.locator('svg').first()).toHaveCSS('animation-name', 'spin');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(loadingButton.locator('svg').first()).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  releasePreparation();
  await expect(pauseButton).toBeVisible({ timeout: 60_000 });
  expect(activationOrdinal).toBeGreaterThan(preparedOrdinal + 1);
  expect(mediaOrdinal).toBe(activationOrdinal);
  expect(resumedSessionId).toBe(session.sessionId);
  const retargetedAt = await readPlaybackPosition(page);
  await expect.poll(() => readPlaybackPosition(page), { timeout: 15_000 }).toBeGreaterThan(retargetedAt + 1);
  await pauseButton.click();
  await expect(playButton).toBeVisible();
  expect(preparations).toBe(1);

  const beforeBrowsing = await readPlaybackPosition(page);
  await page.getByRole('button', { name: 'Next section', exact: true }).click();
  await expect(initialViewportHeading).not.toBeInViewport({ timeout: 15_000 });
  expect(await readPlaybackPosition(page)).toBeCloseTo(beforeBrowsing, 0);
  await expect.poll(async () => Number(await position.getAttribute('max')))
    .toBeGreaterThan(documentDuration * 0.9);
  expect(await readGeneratedSegmentCount(page, session.timelineUrl))
    .toBeGreaterThanOrEqual(settledGeneratedCount);

  // Resume preserves browsing while the same narration timeline advances.
  // Returning rejoins the spoken passage without seeking or re-preparing it.
  await playButton.click();
  await expect(pauseButton).toBeVisible({ timeout: 60_000 });
  const resumedAt = await readPlaybackPosition(page);
  await expect.poll(() => readPlaybackPosition(page), { timeout: 15_000 })
    .toBeGreaterThan(resumedAt + 1);
  await expect(page.getByRole('button', { name: 'Follow narration', exact: true })).toHaveAttribute('aria-pressed', 'false');
  const preparationsBeforeReturn = preparations;
  await page.getByRole('button', { name: 'Return to narration', exact: true }).click();
  await expect.poll(() => readEpubWordHighlight(page), { timeout: 15_000 })
    .not.toBe('');
  expect(preparations).toBe(preparationsBeforeReturn);
  await pauseButton.click();
  await expect(playButton).toBeVisible();

  // The retarget case visits a later chapter. Return through the scrubber so
  // the following responsive-reader checks have their original title page.
  await position.focus();
  await page.keyboard.press('Home');
  await expect(initialViewportHeading).toBeInViewport({ timeout: 15_000 });
}

/** Exercises added silence through the real provider, progressive stream, seeks and word highlighting. */
async function addSilenceBetweenSegments(page: Page) {
  const saved = await page.request.put('/api/user/state/preferences', { data: {
    patch: { voiceCustomization: { pieceCharacterLimit: null, piecePauseMilliseconds: null, blockPauseMilliseconds: 150 } },
    clientUpdatedAtMs: Date.now(),
  } });
  expect(saved.ok()).toBe(true);
  expect((await saved.json()).preferences.voiceCustomization.blockPauseMilliseconds).toBe(150);
}

test('anonymous user controls playback and voices in text documents', async ({ page }) => {
  test.setTimeout(180_000);
  await enterAnonymousLibrary(page);
  await addSilenceBetweenSegments(page);
  const text = await addDocumentFile(page, resolve('tests/files/multilingual-sample.txt'));
  const markdown = await addDocumentFile(page, resolve('tests/files/sample.md'));

  await openReader(page, text);
  await verifyWordOnlyPlayback(page, 'html');
  await startAndCancelPlayback(page);

  const playButton = page.getByRole('button', { name: 'Play', exact: true });
  // Space plays and pauses from the document as well as from the button.
  await page.getByRole('region', { name: 'Document text', exact: true }).focus();
  await page.keyboard.press('Space');
  await expect(
    page.getByRole('button', { name: 'Cancel playback loading', exact: true })
      .or(page.getByRole('button', { name: 'Pause', exact: true })),
  ).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press('Space');
  await expect(playButton).toBeVisible();

  const voiceButton = page.getByRole('button', { name: /^Voice: / }).first();
  const initialVoiceLabel = await voiceButton.getAttribute('aria-label');
  expect(initialVoiceLabel).toBeTruthy();

  // Voice and model speed regenerate audio, so the voice panel edits a draft
  // that only Apply commits. Discard leaves the voice alone.
  await voiceButton.click();
  const voicePanel = page.getByRole('dialog', { name: 'Voice', exact: true });
  await expect(voicePanel.getByRole('heading', { name: 'Voice', exact: true })).toBeVisible();
  const alternativeVoiceRow = voicePanel.getByRole('group').getByRole('button', { pressed: false })
    .filter({ hasText: /\S/ }).first();
  const alternativeVoice = (await alternativeVoiceRow.textContent())?.trim();
  expect(alternativeVoice).toBeTruthy();
  await alternativeVoiceRow.click();
  const pendingChanges = voicePanel.getByRole('region', { name: 'Pending voice changes' });
  await expect(pendingChanges).toContainText(alternativeVoice!);
  await pendingChanges.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(pendingChanges).toBeHidden();
  await expect(voiceButton).toHaveAttribute('aria-label', initialVoiceLabel!);

  await voicePanel.getByRole('button', { name: alternativeVoice!, exact: true }).click();
  await pendingChanges.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(pendingChanges).toBeHidden();
  await expect(voiceButton).not.toHaveAttribute('aria-label', initialVoiceLabel!);
  await expect(playButton).toBeEnabled({ timeout: 60_000 });

  // Closing the panel discards an unapplied model speed.
  const modelSpeed = voicePanel.getByRole('slider', { name: 'Model speed', exact: true });
  await modelSpeed.focus();
  await modelSpeed.press('ArrowRight');
  await expect(pendingChanges).toContainText('Speed 1x → 1.1x');
  await voicePanel.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(voicePanel).toBeHidden();
  await voiceButton.click();
  // Keyboard input does not wait for the sliding panel's inert controls. The
  // panel focuses Close once they are ready.
  await expect(voicePanel.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
  await expect(modelSpeed).toHaveValue('1');
  await expect(pendingChanges).toBeHidden();
  await modelSpeed.focus();
  await expect(modelSpeed).toBeFocused();
  await modelSpeed.press('ArrowRight');
  await expect(pendingChanges).toContainText('Speed 1x → 1.1x');
  await pendingChanges.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(voiceButton).toHaveAttribute('aria-label', / · 1\.1x$/);
  const changedVoiceLabel = await voiceButton.getAttribute('aria-label');
  expect(changedVoiceLabel).toBeTruthy();
  await expect(voicePanel.getByText('This book has its own voice settings.', { exact: true })).toBeVisible();
  await voicePanel.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(voicePanel).toBeHidden();
  await expect(playButton).toBeEnabled({ timeout: 60_000 });

  // Player speed is instant and stays in the dock.
  await page.getByRole('button', { name: 'Playback speed 1x', exact: true }).click();
  const audioSpeed = page.getByRole('slider', { name: 'Audio player speed', exact: true });
  await expect(audioSpeed).toBeVisible();
  await audioSpeed.focus();
  await audioSpeed.press('ArrowRight');
  await expect(page.getByRole('button', { name: 'Playback speed 1.1x', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  await startAndCancelPlayback(page);

  // Advanced settings draft until Save; cancelling regeneration leaves the
  // current plan intact and Discard restores the inherited value.
  await chooseReaderMenu(page, 'Reader settings');
  const readerSettings = page.getByLabel('Document settings');
  await readerSettings.getByRole('button', { name: 'Advanced', exact: true }).click();
  const segmentLength = readerSettings.getByRole('combobox', { name: 'Max segment length', exact: true });
  // textContent is what toHaveText compares. WebKit's innerText omits text
  // while the card is still clipped at the start of its opening transition.
  await expect(segmentLength).toHaveText(/^\d+ characters$/);
  const initialSegmentLength = (await segmentLength.textContent())!;
  await segmentLength.click();
  await page.getByRole('option', { name: '600 characters', exact: true }).click();
  await readerSettings.getByRole('button', { name: 'Save', exact: true }).click();
  const segmentDialog = page
    .getByTestId('confirm-dialog-panel')
    .filter({ has: page.getByRole('heading', { name: 'Change advanced settings?', exact: true }) });
  await expect(segmentDialog).toHaveCSS('opacity', '1');
  await segmentDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(segmentDialog).toBeHidden();
  await expect(segmentLength).toHaveText('600 characters');
  await readerSettings.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(segmentLength).toHaveText(initialSegmentLength);
  await page.keyboard.press('Escape');

  await page.reload();
  await expect(
    page.getByRole('heading', { name: 'multilingual-sample.txt', exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('button', { name: changedVoiceLabel!, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Playback speed 1.1x', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeEnabled({
    timeout: 30_000,
  });
  await openReader(page, markdown);
  // The voice picked in the reader belongs to that book; others keep the default.
  await expect(page.getByRole('button', { name: initialVoiceLabel!, exact: true })).toBeVisible();
  await startAndCancelPlayback(page);
});

test('book EQ changes the real playback graph without replacing the narration session', async ({ page }) => {
  test.setTimeout(120_000);
  // Observe the actual Web Audio filters without altering the graph or media.
  await page.addInitScript(() => {
    const nodes: BiquadFilterNode[] = [];
    const original = BaseAudioContext.prototype.createBiquadFilter;
    BaseAudioContext.prototype.createBiquadFilter = function () {
      const node = original.call(this);
      nodes.push(node);
      return node;
    };
    Object.defineProperty(window, 'testNarrationFilters', { value: nodes });
  });
  const lowShelf = () => page.evaluate(() => {
    const nodes = (window as unknown as { testNarrationFilters: BiquadFilterNode[] }).testNarrationFilters;
    return nodes.filter(node => node.type === 'lowshelf').at(-1)?.gain.value ?? null;
  });
  const eqSaved = (check: (value: Record<string, unknown>) => boolean) => page.waitForResponse(response => {
    const request = response.request();
    if (request.method() !== 'PATCH' || !/^\/api\/documents\/[^/]+\/settings$/.test(new URL(request.url()).pathname)) return false;
    const overrides = request.postDataJSON().settings?.playbackEq;
    return overrides && response.ok() && check(overrides);
  });
  await enterAnonymousLibrary(page);
  const first = await addDocumentFile(page, resolve('tests/files/multilingual-sample.txt'));
  const second = await addDocumentFile(page, resolve('tests/files/sample.md'));
  await openReader(page, first);
  const dialog = page.getByRole('dialog', { name: 'Document settings', exact: true });
  await chooseReaderMenu(page, 'Reader settings');
  await dialog.getByRole('button', { name: 'Advanced', exact: true }).click();
  const eq = dialog.getByRole('switch', { name: 'Playback EQ', exact: true });
  await expect(eq).toHaveAttribute('aria-checked', 'false');
  const enabled = eqSaved(value => value.enabled === true);
  await eq.click();
  await enabled;
  const low = dialog.getByRole('slider', { name: 'Low EQ gain', exact: true });
  const initialGain = eqSaved(value => value.lowDb === 2);
  await low.press('ArrowRight');
  await low.press('ArrowRight');
  await initialGain;
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  const play = page.getByRole('button', { name: 'Play', exact: true });
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  const started = playbackSessionCreated(page);
  await play.click();
  await started;
  await expectPlaybackAdvancing(page);
  await expect.poll(lowShelf).toBeCloseTo(2, 1);
  let restarted = 0;
  let replanned = 0;
  const watch = (request: import('@playwright/test').Request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (/^\/api\/v1\/documents\/[^/]+\/playback\/sessions$/.test(path)) restarted += 1;
    if (/^\/api\/documents\/[^/]+\/reader-bootstrap$/.test(path)) replanned += 1;
  };
  page.on('request', watch);
  await chooseReaderMenu(page, 'Reader settings');
  await dialog.getByRole('button', { name: 'Advanced', exact: true }).click();
  const changed = eqSaved(value => value.lowDb === 3);
  await low.press('ArrowRight');
  await changed;
  await expect.poll(lowShelf).toBeCloseTo(3, 1);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expectPlaybackAdvancing(page);
  expect(restarted).toBe(0);
  expect(replanned).toBe(0);
  page.off('request', watch);
  await pause.click();

  // The next book still has the app's disabled EQ, and does not acquire the graph.
  await openReader(page, second);
  await play.click();
  await expectPlaybackAdvancing(page);
  expect(await lowShelf()).toBeNull();
  await pause.click();
});

test('anonymous user controls EPUB playback', async ({ page }) => {
  test.setTimeout(240_000);
  await enterAnonymousLibrary(page);
  await addSilenceBetweenSegments(page);
  await openReader(page, await addDocumentFile(page, resolve('tests/files/sample.epub')));
  const bookTitle = page.frameLocator('iframe').getByRole('heading', {
    name: 'The Wonderful Wizard of Oz',
    exact: true,
  });
  await expect(bookTitle).toBeVisible();
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();

  await verifyEpubPlayback(page);
});

test('anonymous user controls PDF and DOCX playback and clears its audio', async ({ page }) => {
  test.setTimeout(240_000);
  await enterAnonymousLibrary(page);
  await addSilenceBetweenSegments(page);
  const pdf = await addDocumentFile(page, resolve('tests/files/sample.pdf'));
  const convertedDocx = await addDocumentFile(page, resolve('tests/files/sample.docx'));
  expect(convertedDocx.id).not.toBe(pdf.id);

  await openReader(page, pdf);
  await verifyWordOnlyPlayback(page, 'pdf');
  await verifyStaleReaderRecovery(page);
  await startAndCancelPlayback(page);

  await openReader(page, convertedDocx);
  await startAndCancelPlayback(page);

  const usageResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/tts/storage');
  await page.goto('/app/settings?section=storage');
  const usage = await (await usageResponse).json();
  expect(usage.audioBytes).toBeGreaterThan(0);
  expect(usage.totalBytes).toBe(usage.documentBytes + usage.audioBytes);
  await expect(page.getByText('Total storage', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Delete all audio', exact: true }).click();
  const refreshedQuota = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/me');
  await page.getByRole('dialog', { name: 'Delete all audio?', exact: true }).getByRole('button', { name: 'Delete all audio', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Deleted audio for' })).toBeVisible();
  expect((await (await refreshedQuota).json()).computeLimits.allowed).toBe(true);
  const cleared = await (await page.request.get('/api/tts/storage')).json();
  expect(cleared.audioBytes).toBe(0);
  expect(cleared.documentBytes).toBe(usage.documentBytes);
});
