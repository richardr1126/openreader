# Public API

One API that the web reader, browser extensions and independent clients share
on hosted, self-hosted and desktop instances. It supports library management,
owned-document playback and synchronized highlighting, audiobook export and
consent-based remote control of an open reader. MCP exposes agent-oriented
commands; it is not an audio transport or a replacement for the HTTP API.
The public guides are in `docs-site/content/docs/(api)/reference/public-api/`,
with sibling `oauth/` and `mcp/` guides, and the spec is served at
`/api/v1/openapi.json`. The initial migrations were combined into
`0027_public_api`; `0028` adds `audiobook_requests.cancelled_at`.


## Principles

- A third-party client signs in as a user and works with that user's library,
  playback and audiobooks through a stable, documented API. An independent
  player uses the same saved-document plan and canonical audio session as
  the web reader, without opening its UI or coercing it to play.
- One route per capability. The web app uses the same routes as outside
  clients, and a replaced route is deleted in the change that replaces it,
  together with its callers, tests and documentation. A capability v1 should not
  expose stays on a private route without duplicating a public one.
- "Make this audiobook" is a single request that runs through to the finished
  file, even after the client disconnects.
- No v1 or MCP request waits for long-running document compute, except
  `POST /speech`, which returns its audio and so waits for synthesis. Live
  reader context/control can wait briefly for the open reader or sharing
  decision. Other requests
  return a status at once, uploads and downloads use presigned storage URLs
  (self-hosted proxy mode keeps streaming). For live progress obtain a
  short-lived ticket and connect directly to the worker. App routes never
  relay worker SSE. A status read reconciles a completed or disconnected job;
  the reader and extension do not poll for progress.
- Route handlers stay thin. Logic lives in shared server modules that take a
  resolved principal rather than a request.
  `resolveReaderBootstrapState` updates `recentlyOpenedAt`, so it runs only when
  the reader opens, never on API reads.

External clients can play an owned document with its canonical plan and direct
worker audio, or use `webUrl` to open the reader. Personal access tokens and
moving user, session, or authorization logic into the worker are out of scope.
The desktop app is an API target for apps on the same computer: it keeps its
port, and so its `BASE_URL`, across launches (`DESKTOP_SHELL.md`). Exposing it
publicly through a tunnel is out of scope.

## Ownership

| Piece | Owner |
|---|---|
| OAuth, token checks, scopes, consent, Connected apps | Next.js |
| `/api/v1` and `/api/mcp` | Next.js: short requests that authorize, then create or read operations |
| Parsing, conversion, plans, TTS, assembly | Worker |
| Audiobook step progression | Next.js `advanceAudiobook`; the worker runs each step and reports completion |
| Independent playback | Next.js authorizes plan preparation, session/cursor/timeline reads and tickets; worker owns signed audio and operation SSE |
| Open reader context/control | Next.js authorizes consent and dispatch, worker carries transient NATS messages, the open reader applies commands |

The private reader bootstrap composes the web page's initial payload and
records an open. The web reader and extension share v1 for session start,
cursor, timeline, event tickets, document voice, and saved progress. Sentence
bookmarks use v1; the private annotations endpoint co-loads the reader's
bookmarks and highlights, and edits highlights. Admin, accounts, provider
configuration, private PDF actions, appearance, previews, and reader-tab
presence stay private. Saved progress is not a live reader control command.

Provider administration and the web provider picker carry configuration
defaults, unlike the connected-app catalogue of allowed providers and models.
The private voice preview auditions draft synthesis settings; public
`/speech` speaks caller-supplied text with documented options. Do not expose
the UI's policy settings, draft model options, or markup just to deduplicate
the endpoints. The stored voice and its playback execution are shared.

## Routes

All under `/api/v1`:

| Route | Purpose |
|---|---|
| `GET /me` | Current user, granted scopes and the binding TTS character quota |
| `GET /documents` | List or search, with `cursor`, `limit` (≤ 200), `q`, `folderId` and `ids` |
| `POST /documents` | Add from `url`, `text` or `uploadId`, with optional `name` and `folderId` |
| `PATCH /documents`, `DELETE /documents?ids=` | Move or delete up to 200 explicitly selected documents |
| `GET`, `PATCH`, `DELETE /documents/{id}` | Details and status, rename or move, delete |
| `GET /documents/{id}/file` | Download the original file |
| `GET`, `POST /documents/{id}/bookmarks` | List or create sentence bookmarks; highlights are not exposed |
| `PATCH`, `DELETE /documents/{id}/bookmarks/{bookmarkId}` | Rename or remove a sentence bookmark |
| `GET`, `PUT /documents/{id}/progress` | Read or save a resume position, independent of a live reader |
| `GET /documents/{id}/chapters` | Reader contents with titles, depth, ordinal ranges, segment keys and position links (`documents:read`) |
| `GET /documents/{id}/search?q=&limit=` | Full-text matches in the reading plan (`documents:read`) |
| `GET /documents/{id}/cached-voices` | Voices this document version already has segment audio for |
| `POST /uploads` | Prepare an upload and get its transfer URL |
| `PUT /uploads/{uploadId}/file` | Transfer bytes in proxy storage mode |
| `GET /uploads/{uploadId}` | Conversion status; registers the canonical document when done |
| `GET /uploads/{uploadId}/event-ticket?opId=` | Authorize a direct worker stream for conversion |
| `GET /reader` | Shared live reader or saved reading context (`reader:read`); `mode=shared-live` reads only already-shared live context without prompting |
| `GET /reader/event-ticket` | Authorize direct worker invalidations for the shared Now reading panel (`reader:read`); read `/reader?mode=shared-live` after a change |
| `POST /reader/commands` | Move/play/pause the open reader (`reader:control`; playing also needs `audio:generate`) |
| `GET /providers` | Enabled providers and their allowed models |
| `GET /voices` | Voices for a provider and model, with stable IDs |
| `POST /speech` | Speak up to 2,000 characters as `audio/mpeg` (`audio:generate`) |
| `GET /documents/{id}/playback/voice`, `PUT .../voice` | Read or save the effective document voice and synthesis speed. Include the last override to prevent stale writes; send `selection: null, modelSpeed: null` to reset both. No global settings change. |
| `POST /documents/{id}/playback/prepare` | Prepare the same saved-document plan as the web reader; pending results provide a direct worker ticket |
| `POST /documents/{id}/playback/sessions` | Prepare/attach the canonical playback session and get direct worker audio plus URLs for cursor, timeline and event tickets |
| `POST .../playback/sessions/{sessionId}/cursor` | Activate, pause or update the canonical playback cursor |
| `GET .../playback/sessions/{sessionId}/timeline`, `GET .../event-ticket` | Read the canonical grid or get a direct worker event ticket; refresh the grid on worker events |
| `POST`, `GET /documents/{id}/audiobooks` | Start an audiobook or return the matching one; list without advancing |
| `GET`, `DELETE /documents/{id}/audiobooks/{audiobookId}` | Status, progress and links; delete the request and file |
| `POST /documents/{id}/audiobooks/{audiobookId}/cancel` | Stop generation |
| `POST /documents/{id}/audiobooks/lookup` | State of given settings, creating nothing (web app) |
| `GET /documents/{id}/audiobooks/event-ticket?opId=` | Authorize a direct worker stream for one operation |
| `GET /documents/{id}/audiobooks/files/{artifactId}` | Download the finished file |
| `GET`, `POST`, `DELETE /folders` | List, create, or remove all folders (keeping documents) |
| `PATCH`, `DELETE /folders/{id}` | Rename or delete a folder |

Conventions:

- Lists return `{ data, nextCursor }` with stable ID cursors.
- Errors return `{ error: { code, message, retryAfterMs? } }`; a 429 also sets
  `Retry-After`.
- `webUrl` is absolute, from `BASE_URL`; `downloadUrl` is relative.
- JSON control bodies are capped at 3 MB for documents and 64 KB for folders,
  inline text at 2 MB, and files at `maxUploadMb`.
- The `/v1` prefix marks what outside clients may rely on. Private routes can
  change freely. OpenAPI is checked against real responses, and every
  implemented method must be documented.
- Bookmarks and saved progress use existing document scopes; they need
  no live reader sharing or reader-control grant. The consent screen names both.

### Documents and uploads

- **Listing.** The library fetches 24 metadata rows per page, applies search,
  type, reading status and folder filters in SQL, and continues with a cursor
  that matches the selected sort and filters. SQL summary counts drive the
  sidebar and toolbar, not loaded page length. Lists do not fetch document
  bodies from storage. Legacy callers retain ID ordering and filename search;
  library search and new sort options are opt-in. A folder move finishes
  before opening the destination and fetching its rows.

- **Creation.** Text and URL sources are created on the server. A URL that
  returns a PDF, EPUB, DOCX, Markdown or text response is stored as that file,
  up to `maxUploadMb`, named from `Content-Disposition` or the URL; the type
  comes from `Content-Type` (or the name when it is generic), and PDF, EPUB and
  DOCX bytes are checked for their signature. HTML becomes Markdown, up to
  2 MB. Fetches go through the shared SSRF-protected `fetchExternal`, with a
  30-second limit.
- **Uploads.** Preparation takes a filename, exact byte size and content type,
  stores the metadata in an owner-scoped receipt and returns an ID, transfer
  URL, headers and expiry. Pending uploads expire after 24 hours and presigned
  URLs after five minutes. Proxy transfers enforce the declared length, empty
  uploads are rejected, and the size is rechecked at every finalize.
- **DOCX conversion has an upload resource**, because document IDs are SHA-256
  addresses and a DOCX's ID is unknown until the worker produces its PDF.
  Creation returns `202` with the upload status URL and `eventTicketUrl`. Read
  the ticket to connect to the returned worker `url`; after streaming, read
  the upload status to register the PDF and get the canonical document.
  Existing conversions are reused without new admission, and conversion events
  require ownership of the upload, not of matching content. A missing worker
  returns 503.
- **Status** is `processing`, `ready` or `failed` for the document, with
  `unknown` when the worker cannot answer and `not_started` when no parse
  exists. A status read does not start or retry a parse. Explicit reader
  preparation, search/chapters that need a plan, or an audiobook request
  can start admitted preparation. Reads of document status never open the
  reader, change recency or create plans.
- **Bulk actions** take explicit IDs, at most 200; the app batches larger
  selections. There is no implicit delete-all. Renames and moves keep document
  versions and playback.
- Stored documents are served as downloads with a content type derived from
  the document type, so an upload cannot run script on the app origin.

### Voices and providers

`/voices` follows the caller's saved provider and model unless they are named,
using the same selection helper as saved-settings playback, so a catalogue from
the instance default is never paired with another saved provider. Names come
from the catalogue. v1 and MCP share one implementation, listing catalogue
voices and the caller's clones for that provider and model; clone summaries come
from object metadata through HEAD requests, only providers that can speak a
clone look them up, and a storage failure still lists the catalogue.
`resolveVoices` reports `listed`, `defaults` or `unreachable`, which tells the
picker when the list is the provider's unconfirmed standard set.

`cached-voices` uses the worker's `POST /v1/tts-playback/cached-variants`, which
lists each settings hash with segment audio for the document version. A variant
is kept only when today's saved settings for its voice and model speed produce
the same hash, so the list never offers audio a request would not reuse. The
reader's voice panel and export sheet show the same list ("Cached for this
book").

### Saved-document playback

This is independent listening, not `/reader/commands` (which moves another
open reader). All of its operation/session routes require both
`documents:read` and `audio:generate`. They authorize the caller and document
on each control-plane request and resolve that book's effective saved speech
settings; they accept neither an arbitrary worker ID nor a client-declared
audio identity.

1. `POST /documents/{id}/playback/prepare` returns 200
   `{ status: 'ready', documentId, documentVersion, readerType, planId,
   planSignature, segments, initialPosition }` or 202
   `{ status: 'pending', operationId, eventTicket }`. Follow the direct worker
   operation ticket, then prepare again when it settles or the connection
   closes. It does not start narration. `?retry=true` explicitly retries
   a failed PDF parse.
2. `POST /documents/{id}/playback/sessions` with `{planId, planSignature,
   ordinal}` checks the current plan and selected ordinal and prepares the
   canonical playback session. The 202 response supplies `sessionId`,
   `sessionInstanceId`, `expiresAt`, signed absolute `audioUrl`, and the
   relative `cursorUrl`, `timelineUrl` and `eventTicketUrl`. It returns
   `409 PLAYBACK_PLAN_CHANGED` if preparation or identity is no longer current.
3. POST `{ordinal, sessionInstanceId, playbackActive: true}` to `cursorUrl`
   to activate. Serialize cursor writes and keep the current projected ordinal
   up to date while listening. The response gives `workerOpId` (nullable),
   `cursorOrdinal`, `playbackActive` and `expiresAt`. Set
   `playbackActive: false` at pause/stop. A stale session instance cannot
   control its replacement. `renewAudio: true` includes a fresh signed audio
   URL without replacing the canonical session.
4. Read `timelineUrl` once and refresh it on generation snapshots. The
   current `workerOpId` identifies the operation to follow: ask
   `eventTicketUrl?operationId=...` for its 60-second signed worker SSE URL.
   A new cursor operation replaces the old subscription and starts without
   the old event ID. `409 PLAYBACK_OPERATION_CHANGED` means no matching current
   operation. See [Direct worker events](OPERATION_EVENT_STREAMS.md).
   The unwindowed read returns the complete seek grid; a bounded read with
   `minOrdinal`, `limit` (1–256) and `rows=window` supplies only the requested
   rows to merge into the existing session grid. The reader's readiness and
   alignment derive from these rows, not guesses based on provider output or
   a second polling loop.
5. Open `audioUrl` directly on the worker, without the OAuth token or Better
   Auth cookies. The canonical MP3 stream supports a validated `fromOrdinal`
   and byte ranges, whose offsets are relative to the stream start. The
   web reader also negotiates native narration formats: WAV/Opus use separate
   fragments and FLAC uses fragmented MP4. The default public client path
   without native-format negotiation is MP3. Project the current media clock
   onto the timeline to highlight the active segment/words; do not play an
   ungenerated ordinal as though its estimated duration were real audio.

The worker owns session state, generation and audio; Next.js is the short
authorization/control plane. Public clients can persist an owned document's
resume position through `PUT /documents/{id}/progress` with
`documents:write`. That is separate from the transient generation cursor.
No live-reader consent or `reader:control` scope is needed for independent
owned-document playback. MCP does not expose the session/audio protocol.
The deeper timing and cache contract is [Playback architecture](PLAYBACK_ARCHITECTURE.md).

### Audiobooks

`advanceAudiobook` is one idempotent function that checks the current state and
starts whichever step is due: plan, generation or assembly. Each step goes
through ordinary compute admission. It runs on audiobook `POST` and `GET`, and
in `after()` on the worker's existing `limits/complete` callback, because the
worker awaits that callback before acknowledging its job. A lost signal is
recovered by the next `GET`. A read-only worker `POST /v1/tts-playback/plans/resolve`
separates plan discovery from enqueueing, so status reads neither spend
admission again nor retry a failed plan. Keeping each step a separate worker
operation keeps admission and live settings resolution in the app.

Request body fields are all optional: `voice` (`provider/model/voice`),
`provider`, `model`, `modelSpeed`, `speed`, `format` and `chapter`. Saved voices,
options and instructions apply only to the saved provider and model; the saved
voice speed applies to every model that has one, and `modelSpeed` replaces it.
`showAllProviderModels` still limits the model. A voice the provider does not
list is a 400, and an unreachable provider is a 503. The web app instead sends
explicit `settings`, `planning` and `planObjectKey` so its cache identity
matches the reader; an explicit plan must match the document, version, reader
type and stored owner.

Behavior:

- A saved-settings request on an unparsed PDF starts the parse and returns
  `409 DOCUMENT_PREPARING` with a retry hint, because the settings hash needs
  the detected language. A requested voice joins language selection before the
  hash is derived.
- A chapter request never starts generation: it builds a chapter whose segments
  are settled, creating a row only while its file is building or waiting.
- A limit reached at the final compile reports `waiting` and retries on the next
  read or finished operation. Three segments failing in a row end generation
  with `PROVIDER_UNAVAILABLE` (no answer or 5xx) or `PROVIDER_REJECTED` (4xx),
  without retry.
- **Cancel** stops the shared generation and marks every whole-book request on
  that session `cancelled`; a new `POST` clears it and resumes. Chapter cancel
  is rejected.
- **Delete** (`documents:write`, `204`) removes the request and its file through
  the worker's `DELETE /v1/tts-playback/exports/{artifactId}`. Segment audio is
  the document's playback cache and stays, so asking again generates only what
  is missing. The run is stopped first only when no other uncancelled format or
  speed shares it, and a file being built returns `409 AUDIOBOOK_BUILDING`.
- Listings and summaries carry `provider`, `model`, `voice`, `modelSpeed` and
  `requestedAt`. A finished generation in another format or speed waits for an
  explicit build rather than assembling on a settings change.
- Commands are serialized per owner and document, including formats that share
  a generation session: a process-local queue on SQLite, a transaction-scoped
  advisory lock on PostgreSQL. The locks use their own small pool with lock and
  transaction timeouts, and worker calls have a default deadline, so a slow
  worker cannot exhaust the database pool.
- Events require the admission to link the operation to the caller; document
  ownership alone is not enough, because document IDs identify shared content.
- A failed rebuild reports `failed` even when an older file exists, and needs an
  explicit retry.

`audiobook_requests` records intent only: owner, document, format, speed,
chapter and the resolved voice settings, plus the generation operation ID. It
never stores status or credentials; generation and artifact state stay in worker
operations. Identical requests deduplicate, a request in another format during a
running generation gets its own row, a changed document version ends the row,
and document and account deletion remove rows. Finished requests stay
addressable for 7 days.

`webDownloadUrl` points to `/audiobooks/{documentId}/{artifactId}`, a page that
authorizes on the server and starts the download through the v1 file route,
because a link needing a bearer token cannot be clicked in chat. Signed-out
visitors, guests and other accounts never learn whether the document exists; a
guest is asked to sign in and an account is offered Switch account. Reader links
use the same card when bootstrap returns 404. `src/lib/shared/sign-in-return.ts`
owns which paths sign-in may return to.

## Authentication

OAuth is the sixth authentication boundary (`AUTHENTICATION.md`). Browsers keep
the Better Auth session cookie: it is unreadable by scripts, `EventSource`
cannot send an `Authorization` header, sign-in and consent depend on it, and
guest and desktop sessions both end in one. One helper,
`resolveApiPrincipal`, resolves a v1 request to `{ userId, scopes, clientId? }`
from a cookie (full access, same-origin protection) or a bearer token. Only the
`Bearer` scheme counts as a token attempt, and a bearer header never falls back
to the cookie. `installProfile` takes no part.

`@better-auth/oauth-provider` provides:

| Client | Flow |
|---|---|
| Remote MCP (Claude, ChatGPT) | Authorization code with S256 PKCE, plus CIMD or DCR registration |
| Chrome, Firefox and Safari extensions | Browser authorization code with S256 PKCE for web instances; device authorization for the desktop owner flow |
| Local tools | Authorization code with a loopback redirect |
| CLI or headless scripts | Device flow, then a refresh token |

- Redirect URIs match exactly. Access JWTs last 15 minutes; refresh tokens
  rotate with no reuse window and last 30 days.
- The app verifies JWTs with its own keys, exact issuer, resource and token
  type, then checks current consent, account and client state on every request.
  Each token binds to the consent's unique ID, so Disconnect is immediate and a
  reconnect cannot revive an old token. Device approval and refresh are ordered
  so issuance cannot recreate consent after a racing disconnect.
- `getSession()` does not accept these JWTs, so private routes stay closed to
  tokens. Native provider consent-edit and delete endpoints are disabled.
- Discovery: `/.well-known/oauth-protected-resource/api/v1`,
  `/.well-known/oauth-protected-resource/api/mcp` and
  `/.well-known/oauth-authorization-server/api/auth`. The issuer follows
  `BASE_URL`, so changing it affects existing tokens.
- Registration is open by default, with one admin switch
  (`allowOAuthClientRegistration`) that also closes the managed client routes
  and does not disconnect existing apps. A scheduled task purges expired OAuth
  rows.

**Scopes** are `documents:read`, `documents:write`, `audio:generate`,
`reader:read` and `reader:control`, enforced in the principal helper and
combined where necessary. `offline_access` is the separate OAuth permission
for a refresh token. `documents:read` cannot start or advance audiobook
generation or playback, but search and chapter discovery may admit reading-plan
preparation. Tokens never reach admin routes, provider settings, account deletion,
data export or token management. `/api/v1` and `/api/mcp` are separate
audiences.

**Consent** shows the app's name, its real redirect host (or the device code),
the requested scopes, the signed-in account with Switch account, and either the
verified CIMD domain or **Unverified app**. Verified CIMD clients may show a logo
fetched live through `/api/oauth/client-logo` (same-origin HTTPS, PNG, JPEG or
WebP by signature, 256 KB, nothing stored). Guests and inactive, deleting or
unverified users cannot approve.

**Settings → Connected apps** (`connected-apps`, every profile) shows the MCP
address, quick setup for Claude Code and JSON configs, the approved apps, and the
reader sharing default. The address is `BASE_URL/api/mcp` from the server's
`BASE_URL`, never `window.location`, since OAuth compares the issuer exactly. A
loopback address carries a one-line note that only apps on the same computer can
reach it; guests see the address and that approving needs a registered account.
Disconnect removes one app, including approved but unexchanged device codes.
`installProfile` takes no part in the tab.

**Limits.** Apps share the user's compute, storage and file limits, and the
consent screen says so when an app asks to generate audio. Limits key on the
user, since a hosted client's requests come from the vendor's IP. There is no
per-app or MCP-specific request limit.

## MCP

`/api/mcp` is a stateless streamable HTTP endpoint
(`src/lib/server/mcp/server.ts`, `@modelcontextprotocol/server`) on the same
shared logic. It is its own OAuth audience (`BASE_URL/api/mcp`), never accepts a
cookie, has no CORS and requires the Origin check. Re-consent cutoffs are in
`docs-site/content/docs/(api)/reference/mcp/`.

It exposes six `gh`-style command tools: one per API scope, so a permission prompt
names what a call can do, plus a separate destructive tool. `src/lib/server/mcp/cli.ts`
owns the tokenizer, flags and help:

| Tool | Scope | Commands |
|---|---|---|
| `openreader` | `documents:read` | `docs list\|view\|search\|chapters`, `folders list`, `voices list\|cached`, `audiobook list\|view` |
| `openreader_docs` | `documents:write` | `docs add <url\|uploadId\|->` (text in `input`), `docs upload`, `docs rename`, `docs move`, `folders create\|rename` |
| `openreader_audio` | `audio:generate` | `audiobook create\|cancel` |
| `openreader_reader` | `reader:read` | `reader view` |
| `openreader_control` | `reader:control` | `reader goto\|play\|pause` (play also needs `audio:generate`) |
| `openreader_delete` | `documents:write` | `docs delete`, `folders delete` (keeps documents), `audiobook delete` |

- Tools return a status at once and never wait for an audiobook. They return
  `webUrl` and, once ready, `webDownloadUrl`, never a worker audio URL or a
  playback token.
- Only `openreader_delete` is `destructiveHint: true`; the others say `false`,
  since MCP assumes non-read-only tools are destructive. Cancel stays in
  `openreader_audio` because it keeps the audio and can be resumed. The delete
  description steers agents to `audiobook delete` when they mean one audiobook.
- `audiobook list` and `view` read with generation disabled and wait briefly for
  a held lock. Summaries include a `next` hint with the exact `audiobook create`
  command that resumes a cancelled, interrupted or usage-limited run.
- `docs upload` returns `uploadPageUrl` (`/app/upload[/<folder>]`, a signed-in
  library page that opens the upload dialog). With `--name` and `--size` it also
  prepares an upload and returns its transfer URL, headers and a `curl` command.
  Because an MCP token cannot call `/api/v1`, the proxy transfer URL carries
  `owner`, `expires` and an HMAC over user, upload ID and expiry (keyed by
  `AUTH_SECRET` under its own label, valid 30 minutes, authorizing only that
  `PUT`). Registering still takes the MCP token.

## Reader context and control

Document search, titled chapters and position links under `documents:read`, and the open reader's
context and control for connected apps under the `reader:read` and
`reader:control` scopes. The
decisions and live channel are in `READER_AGENT_CONTEXT.md`. Audio never streams
through Next.js v1 or MCP. Independent playback is authorized through the v1
session routes and delivered directly from the worker; live commands instead
go through the open reader's existing seek and playback owners.

`GET /documents/{id}/chapters` and MCP `docs chapters <doc>` return the same
contents as the reader: `{ data: [{ title, depth, startOrdinal, endOrdinal,
segmentKey, page, webUrl }] }` (MCP uses `chapters` instead of `data`). Ordinals
are inclusive and the key names the first sentence. They use saved reading
settings and the same admitted plan preparation as document search, returning
409 `DOCUMENT_PREPARING` with a retry time while pending. The worker extracts
EPUB nav/NCX, PDF bookmarks and Markdown headings and stores an owner-scoped
outline beside the immutable plan. No SQL migration or plan/audio identity
change is needed. `deriveChapters` in `packages/tts/src/chapters.ts` is the one
owner of titles and contents. Audiobook chapter titles use it while retaining
their existing locator-group boundaries. Jump through
`reader goto <doc> --at <segmentKey>` or the returned `webUrl`.

## Browser extensions

[Browser extension](BROWSER_EXTENSION.md) owns capture, consent defaults,
installation and rollout. It uses the scoped Public API for imports, library
metadata, saved-document playback and reader controls. It opens signed direct
worker audio/SSE URLs issued by v1; the OAuth token itself cannot access worker
or private app endpoints.

## Decisions

1. **US-only check on the hosted MCP:** kept. It reads the vendor's IP, not the
   user's, so it can misjudge either way; exempting these routes would weaken the
   restriction, so revisit only if real connectors show a problem.
2. **Guests:** OAuth never admits guests. Audiobooks advance from worker signals
   only for signed-in users, keyed on the stored user ID; a guest's export
   compiles on the guest's own next request, and its audio still finishes and
   stays cached.
3. **Creation caps instead of per-IP limits:** permanent per-IP counts are out
   because IPs are reassigned and shared, and a device cookie resets with the
   guest session. Stored IPs are keyed hashes (`COMPUTE_LIMITS.md`).
4. **Storage measurement:** the worker measures per document when audio changes,
   rather than a live byte counter that would hook every write and still need a
   repair scan.
5. **New environment variables** only when a phase proves them necessary; prefer
   runtime settings.

## Before removing a route

Confirm nothing in use still calls it, including shipped desktop builds and any
native client. Audiobook and document changes share code with the reader, such as plan
preparation, and must not alter session identity, cached audio reuse or any
other playback invariant.

Public operation tickets and reconnects follow [Direct worker operation events](OPERATION_EVENT_STREAMS.md).
