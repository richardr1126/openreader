# E2E stability

Planned on a branch named `e2e-stability`. It resolves every case in
`knowledge-docs/KNOWN_E2E_FLAKES.md`, which stays the record of the failures
themselves; this file is the plan. Reader annotations PR
[#253](https://github.com/richardr1126/openreader/pull/253) recorded failures
reproduced on unchanged `main`; it did not fix them or accept them as permanent
exceptions.

## Plan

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
5. Remove resolved entries as fixes land. Diagnose any additional failure
   before expanding the scope.

## Notes from #257

- The reader-context branch ran the full matrix clean (125 passed) several
  times late on 2026-11-30, while an earlier run overlapping another Playwright
  stack failed playback with "Preparing audio…" timeouts. Rule out a second
  stack on 3003 before treating a failure as a flake.
- CI dependency installation has failed on network downloads
  (`ffmpeg-static` on Windows, `onnxruntime-node`'s postinstall on Ubuntu).
  Those are not test flakes; if they keep recurring, caching those downloads
  belongs in the Vitest workflow, not here.

## Done when

- Every entry in `KNOWN_E2E_FLAKES.md` is fixed, the repeated-run bar in step 4
  passes, and CI passes.
- `KNOWN_E2E_FLAKES.md` and this file are deleted, and references to them
  (`AGENTS.md`, `BROWSER_TESTING.md`) are updated.
  Anything that stays true, such as how to diagnose a WebKit stall, moves into
  `BROWSER_TESTING.md`.
