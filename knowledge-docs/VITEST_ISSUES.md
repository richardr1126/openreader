# Vitest issues

Inputs for the planned Vitest refactor. The suite is large (2053 tests as of
2026-11-30), and the goal is that every test proves behavior: it fails when
the code it covers is reverted or broken. A test that passes either way
should be rewritten against something real or deleted.

## Hand-written NATS fakes

The worker's NATS code is tested against in-memory stand-ins that model only
what each test needs, so behavior that depends on real NATS semantics goes
unproven.

- `packages/compute-worker/tests/unit/reader-presence.test.ts`: an in-memory
  core NATS stands in for subjects, queue groups and no-responder replies. It
  models no delivery latency between connections.
- KV revision semantics (`create`, `update` at a revision, `purge` with
  `previousSeq`), TTLs and queue groups are reimplemented by the fake, so
  tests can pass on behavior real NATS would reject.

Proposed fix: a Vitest `globalSetup` that starts a light `nats-server -js`
on a free port with a temporary store directory, shares its URL with the
tests and stops it afterwards. The binary is already pinned by SHA-256 in
`desktop/runtime-binaries.json` (v2.11.17), so the harness can reuse that
download instead of adding a dependency. Each test uses its own bucket or
subject prefix, so files stay parallel. The in-memory fakes then go.

## No component harness

Vitest has no DOM environment for app components, so behaviour that lives in
an effect or an event stream's callbacks goes unproven:

- `src/components/doclist/DocumentPreview.tsx`: when the cover's event stream
  gives up (the operation finished or was replaced while it reconnected), the
  tile checks the cover's status once more before falling back to the icon.
- `src/components/reader/ReaderNavigationSidebars.tsx`: a ⌘F request to focus
  Find in book that the panel did not take ends when the panel closes, so a
  later Contents open keeps focus on Close.
- `src/components/doclist/useDocumentListController.ts`: a view chosen while
  saved settings load is dropped, not saved, if the account changes before
  they arrive. A browser test can't switch accounts while the library stays
  mounted.

Proposed fix: a `happy-dom` Vitest project for `*.dom.vitest.spec.tsx` files
with Testing Library, faking `subscribeDocumentPreviewEvents` and
`getDocumentPreviewStatus` at the module boundary.
