# Known E2E Flakes

Open intermittent Playwright failures that are confirmed or suspected to
predate the change that first hit them. Each entry says whether it has been
reproduced on `main`: a confirmed one predates that change, while an unchecked
one is only suspected to and should be checked there before it is
root-caused. Each is a
product bug to root-cause, not a test to retry or loosen (CI runs with
`failOnFlakyTests`). Entries name tests and helpers rather than line numbers,
which drift. Remove an entry once its fix lands.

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
     `feat/opt-in-layout-updates`; not yet checked on `main`. Unconfirmed
     cause: under load, the redo parse is still running when the stale tab
     looks, so the old layout is still current.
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
