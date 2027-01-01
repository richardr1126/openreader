# Direct worker operation events

Next.js owns user/session authorization, OAuth scope checks, the resource-to-operation
lookup, and SQL state. It returns a short JSON ticket and never holds open the
worker connection. The browser or API client connects directly to the compute
worker's existing `/v1/operations/:opId/events` endpoint. SSE snapshots and replay
come from the worker and JetStream. There is no periodic app status polling.

## Ticket and connection

- The authenticated resource's `event-ticket` endpoint verifies access to the actual
  operation before signing. Existing scopes and per-resource ownership checks still apply.
- `{ url, expiresAt, operationId }` names one operation, one read-only purpose, and a
  60-second window in which to connect. The worker checks the signed ID against
  the path before loading operation state. Operation tickets cannot authorize audio,
  reader commands, or any other worker route. A ticket is not a session, OAuth token,
  or internal worker bearer. Do not log or persist it.
- Open the returned absolute URL on the worker, with no cookies or authorization
  header. The worker sends the current snapshot immediately, then newer snapshots.
  An active ticketed stream is bounded to five minutes. A terminal snapshot ends it.
- Reconnect by obtaining a fresh ticket and passing the last SSE ID for that operation
  as `sinceEventId` on its URL. Only reuse IDs for the same operation. A new operation
  starts without a cursor. The initial durable snapshot also covers missed or expired
  replay history. Browser retries are bounded and teardown aborts both the initial call
  and the live connection.
- The public worker URL must be reachable from the client. Set
  `COMPUTE_WORKER_PUBLIC_URL` when internal and client-facing addresses differ. Use HTTPS
  for hosted instances, keep existing localhost/desktop configuration, and keep ticket
  query strings out of reverse-proxy access logs. If hosted separately, upgrade the
  worker first: it accepts the current app's internal bearer as well as new tickets.
  Then update the app. The old app URLs are intentionally retired without redirects.

## Public API and private callers

The public v1 operation tickets cover upload conversion, audiobook generation and
assembly, and saved-document playback preparation and generation.

| Source | Authorization | What to do |
| --- | --- | --- |
| Upload conversion | `documents:read` | Read the upload's `eventTicketUrl` for its operation ID; reread upload status on completion to register the result. |
| Audiobook operation | `documents:read` | Request the audiobook resource's `event-ticket?opId=...`; reread the audiobook after terminal progress, and follow any new operation ID. |
| Saved-document plan | `documents:read` + `audio:generate` | `POST /api/v1/documents/{id}/playback/prepare` returns `202` with an inline `eventTicket` while pending. Repeat preparation on completion or reconnect. |
| Playback generation | `documents:read` + `audio:generate` | The cursor response identifies its current `workerOpId`; get a ticket using the session's `eventTicketUrl?operationId=...`. Refresh the session timeline on snapshots. |

Users of the previous public `/events` URLs must switch to the matching
`/event-ticket` response. The app also uses resource-specific tickets for
previews, account export, maintenance, local voice downloads and email tests.
The internal worker bearer stream remains available to infrastructure clients.

Reader bootstrap is different: it still owns a complete authenticated reader snapshot.
While pending, the app's short bootstrap response returns a stream ticket that shows
only status and PDF parse progress, not worker artifacts or plan results. On a terminal
event the client reads the bootstrap snapshot again, switching to the next operation if
needed. The operation comes from the authenticated reader’s pinned layout, not a
caller-provided operation ID. Closing or reconnecting does not replace an active job.

Public playback uses the same reduced bootstrap view for pending preparation.
The ready response supplies the canonical plan and an initial position, not the
private renderer payload. Start a session and activate its cursor before using
the timeline and direct audio URL. See [Public API](PUBLIC_API.md) for that
lifecycle. A cursor response can replace the generation operation; do not
reuse a previous operation's event ID or treat a terminal generation snapshot
as the end of the playback session.

Reader command SSE, connected-app reader-state invalidations and audio also
go directly to the worker, but these are separate capabilities. A public app
with `reader:read` obtains the observer URL from
`GET /api/v1/reader/event-ticket`. It receives a payload-free `changed` event,
not a persisted reader snapshot; call `GET /api/v1/reader?mode=shared-live`
to read current shared context without prompting. Get a fresh ticket whenever
the bounded stream closes. The signed observer URL cannot read audio, issue
reader commands or subscribe to operation events. Private reader tabs use
their own command and publisher tickets. [Reader context](READER_AGENT_CONTEXT.md)
defines the consent and live channel. MCP protocol responses are separate
from worker events and do not carry signed playback audio URLs.
