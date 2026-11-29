# PR: reader context and control

Branch `worktree-reader-agent-context`. The contract this PR ships is
`../READER_AGENT_CONTEXT.md`. This file tracks what is left before the PR
opens. Before merge, fold anything durable into the parent knowledge docs and
delete this file.

## Done

Reader presence and control through v1 and MCP, first-use sharing consent,
the per-document `shareWithApps` switch, paused and library goto, and the
docs, privacy policy and E2E journeys for all of it. The branch is rebased on
`main` at `8193c5ba`.

## Left

1. **Titled chapters** (owner decision, 2026-11-29).
   - Today the reader builds its chapter list from browser-side outlines
     (`epubTocOutline`, `usePdfOutline`, HTML headings) through
     `deriveChapters` in `src/lib/client/reader/chapters.ts`. Audiobooks
     (`groupExportChapters` in the worker) get generic "Chapter N" names.
   - Instead, the worker extracts the outline during the parse it already
     does: EPUB nav/NCX beside the OPF in `extractEpubSpine`, PDF
     `getOutline()` in the layout job, Markdown/HTML headings. It stores the
     outline as an artifact next to the parse output. No schema change without
     asking the owner.
   - `deriveChapters` moves to `src/lib/shared` as the single owner for the
     reader, a new `GET /api/v1/documents/{id}/chapters` plus
     `docs chapters <doc>` in MCP, and audiobook chapter titles. Agents jump
     with the existing `reader goto --at <segmentKey>`.
   - Keep existing audiobook chapter boundaries and change only the titles,
     unless the owner agrees otherwise.
2. **One client ID helper.** Complete: `src/lib/client/id.ts` supplies UUIDs
   with a `getRandomValues` fallback to folders, bookmarks, highlights,
   reader presence and uploads. The plain-HTTP regression test checks the UUID
   format and worker acceptance.
   - `crypto.randomUUID` exists only in secure contexts, so on a plain-HTTP
     LAN address, creating a folder (`useDocumentListController.ts`) or a
     bookmark or highlight (`useDocumentBookmarks.ts`) throws.
   - Add one shared helper with a `getRandomValues` fallback. Use it there and
     in place of the local fallbacks in `ReaderAppsContext.tsx` and
     `useDocumentUploads.ts`.
3. **Finish.**
   - Rewrite the Steps section of `READER_AGENT_CONTEXT.md` as a description
     of how the system works, not a log of steps.
   - Add chapters to `PUBLIC_API.md` and the docs-site reference pages.
   - Refresh the test counts in AGENTS.md.
   - Run the full validation listed in AGENTS.md.
