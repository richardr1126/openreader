# OpenReader Agent Guide

OpenReader is a self-hostable document reader with synchronized speech.
Read the relevant reference below before changing an architectural boundary.

## Worktrees and local runs

- When creating a local worktree, copy the main checkout's development `.env`
  if it exists and the new worktree doesn't already have one. Keep it untracked.
  Otherwise use `.env.example` or supply the settings in the shell.
- For fresh test stacks, follow the [speech seed setup](knowledge-docs/BROWSER_TESTING.md#speech-setup).
  For existing providers, change the server, model, and key in Admin → Providers.
- Check port 3003 before starting anything. Playwright starts its own stack;
  never run a manual stack alongside it. Start manual stacks from the shell.
  Stop only what you started, leave the owner's TTS service alone, and confirm
  3003 is free afterward.
- Never expose credentials in commits, PRs, logs, job payloads, events, browser
  responses, or artifacts. Preserve changes already in someone else's worktree.

## Change and verify

- Use `apply_patch` for edits and `rg` for searches. Prefer one owner over
  duplicate logic; remove a retired path and its callers, types, tests and docs
  together. Preserve released data and the supported upgrade path. Ask before
  an unplanned schema change or migration.
- `pnpm test` runs Vitest on temporary SQLite. `pnpm test:e2e` runs Playwright,
  playback journeys included; `pnpm test:e2e:core` skips them.
  Use `pnpm exec tsc --noEmit` for app types and
  `pnpm --dir packages/compute-worker exec tsc --noEmit` for worker types.
  `pnpm build` is the production build and lint/type gate.
- When changing user-facing behavior or setup, check the relevant public guide in `docs-site/` and update it if needed.
- For changed browser behavior, reproduce the journey through the real UI
  before writing the test. Run the full Vitest suite and the browser suite
  the change calls for ([which suite](knowledge-docs/BROWSER_TESTING.md#which-suite-to-run))
  before calling it verified. Keep Playwright at 50% workers, and don't
  re-enable Firefox without confirming the upstream fix with the owner.
  Diagnose flakes; don't add retries or weaken assertions.
- Keep a PR's plan under `knowledge-docs/prs/` while it is in flight. Before
  merging, fold durable details into the relevant docs and remove the plan.
  Commit only when asked. Before squash-merging, inspect comments and checks,
  fix valid findings, and revalidate.
- The owner coordinates production migrations and releases. Don't bump versions,
  tag, deploy, or run production migrations unless asked. Use Release Creator
  before an OpenReader release.

## Boundaries worth keeping in view

- Next.js owns auth, SQL and provider configuration; the worker owns long jobs.
  The worker gets app-owned credentials and SQL operations through the broker,
  never by opening the app database. Keep browser, Desktop, OAuth, and worker
  credentials scoped to their own boundaries. `installProfile` is presentation only.
  Run `pnpm lint:route-errors`, `pnpm check:compute-boundary`, and
  `pnpm check:install-profile` when those boundaries change.
- Playback has one durable timeline. Seek/resume reuse it; cancellations stop
  obsolete work. Use existing SSE state for progress, keep audio streaming
  bounded, and don't report playing during a silent wait.

## Where to read next

| Area | References |
| --- | --- |
| Code ownership, local startup, compatibility, deployment | [Codebase conventions](knowledge-docs/CODEBASE_CONVENTIONS.md) |
| Browser tests, current matrix, debugging | [Browser testing](knowledge-docs/BROWSER_TESTING.md) |
| Sessions, OAuth, worker credentials | [Authentication](knowledge-docs/AUTHENTICATION.md), [User management and bootstrap](knowledge-docs/USER_MANAGEMENT_AND_BOOTSTRAP.md) |
| Playback, reader state, and PDF | [Playback](knowledge-docs/PLAYBACK_ARCHITECTURE.md), [Reader startup](knowledge-docs/READER_BOOTSTRAP.md), [PDF layout](knowledge-docs/PDF_LAYOUT.md), [TTS providers](knowledge-docs/TTS_PROVIDERS.md) |
| Worker policy, jobs, and events | [Compute limits](knowledge-docs/COMPUTE_LIMITS.md), [Operation streams](knowledge-docs/OPERATION_EVENT_STREAMS.md) |
| Desktop and extensions | [Desktop shell](knowledge-docs/DESKTOP_SHELL.md), [Single owner](knowledge-docs/DESKTOP_SINGLE_OWNER.md), [Browser extension](knowledge-docs/BROWSER_EXTENSION.md) |
| Public API and MCP | [Public API](knowledge-docs/PUBLIC_API.md), [Reader agent context](knowledge-docs/READER_AGENT_CONTEXT.md) |

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
