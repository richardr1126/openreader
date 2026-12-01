# Vitest refactor

Planned on a branch named `vitest-refactor`; the larger of the two test PRs.
`knowledge-docs/VITEST_ISSUES.md` lists the specific tests that do not yet
prove anything; this file is the plan.

## Where the suite stands (2026-11-30)

- 2053 tests in 280 files: 212 app files (`tests/unit/**/*.vitest.spec.ts`,
  about 27,000 lines) and 68 worker files
  (`packages/compute-worker/tests/{unit,api,compute}`, about 12,700 lines),
  in three projects in `vitest.config.mts`.
- 76 app files use `vi.mock`. The worker tests its NATS code against
  hand-written in-memory fakes (`reader-presence`, `jetstream-adapters`,
  the `tts-playback-*` and `playback-audio-layout` tests).
- The largest files: `audiobooks-routes` (1435 lines),
  `server-state-architecture` (863), `playback-storage` (807),
  `playback-audio-first` (780), `routes` (757) and `runtime-seed-json` (687).

## Rule

A test must fail when the code it covers is reverted or broken. A test that
passes either way is rewritten against something real or deleted. Fewer,
stronger tests are the goal; the count may go down.

## Plan

1. **Real NATS harness.** A worker `globalSetup` starts `nats-server -js` on a
   free port with a temporary store directory, shares its URL with the tests,
   and stops it afterwards. Reuse the binary already pinned by SHA-256 in
   `desktop/runtime-binaries.json` (v2.11.17, including linux-x64 for CI)
   rather than adding a dependency. Each test uses its own bucket or subject
   prefix, so files stay parallel.
2. **Replace the NATS fakes.** Move the worker's NATS tests onto the harness
   and delete the fakes. Real KV revisions, TTLs, queue groups and request
   fan-out then decide the outcome. Add the reader approval fan-out test from
   `VITEST_ISSUES.md`.
3. **Audit the mock-heavy app tests.** Start with the 76 files that use
   `vi.mock`. Prefer the migrated temporary SQLite database and real route
   handlers over mocked modules. For each test, revert or break the covered
   code briefly and check that the test fails. Mutation testing is a later
   option only if manual checks prove too slow; do not add a library before
   that is shown.
4. **Large files.** Split by ownership, not line count, and merge duplicate
   cases. Moving tests to a new file is not itself simplification.
5. **Measure.** Record suite time and test count before and after, and the
   number of fakes and mocks removed.

Keep: the migrated temporary SQLite database (never `docstore/` or
`POSTGRES_URL`), the three projects, and the boundary checks. Subagents
auditing files in parallel must not run Playwright or start a stack.

## Done when

- No hand-written NATS fake remains in the worker tests.
- Every audited file passes the revert check, and `VITEST_ISSUES.md` is empty.
- The full Vitest suite and the full Playwright matrix pass, and CI passes.
- The `AGENTS.md` test-count checkpoint is updated.
- Anything that stays true (the harness, the revert rule) moves into
  `CODEBASE_CONVENTIONS.md`, and `VITEST_ISSUES.md` and this file are deleted.
