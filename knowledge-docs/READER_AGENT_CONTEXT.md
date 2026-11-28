# Reader context and control for connected apps

Status: built. Steps 1 to 5 are on this branch.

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
3. **Consent:** new OAuth scopes on the consent screen. Approving an app
   shares nothing yet. The first time an app reads or controls the reader,
   every open OpenReader page asks "Share your reader with {app}?", and the
   answer (Share or Keep private) becomes the user's default. Each book's
   switch overrides it. (Revised 2026-11-28; it was shared by default.)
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
   opens, instead of the saved progress. A PDF link may give `page=<n>`
   instead, or as well; the key wins and the page is the fallback. Once the
   renderer is ready, the shell removes both from the URL, so a reload resumes
   from saved progress. Links without them, or with a key from an older plan,
   behave as today.
4. **Reader context** (`reader:read`). Done. `GET /api/v1/reader` and
   `openreader_reader reader view` return the most recently active reader's
   live state (`source: live`) when one is sharing a document the user still
   has, else the saved position of the last-opened document (`source:
   saved`, without sentence or page, which would need the plan). Both come
   from `readReaderContext` in `src/lib/server/reader/presence.ts`.
5. **Reader control** (`reader:control`). Done. `POST /api/v1/reader/commands`
   takes `{ type: goto, documentId, at?, page? }`, `{ type: play }` or
   `{ type: pause }`, and the `openreader_control` tool runs `reader goto
   <doc> [--at <segmentKey>] [--page <n>]`, `reader play` and `reader pause`.
   Control is its own tool because each MCP tool needs exactly one scope. The
   answer is 200 with an `outcome` (`done`, `sent`, `needs_user_gesture`,
   `not_found`, `failed` or `not_open`) and, for goto, a `webUrl` the user
   can open whether or not a view was open to move. A missing document is 404
   play without `audio:generate` is 403, and so is goto to a document the user
   keeps from connected apps.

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
  lastCommand, background }` to a private Next.js route when it changes
  (debounced) and once a minute while it stays open, so an idle or paused
  reader stays reachable. The worker stores it in a memory-only KV bucket
  (`OPENREADER_READER_PRESENCE`), keyed by a hash of the user ID, with one
  entry per user, a 150-second TTL and no history. The entry belongs to the
  tab the user last looked at or played in: a hidden, idle tab publishes with
  `background`, which renews its own entry but never replaces another tab's,
  so tabs do not take turns. Closing the page deletes its entry at once when
  the browser allows, and otherwise it lapses within the TTL.
- Any other app page (the library, settings) stands for OpenReader being
  open: with the default set to Share it publishes the same shape with
  `documentId` and `readerType` null. `reader view` then reports
  `open: "library"`, play and pause answer `not_open`, and goto opens the
  book in that tab. With the default not Share it publishes nothing.
- `ReaderAppsProvider` (`src/contexts/ReaderAppsContext.tsx`, mounted once in
  the app layout) owns the tab's link to apps: which apps can see the reader,
  the tab's `readerId`, and its one stream (`/api/reader/presence/commands`,
  proxied from the worker), opened while any app holds a reader scope. A
  reader view registers the command handler while an app holds
  `reader:control`; otherwise the library's handler applies. It reconnects
  within Vercel's 300-second function limit, as other proxied streams do. A
  command is a NATS request to that view; the worker then waits up to five
  seconds for the view to publish `lastCommand` with the command's ID, and
  answers `sent` if it does not.
- Commands do not need playback: goto moves a paused reader's cursor through
  the same seek owner as a tapped sentence. Only play needs a user gesture.
- A goto to another document navigates to its reader URL with `at=` or
  `page=`, so the position link owns where it opens.
- A command is applied through the reader's existing owners: navigation
  through the seek policy, play/pause through the playback controller. The
  channel never adds a second cursor writer or another playback session.
- Selection text is limited to 2,000 characters. It is not written to SQL,
  logs or artifacts.

Known risks:

- Browsers may block `play()` without a user gesture (WebKit especially).
  A view the user has never interacted with reports `needs_user_gesture`
  (`navigator.userActivation`) instead of starting, so it never shows
  "playing" during a blocked start.
- One more SSE per reader view. Plain-HTTP self-hosted deployments are on
  HTTP/1.1, which limits each origin to six connections.

## Consent

- `reader:read`: "See which document you have open, where you are, and text
  you select." `reader:control`: "Move your open reader and play or pause it."
- Once the reader shows the document, it asks `GET /api/reader/presence`,
  the one owner of which apps can see it, rather than the bootstrap, which
  stays about the document. With none, it publishes nothing and opens no
  channel. Publishing answers 409 `READER_SHARING_OFF` once the last such app
  is disconnected, and the view stops.
- The default is the synced preference `readerSharing`: `ask` (until the
  user answers), `share` or `private`, also set under Connected apps. While it
  is `ask`, `readReaderContext` and `commandReader` call the worker's
  `POST /v1/reader-presence/{userKey}/approval`, which fans the question out
  to every open page over the stream (`approval` event) and waits up to 60
  seconds. Saving the preference publishes `answered`, which ends the wait
  and closes the question on every page. An unanswered question is
  `409 READER_NEEDS_APPROVAL`; with no page open the message asks the user to
  open OpenReader. Nothing is published while the default is `ask` unless the
  book itself is shared. Routes that wait set `maxDuration = 120`.
- With one, the reader header shows which apps can see it, and a switch that
  keeps the document from them. It is the document setting `shareWithApps`
  (left out means the default), saved with the book's other settings in
  `document_settings.data_json`, so it follows the user across devices without
  a migration, and saving it never re-plans. Turning it off deletes the view's
  live state at once. `readReaderContext` skips such a document, live or saved
  (the saved fallback pages through recently opened documents until one is
  shared; with the default `private` and nothing shared it is
  `403 READER_NOT_SHARED`), goto to it is `403 DOCUMENT_NOT_SHARED`, and play or pause reach only
  a reader showing a shared document: the command names that document and the
  worker refuses it if the view has moved on. A view still open on another
  device has its publish refused (`409 DOCUMENT_NOT_SHARED`), so the text never
  reaches the worker; it stops publishing and its switch shows off.
- Disconnecting an app in Connected apps revokes it as today. Once no app holds
  a reader scope, readers stop publishing.
- The privacy policy describes connected apps and live reader state: what is
  shared, why, that it stays in memory for minutes and never reaches the
  database, and how to stop it.
