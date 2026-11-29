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
  No database schema change. `src/lib/shared/chapters.ts` supplies reader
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
- Validation so far: 2,026 Vitest tests passed; application and worker
  TypeScript checks, route-error lint, compute boundary, install-profile check,
  generated worker contract, and production build passed. The build reports
  the two existing lint warnings in `TTSContext.tsx` and `useReaderBootstrap.ts`.
  Refreshed the Vitest count in `AGENTS.md`.

## Left

- First full Playwright run: 110 passed, the new Chromium audiobook-title
  assertion failed, and its two dependent playback projects did not run. This
  exposed cross-owner plan-operation invalidation on cache clear. Plan operation
  keys now name the owner; the invalidation regression covers a foreign plan
  with identical document/version/settings. All 111 ordinary cases passed in
  the next full run; the two true-playback journeys are still running. The
  final shared-fallback cleanup will be included in a fresh full matrix.
- Run the complete local Playwright matrix (Chromium and WebKit, including
  true playback), record its outcome and confirm port 3003 is free.
