# PR: reader context and control

Branch `worktree-reader-agent-context`. The contract this PR ships is
`../READER_AGENT_CONTEXT.md`. Before merge, fold anything durable into the
parent knowledge docs and delete this file.

## Done

- Reader presence and control through v1 and MCP, first-use sharing consent,
  the per-document `shareWithApps` switch, paused and library goto, and the
  docs, privacy policy and E2E journeys. Rebased on `main` at `8193c5ba`.
- Titled chapters: the worker extracts EPUB nav/NCX, PDF outlines and
  Markdown headings. Owner-scoped outline sidecars enrich existing plans
  without replacing their keys, segments, cached audio or canonical sessions.
  No database schema change. `packages/tts/src/chapters.ts` supplies reader
  contents, `GET /api/v1/documents/{id}/chapters`, MCP `docs chapters <doc>`
  and audiobook titles. Export chapter boundaries and timing are unchanged.
  Books without outlines also use the shared inferred titles; the worker has
  no separate fallback title generator.
  Single-chapter M4B files retain titles inherited from earlier outline targets,
  and released plans without owner headers still accept outline enrichment.
- One client ID helper with a secure-context UUID path and `getRandomValues`
  fallback, used by folders, bookmarks, highlights, reader presence and uploads.
- Rewrote the Steps section as current behavior and documented chapters in
  `PUBLIC_API.md` and the docs-site public API and MCP references.
- Visible smoke test: uploaded EPUB and Markdown through the UI, selected
  "Chapter I The Cyclone" through Contents, checked matching audiobook titles,
  and checked Markdown heading nesting. Stopped the temporary stack afterwards.
- Fixed cross-owner plan-operation invalidation exposed by the full matrix:
  clearing one user's cache no longer invalidates another user's plan for the
  same document/version/settings. Plan and audio artifact identities stay stable.
- Final validation: 2,026 Vitest tests and all 113 local Playwright cases
  passed, including true playback in Chromium and WebKit; application and worker
  TypeScript checks, route-error lint, compute boundary, install-profile check,
  generated worker contract, and production build passed. The build reports
  the two existing lint warnings in `TTSContext.tsx` and `useReaderBootstrap.ts`.
  Refreshed the test counts in `AGENTS.md`. The final full matrix ran against
  `db1db48b`; port 3003 was free after teardown.

## Left

None. Durable behavior is documented in the parent knowledge docs. Retain this
tracking file until the owner opens the PR; delete it before that PR merges,
as described above.
