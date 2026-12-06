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

The public v1 tickets are upload conversion and audiobook progress. Upload resources
return `eventTicketUrl`. Users of the previous public `/events` URLs must switch to
the matching `/event-ticket` route and use its JSON response. The app also uses its
resource-specific tickets for playback generation, previews, account export, maintenance,
local voice downloads, and email tests. The worker's internal bearer stream remains
available to authenticated infrastructure clients on the same worker route.

Reader bootstrap is different: it still owns a complete authenticated reader snapshot.
While pending, the app's short bootstrap response returns a stream ticket that shows
only status and PDF parse progress, not worker artifacts or plan results. On a terminal
event the client reads the bootstrap snapshot again, switching to the next operation if
needed. The operation comes from the authenticated reader’s pinned layout, not a
caller-provided operation ID. Closing or reconnecting does not replace an active job.

Reader command SSE and audio already go directly to the worker, use separate credentials,
and do not change. MCP protocol responses are separate from job progress. Connected-app
reader-state events, public playback timeline access, and on-page word highlighting are
follow-ups, not part of this migration.
