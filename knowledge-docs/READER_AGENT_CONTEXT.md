# Reader context and control for connected apps

Status: in progress. Steps 1 to 3 have landed; steps 4 and 5 are planned.

A connected app the user chose, such as a self-hosted agent or a hosted MCP
client, can search a document, see what the user is reading, and move or play
the reader, but only with the user's consent. Everything here goes through the existing public API and MCP on
the sixth authentication boundary (OAuth). Nothing assumes a particular agent
service or protocol beyond OAuth 2.1 for v1 and MCP for `/api/mcp`.

This extends `API_REFACTOR.md`, whose phase 5 listed live playback as a
non-goal. Audio still never streams through v1 or MCP. Apps read reader
context and send a few commands; the browser keeps playing audio itself.

## Decisions (owner, 2026-11-25)

1. **Context:** saved state (last-opened document, saved position, page or
   chapter, nearby text) plus live state an open reader publishes (visible
   page, current selection). The privacy policy says what is held and why.
2. **Control:** live navigation and play/pause of an open reader. Play also
   needs `audio:generate`, since playback generates speech.
3. **Consent:** new OAuth scopes on the consent screen. Once the user has
   approved an app with a reader scope, sharing is on by default in every
   reader view, and the user can turn it off in a given reader view.
4. **Search:** full text inside one document, reusing the reader's in-book
   search. A search may create the document's reading plan, which is worker
   compute and counts toward the user's compute limits. Library search stays
   on names and authors.
5. **Command parsing** stays the `gh`-style command line, with typed
   definitions in TypeScript (`src/lib/server/mcp/cli.ts`).

Later, not now: in-app reader tabs (several open documents in one window).
Until then, "a reader view" means one open reader page.

## Steps

1. **Typed command layer.** Done. A command declares its arguments and flags
   once, and `commandsFor<Context>()` infers the types `run` receives. A
   trailing `name...` argument takes the rest of the line, and a string flag's
   `parse` validates and converts it during parsing. Rules the shared v1
   parsers own, such as audiobook speed ranges, stay there.
2. **Document search.** Done. `src/lib/shared/book-search.ts` is shared by the
   reader and `src/lib/server/documents/search.ts`, which backs both
   `GET /api/v1/documents/{id}/search?q=&limit=` (`documents:read`) and
   `openreader docs search <doc> <query...> [--limit]`. It resolves the default
   plan with `createAdmittedPlaybackPlanOperation`, the same way opening the
   reader does, and searches its segments. A plan that is still building
   answers 409 `DOCUMENT_PREPARING` with a retry time instead of waiting for
   compute. Each hit carries a snippet with the match range, segment key and
   ordinal, the PDF page, and a `webUrl` that opens there. `truncated` says
   whether more matches exist than `limit`.
3. **Position links.** Done. Reader URLs take an optional `at=<segmentKey>`.
   `ReaderShell` reads it once at mount and, when the key is in the plan, uses
   it as the bootstrap's `initialPosition`, the single owner of where a reader
   opens, instead of the saved progress. It then removes `at` from the URL, so a
   reload resumes from saved progress. Links without it, or with a key from an
   older plan, behave as today.
4. **Reader context** (`reader:read`). `GET /api/v1/reader` and
   `openreader reader view` return the most recently active reader's live
   state when one is sharing, else the saved state of the last-opened
   document.
5. **Reader control** (`reader:control`). `POST /api/v1/reader/commands`
   and a new `openreader_reader` tool: `reader goto <doc> [--at <segmentKey>]
   [--page <n>]`, `reader play`, `reader pause`. They go to the most recently
   active reader view that is sharing. With none, the call fails with
   `READER_NOT_OPEN` and the document's `webUrl` (with `at=`) for the user to
   open.

## Live channel

The live state and commands go through the worker's NATS, not SQL:

- Next.js has no pub/sub. On Vercel each request may run on a different
  instance, so a SQL relay would need a polling loop, which the playback
  invariants rule out, and a table and migration for short-lived data.
- NATS is embedded in every deployment, desktop included. The worker already
  holds a live playback session's cursor
  (`PUT /v1/tts-playback/sessions/:id/cursor`), and Next.js already proxies
  worker SSE (`proxyOperationEvents`).
- The worker never sees a user's OAuth token or queries the database. Next.js
  authorizes every call and passes only the user ID and validated payload
  over boundary 2 (`COMPUTE_WORKER_TOKEN`).

Shape:

- A reader view with sharing on publishes `{ readerId, documentId,
  segmentKey, segmentOrdinal, page, sentence, selection, playback,
  lastCommand }` to a private Next.js route when it changes (debounced) and
  once a minute while it stays open and visible, so an idle reader stays
  reachable. The worker stores it in a KV bucket (`OPENREADER_READER_PRESENCE`)
  with one entry per user, a 150-second TTL and no history: the most recently
  active reader view is the one apps see. A hidden or closed view stops
  renewing and drops out within the TTL; closing the page also deletes its
  entry at once when the browser allows.
- The reader listens for commands on a private SSE route that Next.js proxies
  from a worker stream for that user and reader. It reconnects within
  Vercel's 300-second function limit, as other proxied streams do.
- A command is applied through the reader's existing owners: navigation
  through the seek policy, play/pause through the playback controller. The
  channel never adds a second cursor writer or another playback session.
- Selection text is limited to 2,000 characters. It is not written to SQL,
  logs or artifacts.

Known risks to check when building steps 4 and 5:

- Browsers may block `play()` without a recent user gesture (WebKit
  especially). The reader reports that back, and the command returns
  `NEEDS_USER_GESTURE` instead of showing "playing".
- One more SSE per reader view. Plain-HTTP self-hosted deployments are on
  HTTP/1.1, which limits each origin to six connections.

## Consent

- `reader:read`: "See which document you have open, where you are, and text
  you select." `reader:control`: "Move your open reader and play or pause it."
- The reader asks the server whether any connected app holds a reader scope,
  as part of the bootstrap it already loads. With none, it publishes nothing
  and opens no channel.
- With one, the reader shows which apps can see it, and a switch that turns
  sharing off for that reader view. Turning sharing off deletes the view's live
  state at once.
- Disconnecting an app in Connected apps revokes it as today. Once no app holds
  a reader scope, readers stop publishing.
- The privacy policy gets a section on reader context: the reading position is
  saved for resuming (already true); live context is kept only while a reader
  is open and shared, and only apps the user approved can read it.
