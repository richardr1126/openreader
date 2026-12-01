# Known E2E Flakes

Open intermittent Playwright failures that are confirmed or suspected to
predate the change that first hit them. Each entry says whether it has been
reproduced on `main`: a confirmed one predates that change, while an unchecked
one is only suspected to and should be checked there before it is
root-caused. Each is a
product bug to root-cause, not a test to retry or loosen (CI runs with
`failOnFlakyTests`). Entries name tests and helpers rather than line numbers,
which drift. Remove an entry once its fix lands.

**Follow-up agreed for reader annotations PR #253:** resolve these failures in
a separate E2E stability PR using the
[plan in prs/e2e-stability.md](prs/e2e-stability.md).
Reproduction on `main` establishes that a failure predates that change; it does
not make the failure acceptable. Verify the browser/display-sleep leads first,
then root-cause each remaining case. Remove this file and update its references
once all cases are fixed and the plan's repeated-run validation passes. No
dependency, runner, assertion or retry changes are part of this documentation
follow-up.

## Local WebKit page and interaction stalls

- **First logged:** 2026-11-30, while validating reader annotations.
- **Reproduces on `main`:** at `8ffcd472`, the unchanged keyboard,
  signed-out-visit and reader-appearance journeys produced 11 failures and
  2 passes, including bootstrap, with `pnpm exec playwright test
  tests/e2e/keyboard-accessibility.spec.ts tests/e2e/signed-out-visit.spec.ts
  tests/e2e/reader-appearance.spec.ts --project=webkit --repeat-each=3`.
- **Failure modes:** clicking Close changelog stalls waiting for a stable
  element before a reader opens; guest navigation stays on sign-in; page
  navigation and reader opening time out. The feature-branch full matrix also
  saw `browserContext.newPage` report that its target had closed. The app's
  unauthenticated session endpoint still returned HTTP 200 in about 30 ms.
- **Environment:** macOS 27, existing Chromium/WebKit matrix and 50% workers.
  Native computer use reported the Mac locked during the failures. Its relation
  to the WebKit stalls is unconfirmed; native inspection requires an unlock.
- **Status:** open. Local WebKit validation is limited until this reproducer
  can run normally. No test assertions, retries or browser projects were changed.

## WebKit playback journey

- **Test:** `tests/e2e/playback-controls.spec.ts`, "anonymous user controls
  playback across every accepted document journey", project `playback-webkit`
  (local only; true playback does not run in CI).
- **First logged:** 2026-11-28, while validating #248's fix.
- **Reproduces on `main`:** at `5bd68c96`, 3 of 4 runs failed with
  `pnpm test:e2e --project=playback-webkit --repeat-each=4`. On the first fix
  branch (#249), 6 of 15 runs failed with the same modes, so it predates the fix.
- **Failure modes:**
  1. `verifyEpubPlayback`: after "Return to narration" the EPUB word
     highlight stays empty for 15 seconds.
  2. `verifyWordOnlyPlayback`: after Play on the PDF, Pause never
     appears within 60 seconds. The trace shows the session created, two
     `/timeline?minOrdinal=0` reads, then only `/cursor` heartbeats every four
     seconds and no audio request.
  3. Seen once: in the voice panel step, the pending voice changes never show
     `Speed 1x → 1.1x`.
  4. `verifyStaleReaderRecovery`: after the other tab redoes the layout, the
     stale tab's audiobook export shows Idle instead of "The document's page
     layout changed since this tab opened it." The lookup returned `idle` with
     no operation. Seen about 1 in 3 to 6 runs on
     `feat/opt-in-layout-updates`, and on `main`: 1 of 4 runs failed at
     `f20073c2` in `playback-chromium` (`--repeat-each=4`). Unconfirmed
     cause: under load, the redo parse is still running when the stale tab
     looks, so the old layout is still current.
- **Chromium too:** mode 2 also fails in `playback-chromium`, on the TXT
  (`verifyWordOnlyPlayback(page, 'html')`): Pause never appears, or no word
  highlight within 15 seconds. 2 of 2 runs failed at `5bd68c96` with
  `pnpm exec playwright test tests/e2e/playback-controls.spec.ts
  --project=playback-chromium --repeat-each=2`, so it predates the
  reader-context branch. It failed again in the full matrix after rebasing onto
  `8193c5ba`.
- **Repeating it alone:** `pnpm exec playwright test --project=playback-webkit
  --repeat-each 3`. Passing `--project` to `pnpm test:e2e` still runs the whole
  matrix. Copy `tests/results` away straight after a failing run, because the
  next run overwrites it.
- **Diagnosing:** add `stdout: 'pipe'` to `webServer` in `playwright.config.ts`
  temporarily to see worker logs, and revert it afterwards. Do not set
  `DEBUG=pw:webserver`: `weed mini` parses `DEBUG` and exits. Traces land in
  `tests/results/<test>/trace.zip`, with requests in `0-trace.network`.
- **Status:** open.

## WebKit EPUB reader opening

- **Test:** `tests/e2e/epub-reader.spec.ts`, "anonymous user opens an EPUB
  and reads its visible book content", project `webkit`.
- **First logged:** 2026-11-28, while validating #248's fix.
- **Reproduces on `main`:** not yet checked. The test exercises no audiobook or
  reparse code; it failed once in the full matrix (106 passed, 1 failed) and
  passed 4 of 4 runs alone with `--repeat-each=4`, so it appears under parallel
  load.
- **Failure mode:** after opening `sample.epub`, the reader heading
  `sample.epub` never appears within 60 seconds.
- **Status:** open. Confirm on `main` under the full matrix before root-causing.
