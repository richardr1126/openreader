# OpenReader Agent Guide

This file gives future coding agents the durable context needed to work safely
and effectively in this repository. Read the relevant documents in `knowledge-docs/`
before changing an architectural boundary. Never place passwords, API keys,
database URLs, or other secrets in this file, commits, logs, or PR text.

## Project

OpenReader is a self-host-friendly Next.js document reader with synchronized
text-to-speech playback for EPUB, PDF, TXT, Markdown, and DOCX. It supports
progressive generation, a durable reusable document-audio timeline, word-level
alignment, PDF layout analysis, previews, and audiobook export.

The v5 architecture is a hard redesign, not a compatibility layer over every
intermediate implementation. v5.0.0 has shipped (tagged 2026-09-17), so released
v5 data and behavior now need the same care as v4: do not break stored data or the
documented upgrade path. Still delete superseded code rather than retaining
duplicate logic or dead fallback paths. Preserve released v4 data and the
documented v4-to-v5 upgrade (`docs-site/content/docs/(self-host)/deploy/upgrade-from-v4.mdx`).

The owner creates version bumps, tags, and releases. Do not bump the root package
version or tag a release unless asked.

## Architecture Boundaries

- Next.js is the authenticated control plane. It owns users, sessions, SQL,
  authorization, provider configuration, and bounded operation creation.
- The compute worker is the heavy/long-running data plane. It owns parsing,
  layout analysis, TTS generation/alignment, derived artifacts, and cleanup.
- NATS JetStream carries durable operation/job state and events.
- Object storage is SeaweedFS locally or an S3-compatible service externally.
- The worker must not query the application database. It obtains provider
  execution configuration, and runs the few SQL steps it needs (limits, storage
  usage, maintenance), through the authenticated app-owned broker routes under
  `/api/internal/compute/`.
- Provider credentials must never appear in NATS jobs, operation state, events,
  logs, browser responses, or artifacts.
- Keep the six authentication boundaries distinct:
  1. browser to Next.js: Better Auth session/cookie;
  2. Next.js to worker: `COMPUTE_WORKER_TOKEN`;
  3. client to worker audio, operation events and reader commands: short-lived
     HMAC tickets signed for distinct purposes;
  4. worker to app broker: `COMPUTE_CREDENTIAL_BROKER_TOKEN`;
  5. desktop shell to Next.js: per-launch `DESKTOP_LAUNCH_TOKEN`, exchanged once
     at `POST /api/auth/desktop/session` for a boundary-1 session for the single
     owner. Unset everywhere except the desktop app; the route is then absent.
     Embedded services never receive it (`packages/bootstrap` filters it).
  6. external clients to Next.js v1: OAuth access token, bound to this instance's
     `/api/v1` resource and approved scopes. Cookie session behavior is unchanged;
     OAuth tokens cannot authenticate private/admin routes or worker services.
     MCP has its own `/api/mcp` audience and never accepts a cookie. Disconnecting an app revokes
     its consent and refresh access; JWT verification checks the current grant.
- `installProfile` (`server` | `desktop`, see `knowledge-docs/DESKTOP_SINGLE_OWNER.md`) is a
  derived, presentation-only fact. It must never take part in authorization;
  `pnpm check:install-profile` keeps it out of `src/app/api/**`,
  `src/lib/server/auth/**` and `src/proxy.ts`.
- Existing v4 provider ciphertext remains app-owned and encrypted with
  `AUTH_SECRET`; do not invent a second at-rest key without a complete migration.

Normative architecture and history:

- `knowledge-docs/PLAYBACK_ARCHITECTURE.md`
- `knowledge-docs/READER_BOOTSTRAP.md`
- `knowledge-docs/OPERATION_EVENT_STREAMS.md`
- `knowledge-docs/PDF_LAYOUT.md`
- `knowledge-docs/AUTHENTICATION.md`
- `knowledge-docs/COMPUTE_LIMITS.md`
- `knowledge-docs/CODEBASE_CONVENTIONS.md`
- `knowledge-docs/BROWSER_TESTING.md`
- `knowledge-docs/BROWSER_EXTENSION.md`
- `knowledge-docs/USER_MANAGEMENT_AND_BOOTSTRAP.md`
- `knowledge-docs/DESKTOP_SINGLE_OWNER.md`
- `knowledge-docs/DESKTOP_SHELL.md`
- `knowledge-docs/PUBLIC_API.md`
- `knowledge-docs/READER_AGENT_CONTEXT.md`
- `knowledge-docs/VITEST_ISSUES.md`: tests that do not yet prove behavior, for the Vitest refactor
- `knowledge-docs/prs/`: one file per in-progress or planned PR (see Collaboration Preferences)

## Playback Invariants

Playback behavior matters more than making a test pass or making a file short.
Preserve these contracts:

- A document has one durable canonical playback timeline. Cached/generated
  ranges remain visible and reusable across pause, seek, section changes,
  reloads, and export.
- A seek or resume must not discard the timeline or create a replacement
  playback session merely to restart audio. Refill jobs may change internally,
  but the canonical session/cache identity remains stable.
- Pause, cancellation, and superseded location changes must stop or supersede
  unnecessary forward generation. They must not leave stale generation running.
- Playback should generate far enough ahead to stay smooth under real network
  latency, while remaining responsive to a changed cursor.
- Readiness and progress should use existing SSE state rather than new polling
  loops. Avoid parallel sources of truth.
- The UI must distinguish preparing/loading/buffering from actually playing.
  Never show “playing” during a silent generation wait.
- Word highlighting must follow audio timestamps closely, especially in EPUB.
  PDF highlighting is a useful known-good comparison.
- Audio streaming must remain bounded and backpressure-aware; do not buffer an
  entire document or many whole segments in worker memory.
- Stalled-stream recovery reopens the same session only when the SSE read model
  proves cached audio is available. It must not spin or create new sessions.

The client playback controller was deliberately simplified on `main`: browser
audio lifecycle, seek policy, projection, foreground SSE/cursor ownership, and
recovery have separate owners. Do not reintroduce manual competing processing
flags, independent seek polling, duplicate cursor writers, or scattered teardown.

## Testing Workflow

Commands:

- `pnpm test` runs all Vitest projects on a migrated temporary SQLite database,
  never `docstore/` or `POSTGRES_URL`.
- `pnpm test:e2e` runs the whole Playwright matrix, playback journeys included.
- `pnpm test:e2e:core` runs it without the playback journeys (the bootstrap
  setup and the Chromium and WebKit journeys), about half the time.
- `pnpm exec tsc --noEmit` checks the application.
- `pnpm --dir packages/compute-worker exec tsc --noEmit` checks the worker.
- `pnpm build` is the production build and lint/type gate.
- `pnpm lint:route-errors`, `pnpm check:compute-boundary` and
  `pnpm check:install-profile` enforce boundaries.

Browser tests were rebuilt from a clean slate. For new or changed user journeys:

1. Run the application and inspect the real visible behavior with computer use.
2. Reproduce the journey through user-facing controls.
3. Fix product defects in product code; do not encode a broken state into tests.
4. Add the smallest useful Playwright assertion, preferring roles and labels.
5. Use targeted runs only while diagnosing. Before completion, run the complete
   Vitest suite and the Playwright suite the change calls for (below).

Which Playwright suite to run before a commit:

- `pnpm test:e2e` (with playback) when the change touches anything playback
  rests on: the player, audio and TTS hooks (`src/components/player`,
  `src/hooks/audio`), playback routes, sessions, cursor or tickets, operation
  events/SSE, the worker's TTS and playback jobs (`packages/compute-worker/src/jobs/playback`,
  `packages/tts`), provider or voice configuration, document plans, parsing,
  PDF layout or DOCX conversion, the EPUB, PDF or text reader surfaces and
  word highlighting, the authentication boundaries, or startup and runtime
  configuration. Run it too before opening or merging a PR, and when unsure.
- The playback journeys (`tests/e2e/playback-controls.spec.ts`) add their
  documents and settings through the API and open readers by address, so
  they click only what playback owns: the player, the reader header and its
  menu, the document settings dialog, voice and speed panels, the storage
  page's Delete all audio, and confirm dialogs, plus the helpers in
  `tests/e2e/support`. A change to any of these, or to a role, label or text
  the spec or those helpers look up (search them for the old name), needs
  `pnpm test:e2e` too, and the journeys are updated in the same change. Keep
  their setup on the API: library and upload UI belong to core journeys.
- `pnpm test:e2e:core` for everything else: library looks, styling and glass,
  admin, docs, and features that neither reach playback nor change what the
  playback journeys click through. A skipped journey is not a passed one:
  when a later full run fails, fix it on the branch that broke it.

Current Playwright policy:

- Tests are fully parallel with `workers: '50%'`. Never change this to 100%; it
  can freeze the development machine.
- Chromium and WebKit are enabled.
- Firefox projects remain present but commented out because Playwright Firefox
  hangs at 100% CPU on macOS 27. Do not silently re-enable Firefox, replace the
  local matrix with Linux, or Dockerize it as a workaround. Revisit only after
  confirming an upstream fix with the owner.
- True generation/playback coverage is three journeys per enabled browser (text,
  EPUB, and PDF with DOCX). Each playback project has `workers: 1`, so at most
  one playback journey runs per browser.
- True playback cases do not run in GitHub CI because CI lacks the external TTS
  service; ordinary browser journeys still run there.
- As of 2026-12-14 the expected clean result is 2205 Vitest tests and 173 local
  Playwright cases (171 passed and 2 skipped: bootstrap setup plus Chromium/WebKit
  journeys, including the 6 playback cases; `test:e2e:core` lists 167). Treat the counts as a checkpoint, not a rule preventing
  legitimate new coverage.
- A flaky test is a product bug to root-cause, never to retry or loosen.

## Local Stack Discipline

Port 3003 belongs to one app stack at a time. Duplicate stacks have repeatedly
caused conflicts, high CPU, misleading failures, and overheating.

- Before starting a stack or E2E run, check whether port 3003 is already in use.
- Playwright owns and tears down its own stack. Do not start a manual Compose or
  Next.js stack before `pnpm test:e2e`.
- Never run a manual stack and the Playwright stack simultaneously.
- The owner may already have a Supertonic-compatible TTS server in an iTerm
  window. Do not kill or restart processes you did not start.
- Stop only the exact servers/processes launched for the current task.
- Avoid broad process-killing commands and repeated stack restarts.
- When manual testing is genuinely needed, use the existing Docker Compose
  examples or the owner's normal `pnpm build` then `pnpm start` flow.
- Start that stack from the shell as a background command, then open its URL
  in the browser. Do not use the desktop app's preview server tool or
  `.claude/launch.json`: it stops the session to ask for approval in the
  Documents folder.
- After tests, confirm port 3003 is free. Do not leave background stacks unless
  the owner explicitly asks to smoke-test one.

## Code and Cleanup Preferences

- Prefer deletion and one clear owner over adapters, aliases, compatibility
  layers, duplicate state, or dead code.
- Extract by cohesive ownership, not merely line count. Moving complexity to a
  new file is not itself simplification.
- Do not add a library, state machine framework, schema column, environment
  variable, or architectural layer without demonstrating that it is necessary.
- Ask before a schema addition or migration whose need is not already explicit.
- When replacing a route or protocol, remove its implementation, callers,
  schemas, generated types, tests, and active documentation together.
- Preserve Playwright dependencies, scripts, configuration, and GitHub workflows;
  the suite is active even when individual cases are being replaced.
- Preserve user changes in a dirty worktree. Inspect and checkpoint them before
  broad deletion or refactoring.
- Use `apply_patch` for edits and `rg`/`rg --files` for searches.
- Prefer product fixes over unusual test setup or assertions tailored to bugs.

## Collaboration Preferences

- Be direct about the observed failure, its evidence, and the actual fix. Avoid
  vague status messages or repeatedly saying a test is “some EPUB thing.”
- Do not claim a platform has no fix without verifying it. Do not substitute an
  unwanted workaround for the requested environment.
- Work efficiently: avoid repeated server startups, unnecessary selective runs,
  redundant polling, and live GitHub watchers. Use bounded status checks.
- Explain material architecture or data-model decisions before expanding scope.
- If behavior regressed, compare recent commits and the `knowledge-docs/` documents before
  redesigning it; many playback invariants were solved and documented already.
- Use the browser and logs together for product diagnosis. Production latency and
  event delivery can expose issues that a fast local stack hides.
- Commit only when requested, using a concise conventional message. Before a PR
  merge, inspect all inline/general comments and checks, fix valid findings,
  revalidate, then squash-merge.
- An in-progress or planned PR keeps its plan and remaining work in
  `knowledge-docs/prs/<branch>.md`.
  As part of the PR, before it merges, fold whatever stays true into the parent
  knowledge docs, written as current behavior rather than a log, and delete the
  PR file. Nothing under `knowledge-docs/prs/` should outlive its PR.

## Deployment and Release Workflow

- Production web deploys through Vercel from `main`; the docs are a second
  Vercel project (`openreader-docs`, root directory `docs-site`), production
  from `main` and a preview per PR.
- Each project's `ignoreCommand` skips a build when nothing it serves changed
  since its last successful deployment on that branch (`VERCEL_GIT_PREVIOUS_SHA`):
  the root `vercel.json` ignores `docs-site/` and `knowledge-docs/`, and
  `docs-site/vercel.json` looks only at `docs-site/`. A project with no baseline
  builds. The same check cancels a Redeploy after only an environment variable
  changed: deploy a clean `git archive` of the branch with `vercel deploy`
  instead, never the working tree, which holds `.env` and `docstore/`.
- The external compute worker runs on Railway and is redeployed separately from
  the GHCR `main` image.
- Manual Docker publishing uses `.github/workflows/docker-publish.yml` on ref
  `main` with `use_latest_tag=false`; this publishes branch-tagged `main` images.
- Production database migrations are deliberate owner-coordinated operations.
  Never run them merely because a deployment is pending.
- The owner commonly takes the old production version offline, applies Neon
  migrations, deploys web and worker, smoke-tests production, and only then
  creates the final version bump/tag/release.

## Desktop App

- `desktop/` is a separate pnpm project (Electron + electron-builder) outside the
  root workspace. It stages the Docker image's runtime layout for the host
  platform (`pnpm --dir desktop run stage`, after the production build with
  `OPENREADER_DESKTOP_BUILD_VERSION` set from `desktop/package.json`) and packages it
  (`pnpm --dir desktop package`). See `knowledge-docs/DESKTOP_SHELL.md`.
- The shell adds no server code and no environment variables beyond
  `DESKTOP_LAUNCH_TOKEN`; it configures the runtime through existing settings.
- Bundled binaries are pinned by SHA-256 (`desktop/runtime-binaries.json`,
  `packaging/ffmpeg/manifest.json`). Never ship `.env*` from the checkout.
- The desktop runtime picks free app ports, and bootstrap moves any of
  `weed mini`'s internal ports that are taken, so desktop can run beside a dev
  stack. Keep weed's admin UI off: its server ignores `-ip.bind`.

## Docs Site

- `docs-site/` is a Fumadocs Next.js app and its own pnpm project, so nothing it
  installs reaches the Docker image or the desktop app (`pnpm docs:dev`,
  `pnpm docs:build`; Docs Check runs its typecheck and build).
- Pages live in `content/docs/(guide)`, `(self-host)` and `(api)` and are served
  at the root. Shipped code (`packages/bootstrap`, `desktop/src/menu.mjs`, `src/`)
  and the README link to them, including `/reference/mcp#connect-a-client`: a
  moved page needs a permanent redirect, and a linked heading keeps its ID.
- `/changelog/manifest.json` and the release files it lists are fetched by
  installed apps. They are built from GitHub releases (`src/lib/releases.ts`,
  optional read-only `GITHUB_TOKEN`), refresh every 10 minutes, and must keep
  `Access-Control-Allow-Origin: *`.
- `generated/openapi.json` and `generated/mcp-tools.json` are Vitest file
  snapshots of the public API spec and MCP tool list, so a stale file fails the
  suite and the docs build needs none of the app's dependencies.
- Docs for v5.5.4 and older are the frozen last GitHub Pages deployment of the
  old Docusaurus site. The app rewrites `/v<x.y.z>/…` and `/assets/…` to it and
  lists them under About → Older Versions. Keep that Pages site published, with no
  custom domain and no further deploys.

## Startup Configuration and Upgrades

- `packages/bootstrap` owns startup. `preflight.mjs` reports every configuration
  problem at once and exits; `v4-upgrade.mjs` prints the v4 upgrade notice when a
  pre-v5 database is detected; `runtime-secrets.mjs` derives the playback secret.
- With the embedded worker, `TTS_PLAYBACK_TOKEN_SECRET` is derived from
  `AUTH_SECRET` when unset (an explicit value wins). External workers cannot
  derive it and need the explicit shared value. It only signs short-lived audio
  and reader-stream URLs: rotating it breaks open players and reader streams
  until they reconnect, not cached audio.
- Keep the v4 upgrade page, the bootstrap notice, and the env reference in sync
  when upgrade behavior changes. Never reference pre-v5 storage prefixes from v5
  runtime code; `runV4Decommission` alone owns the legacy purge.
- **Settings → Admin → Maintenance** (`/api/admin/system-check`) is the admin-facing
  health check. Prefer extending it over adding a setup wizard. The `setup` onboarding
  step (`SetupCheckModal`, before the changelog) runs the same check once per app
  version for each admin and opens only when a row is not OK.
- Example Compose files ship local-only defaults for some secrets. Do not add new
  known-default secrets; the slim files generate the broker token at startup.

## Current State

- Public API phases 1 to 5.5 are on `main` (#210, #212, #216; contract in
  `knowledge-docs/PUBLIC_API.md`), and production has every migration through 0029
  (`end_segment_*` bookmark columns for highlights). Main adds 0030 (precise highlights)
  and 0031 (`user_onboarding.setup_check_seen_version`); confirm with the owner
  which are applied before a deploy. Phase 6, the Chrome extension, is still only planned.
- Connected apps and the MCP also run on desktop, managed from a Connected apps
  settings tab (#258); `knowledge-docs/DESKTOP_SINGLE_OWNER.md` has the details.
- `S3_ENDPOINT` is deprecated but still honoured as v4's single endpoint, for
  external storage only: `resolveStorageTransport` uses it for whichever of
  `S3_INTERNAL_ENDPOINT`/`S3_PUBLIC_ENDPOINT` is unset, and Maintenance flags it.
- The MCP at `/api/mcp` is six `gh`-style command tools: one per scope
  (`openreader`, `openreader_docs`, `openreader_audio`, `openreader_reader`,
  `openreader_control`), plus `openreader_delete`, the only destructive one. It never shipped in a release
  before this shape, so no older tool names need keeping.
- Connected apps with `reader:read` see the open reader (`/api/v1/reader`), and
  with `reader:control` move, play or pause it (`/api/v1/reader/commands`; play
  also needs `audio:generate`). Live reader state is
  never stored: the worker asks the open tabs over plain NATS when an app asks;
  `src/lib/server/reader/presence.ts` owns it. See `knowledge-docs/READER_AGENT_CONTEXT.md`.
- Chapters come from the worker-extracted outline (EPUB nav/NCX, PDF bookmarks,
  Markdown headings), stored as a sidecar beside each plan. They serve the reader,
  `GET /documents/{id}/chapters`, MCP `docs chapters` and audiobook titles.
- Audiobooks are listed with `GET /documents/{id}/audiobooks`, stopped with
  `POST .../{audiobookId}/cancel`, and deleted (request and file, never the cached
  segment audio) with `DELETE .../{audiobookId}`.
- Admin settings are the Users, Access, Providers, Features, Limits and
  Maintenance sections (#215); desktop shows Providers under General and
  Features and Maintenance under Advanced.
- UI primitives live in `@openreader/ui` (`packages/ui`, on Base UI), shared by
  the app and the browser extension; see `knowledge-docs/CODEBASE_CONVENTIONS.md`.
- Modals are native `<dialog>` elements through `ModalFrame` and `DrawerFrame` in
  `packages/ui/src/dialog.tsx`; do not reintroduce a library dialog, z-index
  stacking or `afterLeave` sequencing. An open modal makes the page inert, so
  errors a user must act on show inside the dialog. Toasts stay visible above
  modals through `AboveModals` (`packages/ui/src/top-layer.tsx`).
- Each reader is pinned to the PDF parser version it first opened a document
  with, until it chooses Update or redoes the layout, and the layout revision is
  part of plan identity (`knowledge-docs/PDF_LAYOUT.md`). Text in tables and
  charts is kept (#243); PDFs added since then skip it by default, and older
  PDFs keep their earlier skip list (#247).
- Open follow-ups for the owner: whether the full Compose files should require
  worker/broker/playback secrets instead of shipping known defaults, and whether
  to bump the pinned `kokoro-fastapi-cpu:v0.2.4` image in the Compose examples.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
