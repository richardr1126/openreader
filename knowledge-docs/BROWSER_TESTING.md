# Browser Testing

How the Playwright suite is written and run. The suite was rebuilt from a clean
slate in 2026: no old spec, helper, selector or wait was carried over.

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
  upstream fix is confirmed with the owner. Don't replace the local matrix
  with Linux or Docker as a workaround.
- True generation and playback is four journeys per browser: text, EPUB,
  PDF with DOCX, and book EQ applied to the live audio graph without replacing
  the narration session (`playback-controls.spec.ts`, projects `playback-chromium`
  and `playback-webkit`). Each project has `workers: 1`, so a browser runs one
  playback journey at a time. These projects are local-only: CI has no TTS
  service.
- Playwright owns its stack (`pnpm build`, then `pnpm start` on port 3003, with
  state under `tests/results/runtime`). Never start a manual stack alongside
  it, and confirm port 3003 is free afterwards.
- The full local browser suite needs a reachable speech server for the playback
  projects. Without `API_BASE`, Playwright uses an unused local port; the
  ordinary Chromium and WebKit projects still work without TTS. Use scoped runs
  for diagnosis, then run the full Vitest and browser suites for a changed user
  journey.

## Which suite to run

- `pnpm test:e2e` (with playback) when the change touches anything playback
  rests on: the player, audio and TTS hooks (`src/components/player`,
  `src/hooks/audio`), playback routes, sessions, cursor or tickets, operation
  events/SSE, the worker's TTS and playback jobs
  (`packages/compute-worker/src/jobs/playback`, `packages/tts`), provider or
  voice configuration, document plans, parsing, PDF layout or DOCX conversion,
  the EPUB, PDF or text reader surfaces and word highlighting, the
  authentication boundaries, or startup and runtime configuration. Run it too
  before opening or merging a PR, and when unsure.
- The playback journeys add their documents and settings through the API and
  open readers by address, so they click only what playback owns: the player,
  the reader header and its menu, the document settings dialog, voice and speed
  panels, the storage page's Delete all audio, and confirm dialogs, plus the
  helpers in `tests/e2e/support`. A change to any of these, or to a role, label
  or text the spec or those helpers look up (search them for the old name),
  needs `pnpm test:e2e` too, and the journeys are updated in the same change.
  Keep their setup on the API: library and upload UI belong to core journeys.
- `pnpm test:e2e:core` (the bootstrap setup and the Chromium and WebKit
  journeys, about half the time) for everything else: library looks, styling
  and glass, admin, docs, and features that neither reach playback nor change
  what the playback journeys click through. A skipped journey is not a passed
  one: when a later full run fails, fix it on the branch that broke it.

## CI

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

### Speech setup

Playwright uses a fresh database and its own runtime seed for guest sessions.
It leaves `providers` out of that seed, so the speech provider comes from
`API_BASE`, `API_MODEL_NAME`, and `API_KEY`. Set them together when switching
servers; use `API_KEY=''` for a keyless server. The first `API_BASE` set in the
shell, `.env.local`, or `.env` wins. Only sources with that same URL can supply
the key or model, even if a higher-priority source exports a bare key.

For a manual stack, a runtime seed that includes `providers` (even `[]`) disables
the `API_*` fallback. The fallback only creates a provider when none exists; it
never changes a saved provider or clears its key. Edit existing providers in
**Settings → Admin → Providers**.
