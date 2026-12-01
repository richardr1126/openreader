# Browser Testing

How the Playwright suite is written and run. The suite was rebuilt from a clean
slate in 2026: no old spec, helper, selector or wait was carried over. Known
intermittent failures are tracked in `KNOWN_E2E_FLAKES.md`.

## Writing a test

Every new browser test starts from the running application, not from source:

1. Start the app with controlled data and perform the journey through the
   visible UI with computer use: click, type, select, use the keyboard, upload
   through the file input, and drag where drag-and-drop is the contract.
   Direct API calls or `page.evaluate(fetch(...))` are not user journeys.
2. Note the controls used (by role and name), route changes, intermediate
   states, the success condition and any failure or recovery state.
3. Decide what belongs in Playwright and what Vitest can own deterministically.
   Backend protocol, hashing, storage, retry and lifecycle logic belong in
   Vitest.
4. Write the smallest test that reproduces the observed journey, run it in
   every enabled browser at once, and fix the product (or the test) at the
   boundary that is actually wrong. Never encode a broken state into a test.

Rules:

- Prefer accessible roles, names, labels and visible text. Use a test ID only
  when the state has no accessible representation. Never use CSS details as
  readiness signals or sleeps as proof that something finished.
- Each test owns its data, uses a unique user and session, and runs alone or
  alongside every other project. Collisions between browsers, users or storage
  prefixes are product or isolation defects, never a reason to serialize.
- Titles say what the user accomplishes. A timeout must report the last visible
  state.
- Keep actions and assertions local to their spec. Extract a helper only when
  at least two accepted tests repeat the same action with the same
  preconditions and result, and only if failures still show the last visible
  state. A helper performs one action or observes one state, never a whole
  journey, and never injects storage, cookies, sessions or API state.
- Today's helpers are `tests/e2e/support/onboarding.ts` (fresh anonymous
  context to an empty library), `upload.ts` (open the library chooser and pick
  files) and `admin.ts`. `anonymous-entry.spec.ts` and `supported-upload.spec.ts`
  keep their journeys inline because those journeys are what they test.
- Flakes are product bugs: reproduce with `--repeat-each` and root-cause them.
  Do not add retries or loosen assertions.

## Running the suite

- `playwright.config.ts` runs fully parallel with `workers: '50%'`. Never raise
  it; 100% can freeze the development machine.
- Projects: a `bootstrap` setup project creates the admin, then `chromium` and
  `webkit` run the ordinary journeys. Firefox projects stay commented out while
  Playwright Firefox hangs at 100% CPU on macOS 27; restore them only after an
  upstream fix is confirmed with the owner.
- True generation and playback is one consolidated journey per browser
  (`playback-controls.spec.ts`, projects `playback-chromium` and
  `playback-webkit`) that covers every accepted document type. These projects
  are local-only: CI has no TTS service.
- Playwright owns its stack (`pnpm build`, then `pnpm start` on port 3003, with
  state under `tests/results/runtime`). Never start a manual stack alongside
  it, and confirm port 3003 is free afterwards.
- CI (`.github/workflows/playwright.yml`) sets `failOnFlakyTests` and two
  retries, so a retry that passes still fails the run. It caches the
  checksum-verified PDF layout model and prepares it before the tests, installs
  `libreoffice-writer-nogui` from Canonical's archive with apt retries, and
  uploads the report and `tests/results/` under a run-attempt-specific artifact
  name, even on failure. Vitest runs in its own workflow.
- Assertions must not depend on OS rendering details: CI LibreOffice paginates
  the DOCX fixture differently from macOS, so the DOCX journey checks for a
  multi-page document rather than a page count.
- For worker logs while diagnosing, temporarily set `stdout: 'pipe'` on
  `webServer`. Do not set `DEBUG=pw:webserver`, because `weed mini` parses
  `DEBUG` and exits. Traces land in `tests/results/<test>/trace.zip`.

## E2E stability follow-up

Reader annotations PR [#253](https://github.com/richardr1126/openreader/pull/253)
records failures reproduced on unchanged `main`; it does not fix or accept them
as permanent exceptions. Resolve the cases in `KNOWN_E2E_FLAKES.md` in a separate
E2E stability PR:

1. Address the browser environment first. Evaluate updating pinned Playwright
   1.62.1 and keeping the display awake only during macOS test runs, without
   changing persistent system settings. Upstream reports describe a
   [display-sleep navigation hang fixed in newer WebKit](https://github.com/microsoft/playwright/issues/42385)
   and a separate [trace-capture issue while the display sleeps](https://github.com/microsoft/playwright/issues/43066).
   These are investigation leads, not confirmed causes of every local failure.
2. Recheck the baseline navigation reproducer and each recorded reader/playback
   failure with traces and app/worker logs. Confirm the currently unverified
   EPUB-opening and stale-layout export failures on `main`. Fix each remaining
   failure in the product, test or runner boundary responsible for it.
3. Preserve Chromium/WebKit coverage, 50% workers, existing assertions and
   timeouts. Do not add retries or hide failures with skips. Keep Firefox
   disabled under the existing policy.
4. Require three consecutive complete local matrix passes, including real
   playback, plus five consecutive WebKit playback journey passes. Complete two
   deep local review/fix rounds and require passing CI before merging.
5. Remove resolved entries as fixes land. Once all recorded cases are resolved,
   remove `KNOWN_E2E_FLAKES.md` and update references to it. The file is a temporary
   diagnostic record, not a growing exemption list. Diagnose any additional
   failure before expanding the follow-up's scope.
