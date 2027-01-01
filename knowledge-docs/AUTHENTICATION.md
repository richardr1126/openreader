# Authentication and Credential Broker

## Decision

The compute worker has no application-database access. The Next.js
application is the only owner of users, sessions, admin configuration and
encrypted TTS provider credentials. When a worker begins a TTS generation job,
it resolves the requested provider through one authenticated credential-broker
endpoint owned by the application.

- one app-owned provider resolver;
- one worker-to-app credential-broker contract;
- no worker database resolver or database fallback;
- no provider credentials in NATS jobs, operation state, events, logs, or
  artifacts;
- no `POSTGRES_URL`, SQLite database path, or `AUTH_SECRET` in the standalone
  worker environment;
- no `@openreader/database` or `drizzle-orm` dependency in the compute-worker
  package.

Provider credentials stored by v4 stay encrypted and decrypted by the app with
`AUTH_SECRET`. Moving provider encryption to a second at-rest key would need a
migration for existing installations and is not planned.

## Constraints

- Never send provider credentials in a NATS job, even as an encrypted blob.
- Never give the worker a database role, even read-only.
- The worker calls TTS providers directly; synthesis is not proxied through
  Next.js.
- No application-layer encryption on top of HTTPS: transport encryption and
  authenticated endpoints own in-transit protection.
- No second provider-at-rest key without a complete v4 data migration.

---

## Authentication Boundaries

There are six explicit request boundaries. A credential valid at one boundary
must not be reused by a browser at another boundary. The fifth exists only in
the desktop app (`knowledge-docs/DESKTOP_SINGLE_OWNER.md`).

| Boundary | Authentication | Authorization purpose |
| --- | --- | --- |
| Browser to Next.js | Better Auth session/cookie | User identity, document ownership, admin access, quota decisions |
| Next.js to compute worker | `COMPUTE_WORKER_TOKEN` bearer token | Create, inspect, update, and clean up worker operations |
| Browser or connected API client to worker | Short-lived `TTS_PLAYBACK_TOKEN_SECRET` HMAC tokens signed for distinct purposes | Read one owned playback session's audio, subscribe to one operation's progress, or use a scoped reader command, state-observer or notification-publisher capability. Each SSE ticket has a one-minute connection window and the stream ends after at most five minutes. |
| Compute worker to Next.js broker | `COMPUTE_CREDENTIAL_BROKER_TOKEN` bearer token | Resolve one enabled TTS provider, and run the bounded SQL steps the worker needs (below) |
| Desktop shell to Next.js | Per-launch `DESKTOP_LAUNCH_TOKEN` bearer token | Obtain one boundary-1 session for the single desktop owner |
| External app to Next.js v1 or MCP | Scoped OAuth access token with the matching instance resource audience, `/api/v1` or `/api/mcp` | User-approved library, speech/audiobook and consent-based reader context/control operations. The v1 audience can request signed saved-document playback and progress URLs. No private/admin, broker or worker-token access. |

The compute-worker bearer token and credential-broker bearer token are
deliberately separate. The direction, receiving service, and permitted actions
are different. Neither token is ever returned to the browser.

### Desktop shell to Next.js

Only the desktop app sets `DESKTOP_LAUNCH_TOKEN`: the shell generates 32 random
bytes per launch and keeps them in memory and in the app process environment.
When it is unset, the Better Auth plugin that serves
`POST /api/auth/desktop/session` is not registered and the path returns 404.

The exchange compares the bearer token in constant time, refuses any request
carrying `Origin` or `Sec-Fetch-Site` (the shell calls it from its main process;
a browser page always sends one of them), and answers every failure with a bare
401. Rejections are logged with a reason code, never the token. The first
successful exchange creates the owner in one transaction (no credential
account, managed admin grant, `desktopOwner` record, `initialAdminBootstrapped`
marker, sign-ups closed, guest sessions off). Every exchange then creates a
Better Auth session for that recorded owner only, through Better Auth's own
session and cookie code; it never creates a second user or adopts an existing
account. After the exchange the desktop app runs on boundaries 1–4 unchanged.

The token is never forwarded to the embedded worker, NATS or SeaweedFS, and
never appears in a browser response, URL, log or the database.

### Browser to Next.js

Next.js remains the authenticated control plane. Before creating a worker
operation, it must continue to:

- resolve the Better Auth session;
- authorize access to the requested document and storage user;
- validate playback settings and provider selection;
- apply signup, admin, feature, and quota policy;
- construct canonical operation and playback identities.

The broker does not replace user authorization. It is reachable only after a
job has already been accepted through an app-authorized path.

Sign-in accepts `BASE_URL`'s origin plus each origin in `AUTH_TRUSTED_ORIGINS`
(for example localhost beside a LAN address). `trustedOriginsFromEnv` in
`src/lib/shared/urls.ts` is the one owner of that list; Better Auth and the
Maintenance address check both read it. An admin on a trusted origin that is
not `BASE_URL` loses nothing in the app itself: only links the app hands out
(share links, audiobook links, MCP and connected-app addresses) use `BASE_URL`.

### Next.js to compute worker

`COMPUTE_WORKER_TOKEN` protects internal worker control routes. Health checks
and the intentionally client-reachable playback audio, operation events,
reader command stream and reader-state observer/publisher endpoints have their
own narrower authorization contracts.
The app sends this token only in the `Authorization` header.

The token must never appear in:

- browser responses;
- playback URLs;
- operation bodies;
- NATS payloads;
- application or worker logs.

### Client to worker audio and events

Direct browser- and connected-client-to-worker playback is intentional. Next.js creates a
short-lived HMAC token containing the canonical playback session, user,
storage-user, document, and expiry scope. The worker verifies the signature,
expiry, URL session identifier, and stored session scope before returning
audio.

The public audio token is not a worker-control credential and cannot create,
resolve, cancel, or clean up operations.

For direct SSE, Next.js authorizes the resource and issues a separate operation
event ticket bound to its operation ID and view (ordinary operation or reduced
reader-bootstrap view). The signed URL opens only that stream. Reader-state
invalidations use a different observer token scoped to the user; an authorized
open reader can publish payload-free changes with its own publisher token.
Reader command tokens additionally scope the reader tab. None of these tokens
can be reused for audio or worker control. Clients obtain fresh tickets
through their authenticated app endpoints; neither the OAuth bearer nor
session cookies are forwarded to the worker. See
[Direct worker events](OPERATION_EVENT_STREAMS.md) and
[Public API](PUBLIC_API.md).

### Compute worker to credential broker

The worker uses a dedicated broker token when it needs an enabled provider for
actual synthesis. The broker token proves that the caller is a trusted worker;
it does not grant admin UI access, user-session access, or general-purpose API
access.

The contract permits a trusted worker to resolve an enabled
provider by reference. Per-operation signed grants are intentionally deferred:
the worker is already trusted to execute the queued provider request, and a
grant system would add expiry and replay state without removing the worker's
need to hold the provider credential during synthesis.

---

## Credential Flow

```text
Browser
  |
  | Better Auth session + playback request
  v
Next.js application
  |-- authorize user and document
  |-- persist/resolve provider configuration in app database
  |-- queue providerRef only
  v
NATS operation/job
  |  contains no provider credential
  v
Compute worker begins generation
  |
  | POST broker request with providerRef
  | Authorization: Bearer COMPUTE_CREDENTIAL_BROKER_TOKEN
  v
Next.js credential broker
  |-- authenticate worker
  |-- resolve enabled provider through the canonical app resolver
  |-- decrypt existing v4-compatible ciphertext with AUTH_SECRET
  |-- return execution configuration with Cache-Control: no-store
  v
Compute worker memory
  |-- use configuration for the current generation job only
  |-- call upstream TTS provider
  `-- release references when the job ends
```

The app returns the credential only when the worker needs it. The job queue
contains the stable provider reference and settings identity, preserving
operation reuse without turning NATS into a secret store.

---

## Credential-Broker Contract

### Routes

Every worker-to-app call is under `/api/internal/compute/` and uses the one
broker token (`authenticateCredentialBrokerRequest`):

| Route | Purpose |
| --- | --- |
| `POST tts-credentials` | Resolve one enabled provider for execution (this section) |
| `POST email-execution` | Fetch one email delivery's execution data |
| `GET limits/policy`, `POST limits/consume`, `POST limits/complete` | Compute limits (`COMPUTE_LIMITS.md`) |
| `POST storage` | Begin and report per-document audio usage measurement |
| `POST maintenance` | One named SQL step of a maintenance task (`executeMaintenanceStep`): user claims and finalization, storage cleanup queue, orphaned-blob leases |

Each route accepts a fixed action vocabulary and never arbitrary SQL,
identifiers or filters. The worker still never connects to the database.

The provider route is:

```text
POST /api/internal/compute/tts-credentials
```

It is an internal service endpoint even when the hosting platform makes the
Next.js origin publicly routable. Its bearer authentication is mandatory in
all environments, including local development and tests.

### Request

```json
{
  "providerRef": "kokoro"
}
```

Rules:

- reject a missing or malformed bearer token before reading provider data;
- require one normalized provider reference;
- read the body through `readBrokerJson` (`src/lib/server/api/body.ts`), the one
  64 KiB limit every broker route applies before parsing;
- do not accept SQL identifiers, arbitrary filters, encrypted values, or API
  keys from the worker;
- do not use user-controlled provider defaults that were not already captured
  in the authorized operation settings.

### Successful response

```json
{
  "providerRef": "kokoro",
  "providerType": "custom-openai",
  "apiKey": "...",
  "baseUrl": "http://kokoro-tts:8880/v1",
  "defaultModel": "kokoro",
  "defaultInstructions": null
}
```

The response contains only the execution configuration already required by the
worker. It must set:

```text
Cache-Control: no-store, private
Pragma: no-cache
```

No response value may be placed in an error message or structured log.

### Error responses

| Condition | Status | Stable error code |
| --- | ---: | --- |
| Missing or invalid broker token | `401` | `BROKER_UNAUTHORIZED` |
| Malformed provider reference | `400` | `PROVIDER_REF_INVALID` |
| Unknown or disabled provider | `404` | `PROVIDER_UNAVAILABLE` |
| Provider ciphertext cannot be decrypted | `500` | `PROVIDER_DECRYPT_FAILED` |
| Database or application dependency unavailable | `503` | `BROKER_UNAVAILABLE` |

Worker logs may record the stable code, provider-reference hash, operation ID,
and retry decision. They must not record response bodies, authorization
headers, base URLs containing credentials, or API keys.

### Transport

- Remote app/worker deployments must use HTTPS for
  `COMPUTE_CREDENTIAL_BROKER_URL`.
- Full Compose may use `http://openreader:3003` on its private Compose network.
- The broker must not be addressed through the browser-facing compute-worker
  URL.
- TLS certificate validation must not be disabled.
- Custom AES/RSA envelope code is not added. The worker necessarily receives
  plaintext in memory, so application-layer re-encryption would not protect a
  compromised worker and would introduce another long-lived decryption key.

---

## Configuration Contract

### Next.js application

The app retains:

```env
AUTH_SECRET=...
COMPUTE_WORKER_TOKEN=...
COMPUTE_CREDENTIAL_BROKER_TOKEN=...
TTS_PLAYBACK_TOKEN_SECRET=...
POSTGRES_URL=... # or app-owned SQLite
```

`AUTH_SECRET` continues decrypting provider records created by v4. It is never
sent by the broker and is no longer provided to the worker.

### Standalone compute worker

The worker receives:

```env
COMPUTE_WORKER_TOKEN=...
COMPUTE_CREDENTIAL_BROKER_URL=https://openreader.example.com/api/internal/compute/tts-credentials
COMPUTE_CREDENTIAL_BROKER_TOKEN=...
TTS_PLAYBACK_TOKEN_SECRET=...
NATS_URL=...
S3_*=...
```

The worker must not receive:

```env
AUTH_SECRET
POSTGRES_URL
SQLITE_DB_PATH
```

### Embedded worker

Bootstrap supplies the embedded worker child process with the local broker URL
and broker token. With the embedded worker, `TTS_PLAYBACK_TOKEN_SECRET` is
derived from `AUTH_SECRET` when unset (an explicit value wins); an external
worker cannot derive it and needs the explicit shared value. The endpoint may not be reachable during initial process
startup, but no credential is requested until an authenticated playback job is
executed after the Next.js server is ready.

There is no in-process shortcut. Embedded and standalone workers use the same
broker client and contract so only one production credential path exists.

---

## Runtime Rules

### Resolve once per generation job

The worker resolves credentials once when a generation job reaches actual
synthesis. It reuses that in-memory object for the segments generated by that
job and releases it when the handler finishes.

Do not add a process-global provider cache. Resolving once per job keeps
network overhead small while ensuring provider edits and disabling take effect
on the next job.

### Fail closed

If broker resolution fails, the worker must not:

- fall back to its environment;
- open SQLite;
- query Postgres;
- choose an arbitrary built-in provider;
- reuse credentials from a prior completed job;
- persist a credential so a retry can continue without the broker.

Transient network and `503` errors may follow the existing bounded job retry
policy. Authentication, malformed request, missing provider, and decryption
errors are terminal until configuration changes.

### Preserve identity and caching

Provider credentials are not part of audio cache identity. Existing stable
identity remains based on the provider reference, effective provider/model
settings, document/version, text, and playback settings. The broker response
must not be added to operation keys or serialized settings.

### No secret observability

Redaction tests must cover:

- app request logs;
- worker HTTP error handling;
- NATS queued jobs and operation state;
- SSE operation events;
- playback sidecars and plans;
- generated OpenAPI examples;
- browser responses other than the signed audio URL already intended for the
  browser.

---

## Secret Rotation

Each secret has a distinct operational effect:

| Secret | Rotation effect |
| --- | --- |
| `AUTH_SECRET` | Existing Better Auth sessions and stored provider ciphertext are affected under the existing v4 contract |
| `COMPUTE_WORKER_TOKEN` | App-to-worker control calls fail until app and worker agree |
| `COMPUTE_CREDENTIAL_BROKER_TOKEN` | Worker credential resolution fails until app and worker agree |
| `TTS_PLAYBACK_TOKEN_SECRET` | Existing signed playback URLs become invalid until new sessions issue new URLs; open reader streams reconnect with new tokens; cached audio is unaffected |

Rotation is coordinated configuration replacement followed by app and
worker restart. Dual-token acceptance is not added preemptively. If zero-downtime
rotation becomes a real deployment requirement, it should be designed as an
explicit multi-key contract rather than an undocumented comma-separated
fallback.

---

---

## Account Email

- **Admin → Email** configuration is stored in the database without a schema
  column. The Resend key is encrypted with the existing `AUTH_SECRET` helper
  and never returned by an admin or public runtime response.
- Better Auth is resolved per request from cached enabled/disabled
  configurations. With email enabled, password sign-in fails closed for
  unverified accounts; verification and reset tokens expire after one hour,
  and a password reset revokes existing sessions.
- Verification, recovery and test mail use the durable `email_delivery`
  operation. NATS stores an encrypted envelope and nonsensitive identifiers;
  the worker fetches execution data through
  `/api/internal/compute/email-execution` with the existing broker token.
- Email has its own JetStream consumer with concurrency one. The worker uses
  the Resend SDK, fixed escaped HTML and plain-text templates, and the delivery
  UUID as the idempotency key. Success is reported as `accepted`, not
  delivered. `.localhost` recipients (the desktop owner) are always refused.

## Delegated API Access (OAuth)

- OAuth is boundary six, implemented entirely in Next.js with Better Auth and
  `@better-auth/oauth-provider` 1.7.15. Authorization code with S256 PKCE and
  device authorization issue scoped JWT access tokens with one audience:
  `BASE_URL/api/v1` or `BASE_URL/api/mcp`. Device approval is Public API only.
  Browser authorization can cover both in one approval, but a token exchange
  or refresh must target one. A later approval replaces the approved scopes
  and audiences together. Refresh tokens rotate; OAuth tokens never become
  browser sessions or reach private/admin, broker or worker routes.
- JWT signature, type, issuer, audience and expiry are verified locally. Current
  consent ID, approved audience and scopes, account eligibility and client state are checked
  on every API request. Disconnect deletes consent, refresh/access rows and
  approved unexchanged device codes for that user/client. Token issuance binds
  refresh credentials to the same consent ID; reconnect cannot revive old grants.
  Device approval persists consent before the code becomes redeemable. Exchange
  binds that consent ID before code consumption, preventing a racing disconnect
  from recreating consent during token issuance.
- Offline grants outlive the approving browser session. Browser sign-out or
  expiry is not app revocation. Users revoke the grant through Connected apps;
  account suspension/deletion and client disabling also cut off bearer access.
- Consent uses a signed authorization query and shows the destination, requested
  scopes, shared quota and Unverified app warning. Guests cannot approve apps.
  Open client registration is controlled by the existing runtime settings system.
- Migration 0027 creates the OAuth/device/JWKS tables in both dialects. It does
  not replace users, sessions or existing encrypted provider configuration.
  Signing keys use the existing auth secret's encryption; no new environment
  secret or worker database access is introduced. Production migration remains
  an owner-coordinated deployment step.
