# Vitest issues

Inputs for the planned Vitest refactor. The suite is large (2053 tests as of
2026-11-30), and the goal is that every test proves behavior: it fails when
the code it covers is reverted or broken. A test that passes either way
should be rewritten against something real or deleted.

## Hand-written NATS fakes

The worker's NATS code is tested against in-memory stand-ins that model only
what each test needs, so behavior that depends on real NATS semantics goes
unproven.

- `packages/compute-worker/tests/unit/reader-presence.test.ts`: the fake's
  `request` never reaches the page subscriptions, so the approval fan-out
  (a page that cannot show the sharing question stays silent instead of
  outvoting one that can) has no test. The background-publish race test
  injects a write by patching the fake's `kv.get`; against real KV it would
  just use two clients and revisions.
- KV revision semantics (`create`, `update` at a revision, `purge` with
  `previousSeq`), TTLs and queue groups are reimplemented by the fake, so
  tests can pass on behavior real NATS would reject.

Proposed fix: a Vitest `globalSetup` that starts a light `nats-server -js`
on a free port with a temporary store directory, shares its URL with the
tests and stops it afterwards. The binary is already pinned by SHA-256 in
`desktop/runtime-binaries.json` (v2.11.17), so the harness can reuse that
download instead of adding a dependency. Each test uses its own bucket or
subject prefix, so files stay parallel. The in-memory fakes then go.
