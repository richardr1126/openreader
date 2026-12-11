# Codebase Conventions

How code is removed, split and kept compatible, plus settled ownership
decisions that have no other home. The architecture boundaries themselves are in
`AGENTS.md` and the other documents in this folder.

## Removing a path

When an endpoint or runtime path is retired, remove all of these in the same
change:

- the route implementation and its request/response schema;
- app and worker protocol types;
- the client method and every caller;
- the OpenAPI entry and generated client surface (regenerate with
  `pnpm compute:openapi:generate` and commit the result with the source change);
- route-map and contract assertions;
- tests that only cover the retired behavior;
- active documentation and environment or configuration references.

A negative regression assertion may stay when it protects an important hard
cut, but it should not pin an obsolete replacement in place.

## Splitting files

Split a file when it holds several independently testable responsibilities or
domain owners: one domain's routes, one worker job kind, one lifecycle
controller, one settings panel with its mutations, one persisted-state adapter,
one storage or configuration concern. A long algorithm with cohesive state stays
whole.

Do not split by line count, add thin wrappers with no ownership or testing
benefit, split state that must stay synchronized into separate React sources of
truth, or duplicate parsing, validation or storage logic. Prefer small
composition roots over broad barrel files, keep React providers to the smallest
stable consumer surface, and keep operation-key parsing beside its
construction. Generated code, frozen versioned docs, migration history and
model code are never size debt.

Keep structural moves separate from dead-code deletion and from behavior
changes, and cover complex logic with tests before moving it.

## Runtime seeds and worker settings

Runtime seeds fill missing rows only. Scheduled task seeds use registry keys
and the same editable settings validation as Maintenance, then insert before
the scheduler fills in defaults. Existing rows are never rewritten.

Put operator-editable generation, cache and job policy in admin settings.
The worker refreshes explicit stored overrides through the existing compute
policy broker; legacy worker environment values remain fallbacks, not a competing
configuration source. Keep connection, secret and startup infrastructure
settings in the environment. Changing sign-in provider configuration is a
separate auth design, not a runtime seed change.

## Development startup

Bootstrap owns the complete `pnpm dev` service lifecycle. Its embedded worker
runs through the worker's installed `tsx watch` CLI, watching worker `src/`
(including thread entrypoints and assets) and the shared `tts/src/` and
`runtime-config/src/` trees. Worker edits restart only the worker; Next keeps
its own Fast Refresh lifecycle. Generated `dist/`, application sources and
runtime data stay outside the worker's explicit watches.

The development watcher and its worker share a process group on POSIX so
bootstrap can stop both on shutdown, including forced termination. Production,
Docker and desktop starts run built JavaScript without watching. An explicitly
configured external worker remains outside bootstrap's lifecycle.

On source edits, tsx gives the worker five seconds to exit before forcing a
restart. Durable work follows the existing JetStream redelivery and artifact
publication contracts in `COMPUTE_LIMITS.md`; development does not add a separate
queue or retry policy. On Windows, bootstrap stops the source worker's entire
process tree with the built-in `taskkill /t /f`, because a Windows termination
signal cannot run the watcher's forwarding handlers.
The development-only IPC preloader runs in both tsx and the source worker.
If bootstrap exits before cleanup can run (for example, a terminal hangup),
losing its IPC channel stops tsx; losing the watcher also stops the worker.
This is independent of process-tree cleanup. POSIX gives processes time to
shut down, and repeat signals do not interrupt the worker's cleanup.

For a manual smoke test, use the documented Compose setup or the owner's
`pnpm build` then `pnpm start` flow. Keep manual and Playwright stacks separate.
Start the manual stack from the shell, then open its URL in the browser.

## Deployment and docs

- The app and the Fumadocs site (`docs-site/`, a separate pnpm project) deploy
  from `main` through separate Vercel projects. Use `pnpm docs:dev` or
  `pnpm docs:build` for the docs. The external Railway worker is redeployed
  separately from the GHCR `main` image. The Docker publish workflow can publish
  branch-tagged `main` images with `use_latest_tag=false`.
- Vercel compares against the previous deployed SHA. The app ignores
  `docs-site/` and `knowledge-docs/`; the docs project checks only its own
  tree. A redeploy after an env-only change can be skipped. If an approved
  manual deploy is needed, deploy an archive of the tracked ref, not a live
  checkout containing env files or `docstore/`.
- Docs routes are served at the root. Preserve redirects and heading anchors
  for links shipped in the app, Desktop, and README (for example,
  `/reference/mcp#connect-a-client`). The generated OpenAPI and MCP JSON are
  checked by Vitest. Keep the installed-app changelog feed's cross-origin
  headers and ten-minute revalidation. The versions through 5.5.4 use the
  frozen GitHub Pages site; don't redeploy it or give it a custom domain.

## UI conventions

Use the existing native dialog components (`ModalFrame` and `DrawerFrame`).
An open modal makes the rest of the page inert, so render actionable errors
inside it. Use `AboveModals` for toasts that must remain visible above dialogs.
Extend the existing admin system check and onboarding surface for new health
checks instead of creating another setup wizard.

## Compatibility register

Every retained compatibility path has an owner, a reason and a removal
condition. Words such as `legacy` or `deprecated` are not reasons to delete
something on their own. Reviewed 2026-11-30; v5.0.0 shipped 2026-09-17.

| Path | Reason | Removal condition | State |
|---|---|---|---|
| v4 storage decommission (`runV4Decommission`), frozen migration history and versioned docs | Migrates v4 object layouts and preserves released documentation | Kept permanently as migration history | Keep |
| `S3_ENDPOINT` fallback (`resolveStorageTransport` in `packages/runtime-config/src/storage-transport.mjs`, `runV4Decommission`, the `s3-endpoint` system check, v4 upgrade notice) | v5.0.0 shipped honouring it in place of an unset `S3_INTERNAL_ENDPOINT` or `S3_PUBLIC_ENDPOINT`, so released installs still depend on it. Embedded storage runs on loopback and ignores it. Maintenance and the admin setup check ask admins to replace it | A major version drops it, with the upgrade guide saying so | Keep |
| Safari PDF.js legacy build (`src/lib/client/pdf.ts`) | Safari 18 and earlier need the legacy build | Supported Safari baseline drops 18 and standard-build PDF E2E passes on the oldest supported Safari | Keep |
| Provider preference normalization (`src/lib/server/user/preferences-normalize.ts`) | Converts stored built-in/sentinel selections to shared providers | A migration rewrites those values and the oldest supported snapshot no longer has them | Keep |
| Legacy filesystem claim cleanup (`src/lib/server/user/legacy-fs-claim-cleanup.ts`) | Claims can still meet pre-server-storage filesystem records | The upgrade floor excludes filesystem-backed user data | Keep |
| Non-EPUB TTS locator `location`/`page` fields | PDF and HTML plans still use them | A versioned plan migration moves every persisted plan to typed locator fields | Keep |
| Historical `defaultTtsProvider` / `defaultTtsModel` row cleanup (admin seed) | Removes env-seed settings that conflict with provider-owned defaults | The upgrade floor guarantees a migration deleted those rows | Keep |

When a condition is met, remove the path as described above and update this
table in the same change.

Not compatibility paths, so not listed: the `API_BASE` / `API_KEY` /
`API_MODEL_NAME` first-provider seed (`src/lib/server/admin/seed.ts`) is a
documented way to configure a fresh install; the misaki `isTitleCaseWord` helper
is part of a model port; `WORKER_OPERATION_COMPUTE_ACTION` exists for its
compile-time `satisfies` check.

## Settled ownership

- **Uploads:** `useDocumentUploads` is the one client lifecycle owner. File,
  created-document, web-import, drag-and-drop and server-library uploads all go
  through it. The browser uploads to object storage through `XMLHttpRequest`
  (actual bytes, at most three at once); the short prepare and finalize
  requests stay with Next. DOCX conversion reports worker `fetching`,
  `converting` and `uploading` phases through the operation SSE proxy into the
  same status model. There is no polling and no second progress source.
- **Reading position:** progress and bookmarks store only the playback segment
  cursor (`segment_key`, `segment_ordinal`). Migration `0021_ios_parity`
  rewrote older positions once, so no runtime position-token parsing remains.
- **Client IDs:** browser code creates IDs with `createClientId`
  (`src/lib/client/id.ts`), never `crypto.randomUUID` directly. The browser
  only provides `randomUUID` on HTTPS or localhost, so a self-hosted instance
  opened at a plain-HTTP LAN address would fail; the helper falls back to
  `crypto.getRandomValues`.
- **Chapters:** `deriveChapters` in `packages/tts/src/chapters.ts` is the one
  owner of chapter titles and ranges for the reader contents, the v1/MCP
  chapters listing and audiobook chapter names. It lives in `@openreader/tts`
  because the worker image only contains `packages/`; worker code must never
  import from the app's `src/`.
