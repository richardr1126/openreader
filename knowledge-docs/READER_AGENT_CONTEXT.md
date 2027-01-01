# Reader context and control for connected apps

A connected app the user chose, such as a self-hosted agent or a hosted MCP
client, can search a document, see what the user is reading, and move or play
the reader, but only with the user's consent. Everything here goes through the existing public API and MCP on
the sixth authentication boundary (OAuth). Nothing assumes a particular agent
service or protocol beyond OAuth 2.1 for v1 and MCP for `/api/mcp`.

This is separate from independent saved-document playback under
`PUBLIC_API.md`. A client with `reader:read` or `reader:control` can query or
move an open reader with its owner's consent; the open reader keeps playing
audio itself. A client with `documents:read` and `audio:generate` can instead
start its own owned-document playback session via v1, following direct worker
audio and operation SSE. Neither the v1 control plane nor MCP relays live
audio or the worker's event stream.

## Decisions (owner, 2026-11-25)

1. **Context:** saved state (last-opened document, saved position, page or
   chapter, nearby text) plus live state an open reader answers with (visible
   page, current selection). The privacy policy says what is shared and why.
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

## Commands and document navigation

### Typed command layer

A command declares its arguments and flags
once, and `commandsFor<Context>()` infers the types `run` receives. A
trailing `name...` argument takes the rest of the line, and a string flag's
`parse` validates and converts it during parsing. Rules the shared v1
parsers own, such as audiobook speed ranges, stay there.

### Document search

`src/lib/shared/book-search.ts` is shared by the
reader and `src/lib/server/documents/search.ts`, which backs both
`GET /api/v1/documents/{id}/search?q=&limit=` (`documents:read`) and
`openreader docs search <doc> <query...> [--limit]`. It resolves the default
plan with `createAdmittedPlaybackPlanOperation`, the same way opening the
reader does, and searches its segments. A plan that is still building
answers 409 `DOCUMENT_PREPARING` with a retry time instead of waiting for
compute. Each hit carries a snippet with the match range, segment key and
ordinal, the PDF page, and a `webUrl` that opens there. `truncated` says
whether more matches exist than `limit`.

### Position links

Reader URLs take an optional `at=<segmentKey>`.
`ReaderShell` reads it once at mount and, when the key is in the plan, uses
it as the bootstrap's `initialPosition`, the single owner of where a reader
opens, instead of the saved progress. A PDF link may give `page=<n>`
instead, or as well; the key wins and the page is the fallback. Once the
renderer is ready, the shell removes both from the URL, so a reload resumes
from saved progress. Links without them, or with a key from an older plan,
resume the saved position.

### Reader context (`reader:read`)

`GET /api/v1/reader` and
`openreader_reader reader view` return the most recently active reader's
live state (`source: live`) when one is sharing a document the user still
has, else the saved position of the last-opened document (`source:
saved`, without sentence or page, which would need the plan). Both come
from `readReaderContext` in `src/lib/server/reader/presence.ts`.

### Reader control (`reader:control`)

`POST /api/v1/reader/commands`
takes `{ type: goto, documentId, at?, page? }`, `{ type: play }` or
`{ type: pause }`, and the `openreader_control` tool runs `reader goto
<doc> [--at <segmentKey>] [--page <n>]`, `reader play` and `reader pause`.
Control is its own tool because each MCP tool needs exactly one scope. The
answer is 200 with an `outcome` (`done`, `sent`, `needs_user_gesture`,
`not_found`, `failed` or `not_open`) and, for goto, a `webUrl` the user
can open whether or not a view was open to move. A missing document is 404;
play without `audio:generate` is 403, and so is goto to a document the user
keeps from connected apps.

### Titled chapters

The worker extracts EPUB nav or NCX alongside the OPF during spine parsing,
Markdown headings during block parsing, and PDF bookmarks with `getOutline()`
during layout parsing. Plain text has no outline. PDF layouts carry the outline
without changing their parser version or narration revision: this metadata does
not change blocks or spoken text.

Each plan has an owner-scoped outline artifact at `<planObjectKey>.outline.json`.
The plan operation's `outline-v1` suffix revisits completed operations once to
backfill that sidecar, keeping every released plan key, segment ordinal, audio
scope and canonical session unchanged. Older PDF plans read the original PDF's
outline without rerunning layout inference. Missing sidecars are not cached by
the app or export chapter read model while enrichment is pending. Cache cleanup
uses their `storageUserId`, as it does for the plans beside them.
Plan operation keys also carry the encoded storage owner, so clearing audio
cannot invalidate another owner's plan operation for the same document bytes.

`packages/tts/src/chapters.ts` owns `deriveChapters` for the reader contents,
`GET /api/v1/documents/{id}/chapters` and `docs chapters <doc>`
(`documents:read`), and audiobook titles. The app supplies the stored outline
through the bootstrap plan; browsers do not extract a separate outline. Chapters
start and end on real plan ordinals, preserve outline nesting, and fall back to
resource/page titles or the document title when no outline exists. Chapter
responses include `title`, `depth`, `startOrdinal`, `endOrdinal`, `segmentKey`,
`page` and `webUrl`. They share search's admitted plan preparation and
`DOCUMENT_PREPARING` response. Apps jump with the existing
`reader goto <doc> --at <segmentKey>`.

Audiobooks retain their existing contiguous locator groups (EPUB resource,
PDF page, HTML block). The shared derived chapter containing each group's first
ordinal supplies its title. When one titled chapter spans several groups,
each gets its page (PDF) or part number, as in "Introduction, page 5", so the
list and markers never repeat a name. The list, per-chapter download and M4B markers agree;
only names change, never export chapter indexes, segment membership or timing.
Existing built audio files remain reusable.

## Live channel

The live state and commands go through the worker's NATS, not SQL:

- Next.js has no pub/sub. On Vercel each request may run on a different
  instance, so a SQL relay would need a polling loop, which the playback
  invariants rule out, and a table and migration for short-lived data.
- NATS is in every deployment, desktop included. Next.js issues scoped worker
  tickets for the long-lived streams; it does not proxy them.
- Only core NATS messaging is used. Nothing is stored, so there is no JetStream
  bucket to fit an account's limits and no copy to expire or keep in step.
- The worker never sees a user's OAuth token or queries the database. Next.js
  authorizes every call and passes only the user ID and validated payload
  over boundary 2 (`COMPUTE_WORKER_TOKEN`).

Shape:

- When an app asks, the worker publishes a question to the user's open tabs,
  under a hash of the user ID. Each tab's stream, on whichever worker holds it,
  acknowledges the question and passes it on as a `query` event. The tab replies
  once through `PUT /api/reader/presence` with `{ queryId,
  readerId, state: { documentId, readerType, segmentKey, segmentOrdinal, page,
  sentence, selection, playback, idleMs } }`.
  Nothing leaves the page until then. A tab that shares nothing, or that Next.js
  refuses, answers `state: null`, so nobody waits for it.
- The worker waits 250 ms for other tabs to acknowledge, then until every one
  that did has answered, up to 2.5 seconds. A sleeping tab never answers and
  counts as closed. The tab the user is in or playing in wins (`idleMs` 0), then
  the one left most recently. `idleMs` is a duration because devices' clocks differ.
- Any other app page (the library, settings) stands for OpenReader being
  open: with the default set to Share it answers the same shape with
  `documentId` and `readerType` null. `reader view` then reports
  `open: "library"`, play and pause answer `not_open`, and goto opens the
  book in that tab. With the default not Share it answers null.
- `ReaderAppsProvider` (`src/contexts/ReaderAppsContext.tsx`, mounted once in
  the app layout) owns the tab's link to apps: which apps can see the reader,
  the tab's `readerId`, and its one stream, opened while any app holds a reader
  scope. A reader view registers what it answers and how it applies commands;
  without one, the library's apply. The stream runs on the worker
  (`GET /v1/reader-commands/stream`), not through Next.js, so a tab left open
  holds no app function: `GET /api/reader/presence/commands` checks the session
  and that an app can see the reader (409 otherwise), and returns the worker
  address with a one-minute token naming the user key and `readerId`. The tab
  owns reconnecting, each time with a new token: at once after a stream that
  stayed open, and with a growing delay after a refusal or one that dropped at
  once. The worker answers 403 for a bad or expired token and 503 when it
  cannot subscribe. It checks the token only on opening, so it ends each stream
  after five minutes and the reconnect checks the session and the app's consent
  again. The answers and outcomes stay short Next.js calls. A
  command is a NATS request to the one view the question found; the worker then
  waits up to five seconds for the view to report its outcome
  (`POST /api/reader/presence`), and answers `sent` if it does not.
- The extension's Now reading panel opens a separate read-only worker SSE
  while that panel is visible. Its short `GET /api/v1/reader/event-ticket`
  request checks the `reader:read` OAuth scope and returns a signed worker
  URL for the observer role. Other public API clients can use the same
  invalidation stream. Already-linked web reader
  tabs get a distinct, short-lived publisher ticket with their command
  handshake and send coarse changes directly to the worker. These
  invalidations contain no reading state: the SSE event is `changed` with
  an empty object. The panel gets the current shared state through
  `GET /api/v1/reader?mode=shared-live` on connection/change;
  automatic updates never initiate a sharing prompt. No sentence or word
  timer drives this channel, and no Vercel request carries the stream.
  Like the command stream, the observer connection is bounded to five minutes;
  renew its signed ticket on reconnect and read shared state again. This is
  invalidation, not operation-event replay.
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

- Browsers block `play()` without a user gesture, and Safari decides it per
  audio element. The tab has one element (`src/lib/client/tts/page-audio.ts`),
  which the first click, tap or key on any app page or EPUB section unlocks for
  every reader it opens. Until then, as after a reload, `play` reports
  `needs_user_gesture` without starting. A start the browser still refuses
  stops at once and asks the user to press Play.
- One more SSE per reader view. Plain-HTTP self-hosted deployments are on
  HTTP/1.1, which limits each origin to six connections.

## Consent

- `reader:read`: "See which document you have open, where you are, and text
  you select." `reader:control`: "Move your open reader and play or pause it."
- Once the reader shows the document, it asks `GET /api/reader/presence`,
  the one owner of which apps can see it, rather than the bootstrap, which
  stays about the document. With none, it opens no stream. An answer is
  refused with 409 `READER_SHARING_OFF` once the last such app
  is disconnected, and the tab closes its stream.
- The default is the synced preference `readerSharing`: `ask` (until the
  user answers), `share` or `private`, also set under Settings → Connected apps. While it
  is `ask`, `readReaderContext` and `commandReader` call the worker's
  `POST /v1/reader-presence/{userKey}/approval`, which fans the question out
  to every open page over the stream (`approval` event) and waits up to 60
  seconds. Saving the preference publishes `answered`, which ends the wait
  and closes the question on every page. An unanswered question is
  `409 READER_NEEDS_APPROVAL`; with no page open the message asks the user to
  open OpenReader. Nothing is shared while the default is `ask` unless the
  book itself is shared. Routes that wait set `maxDuration = 120`.
- With one, Reader settings (⋯ → Reader settings) gains a Connected apps
  section listing which apps can see the reader, and a switch that keeps the
  document from them. It is the document setting `shareWithApps`
  (left out means the default), saved with the book's other settings in
  `document_settings.data_json`, so it follows the user across devices without
  a migration, and saving it never re-plans. Turning it off takes effect
  on the next question. `readReaderContext` skips such a document, live or saved
  (the saved fallback pages through recently opened documents until one is
  shared; with the default `private` and nothing shared it is
  `403 READER_NOT_SHARED`), goto to it is `403 DOCUMENT_NOT_SHARED`, and play or pause reach only
  a reader showing a shared document: the command names that document and the
  view answers `not_found` if it has moved on. A view still open on another
  device has its answer refused (`409 DOCUMENT_NOT_SHARED`), so the text never
  reaches the worker; it answers null from then on and its switch shows off.
- Disconnecting an app in Connected apps revokes it as today. Once no app holds
  a reader scope, readers are not asked.
- The privacy policy describes connected apps and live reader state: what is
  shared, why, that OpenReader does not keep it, and how to stop it.
