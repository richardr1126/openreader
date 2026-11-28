# V5 Authentication and Credential-Broker Plan

## Decision

OpenReader v5 will remove all application-database access from the compute
worker. The Next.js application remains the only owner of users, sessions,
admin configuration, and encrypted TTS provider credentials. When a worker
begins a TTS generation job, it resolves the requested provider through one
authenticated credential-broker endpoint owned by the application.

This is a hard architectural cut, not a compatibility layer:

- one app-owned provider resolver;
- one worker-to-app credential-broker contract;
- no worker database resolver or database fallback;
- no provider credentials in NATS jobs, operation state, events, logs, or
  artifacts;
- no `POSTGRES_URL`, SQLite database path, or `AUTH_SECRET` in the standalone
  worker environment;
- no `@openreader/database` or `drizzle-orm` dependency in the compute-worker
  package after the migration.

The current v4 storage contract remains intact: provider credentials already
stored in the database continue to be encrypted and decrypted by the app using
`AUTH_SECRET`. V5 has not shipped, so no released worker-database contract must
be preserved. Moving provider encryption to a second at-rest key would require
a migration for existing v4 installations and is not part of this plan.

Implementation history and acceptance evidence should be recorded at the end
of this document as each phase lands.

---

## Goals

1. Make SQL and authentication state exclusively app-owned.
2. Remove `AUTH_SECRET` and application database credentials from the compute
   worker.
3. Resolve TTS provider configuration at job execution time without persisting
   plaintext or encrypted provider secrets in the worker queue.
4. Preserve existing v4 provider ciphertext without a re-encryption migration.
5. Keep browser, app-server, and worker authentication mechanisms distinct and
   explicit.
6. Fail closed when the broker is unavailable, unauthenticated, or unable to
   resolve an enabled provider.
7. Delete the superseded worker resolver, dependencies, configuration, tests,
   and documentation in the same change that adopts the broker.
8. Prove the full and slim deployment topologies work from fresh volumes and
   across an upgrade containing existing encrypted provider records.

## Non-Goals

- Do not send provider credentials in a NATS job, even as an encrypted blob.
- Do not add a worker database role or grant the worker read-only SQL access.
- Do not retain a worker database fallback for mixed v5 revisions.
- Do not proxy all TTS synthesis through Next.js; the worker continues calling
  configured TTS providers directly.
- Do not invent application-layer encryption on top of HTTPS. Transport
  encryption and authenticated endpoints own in-transit protection.
- Do not change browser playback-token semantics as part of the broker cut.
- Do not split public audio and private control routes onto separate listeners
  in this plan.
- Do not introduce a second provider-at-rest encryption key without a complete
  v4 data migration design.

---

## Authentication Boundaries

V5 has six explicit request boundaries. A credential valid at one boundary
must not be reused by a browser at another boundary. The fifth exists only in
the desktop app (`plan-docs/DESKTOP_SINGLE_OWNER.md`).

| Boundary | Authentication | Authorization purpose |
| --- | --- | --- |
| Browser to Next.js | Better Auth session/cookie | User identity, document ownership, admin access, quota decisions |
| Next.js to compute worker | `COMPUTE_WORKER_TOKEN` bearer token | Create, inspect, update, and clean up worker operations |
| Browser to worker audio | Short-lived `TTS_PLAYBACK_TOKEN_SECRET` HMAC token | Read one playback session scoped to one user and document |
| Compute worker to Next.js broker | `COMPUTE_CREDENTIAL_BROKER_TOKEN` bearer token | Resolve one enabled TTS provider for execution |
| Desktop shell to Next.js | Per-launch `DESKTOP_LAUNCH_TOKEN` bearer token | Obtain one boundary-1 session for the single desktop owner |
| External app to Next.js v1 | Scoped OAuth access token with the instance's `/api/v1` audience | User-approved library and audiobook operations only; no private/admin or worker access |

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

### Next.js to compute worker

`COMPUTE_WORKER_TOKEN` continues protecting every worker control route except
health checks and the intentionally browser-reachable playback audio route.
The app sends this token only in the `Authorization` header.

The token must never appear in:

- browser responses;
- playback URLs;
- operation bodies;
- NATS payloads;
- application or worker logs.

### Browser to worker audio

Direct browser-to-worker playback remains intentional. Next.js creates a
short-lived HMAC token containing the canonical playback session, user,
storage-user, document, and expiry scope. The worker verifies the signature,
expiry, URL session identifier, and stored session scope before returning
audio.

The public audio token is not a worker-control credential and cannot create,
resolve, cancel, or clean up operations.

### Compute worker to credential broker

The worker uses a dedicated broker token when it needs an enabled provider for
actual synthesis. The broker token proves that the caller is a trusted worker;
it does not grant admin UI access, user-session access, or general-purpose API
access.

The initial v5 contract permits a trusted worker to resolve an enabled
provider by reference. Per-operation signed grants are intentionally deferred:
the worker is already trusted to execute the queued provider request, and a
grant system would add expiry and replay state without removing the worker's
need to hold the provider credential during synthesis.

---

## Current Problem

Before this migration, the worker imported the application database and
duplicated provider lookup and `AUTH_SECRET`-based decryption logic. That
created several problems:

1. Standalone workers silently fall back to their own SQLite database when
   `POSTGRES_URL` is absent.
2. Full Compose therefore queries an unmigrated database and fails with errors
   such as `no such table: admin_providers`.
3. Supplying Postgres to the worker would expose the wider application database
   even though the worker needs only provider execution configuration.
4. Supplying `AUTH_SECRET` to the worker expands the impact of a worker-secret
   compromise into the application authentication boundary.
5. Provider-selection and decryption behavior exists in both the Next.js and
   compute-worker packages and can drift.

The worker has no other source-level application-database usage. Removing its
provider resolver eliminates the worker's reason to depend on SQL entirely.

---

## Target Flow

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

### Route

The canonical route is:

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
- impose the normal small JSON request-size limit;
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

The worker derives a domain-separated segment-text fingerprint subkey from
`TTS_PLAYBACK_TOKEN_SECRET`. This replaces the former incidental use of
`AUTH_SECRET` without adding another deployment secret or reusing the playback
token directly as the text HMAC key.

### Embedded worker

Bootstrap supplies the embedded worker child process with the local broker URL
and broker token. The endpoint may not be reachable during initial process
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

V5 must not add a process-global provider cache. Resolving once per job keeps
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

## Implementation Phases

### Phase 0: Lock the boundary with tests

Status: complete (2026-08-27).

Before changing runtime ownership, add focused assertions for the intended hard
cut:

- the broker rejects missing and invalid authentication;
- existing app-side provider resolution selects enabled providers and decrypts
  v4 records;
- queued playback requests contain provider references but no provider API key;
- compute-worker source outside test fixtures has no allowed long-term database
  boundary.

Gate:

- tests describe the target ownership without requiring the old worker resolver
  to remain after the migration;
- fixtures use unmistakably synthetic secrets and assert they do not leak.

### Phase 1: Add the app-owned broker

Status: complete (2026-08-27).

1. Extract or reuse one canonical app-owned provider-execution resolver.
2. Add the authenticated internal broker route.
3. Add strict request and response schemas.
4. Add stable error codes and secret-safe logging.
5. Set no-store response headers.
6. Add route tests for authentication, enabled/disabled providers, default
   selection, v4 ciphertext decryption, and degraded database behavior.

Gate:

- no provider query or decryption logic is copied into the route;
- the route delegates to the canonical app resolver;
- no unauthenticated response distinguishes unknown from configured providers;
- tests prove headers and response bodies are not logged.

### Phase 2: Move worker execution to the broker

Status: complete (2026-08-27).

1. Add a small worker broker client with bounded timeout and abort support.
2. Resolve the provider immediately before segment synthesis.
3. Map stable broker error codes into terminal or retryable worker errors.
4. Keep credentials local to the current handler invocation.
5. Test successful resolution, timeout, authentication failure, disabled
   providers, retry behavior, abort behavior, and secret redaction.

Gate:

- real generation uses only broker-supplied execution configuration;
- retries never serialize the credential;
- provider edits apply to the next generation job;
- an unavailable broker produces an actionable job error rather than a silent
  fallback.

### Phase 3: Delete worker database ownership

Status: complete (2026-08-27).

Delete in the same change:

- `packages/compute-worker/src/jobs/tts-credentials.ts`;
- worker imports of `@openreader/database` and Drizzle;
- `@openreader/database` and `drizzle-orm` from the worker package manifest when
  no remaining reference exists;
- worker-side `AUTH_SECRET`, `POSTGRES_URL`, and `SQLITE_DB_PATH` documentation;
- worker tests that exercise its deleted SQL/decryption implementation;
- architecture exceptions that describe provider SQL as worker-readable.

Do not leave a deprecated wrapper, environment fallback, feature flag, or dual
resolver. The broker client becomes the only production implementation.

Gate:

- repository search finds no database package import under worker source;
- the worker image contains no application database package solely through a
  direct worker dependency;
- worker startup and non-TTS jobs require no app database variables;
- compute-boundary tests reject future worker database imports.

### Phase 4: Wire every deployment topology

Status: complete (2026-08-27).

Update:

- embedded development and production bootstrap;
- slim and local-slim Compose examples;
- full and local-full Compose examples;
- standalone worker environment template;
- Railway/Vercel deployment examples;
- active environment-variable reference.

Full Compose points the worker broker URL at the internal app service and no
longer gives the worker Postgres access. Public deployments use an HTTPS app
origin. Local examples may retain clearly documented local-only token defaults;
the Compose guide must continue warning users to replace them outside a trusted
local network.

Gate:

- configuration has one documented owner per variable;
- the app and worker share only the tokens required by their explicit
  boundaries;
- full Compose contains no worker `POSTGRES_URL` or `AUTH_SECRET`;
- browser-facing URLs contain neither broker nor worker-control tokens.

### Phase 5: Fresh-stack and upgrade verification

Status: complete (2026-08-30).

Use fresh volumes for the first pass, then verify an upgrade-shaped database
containing a v4-encrypted shared provider.

Required journeys:

1. Slim fresh stack seeds its provider and produces playback.
2. Full fresh stack seeds its provider and produces playback without worker SQL
   access.
3. Local-full fresh stack behaves the same using locally built images.
4. A v4 provider record encrypted with the existing `AUTH_SECRET` remains
   usable after starting v5.
5. Disabling a provider in the admin UI causes the next job to fail closed.
6. Editing a provider causes the next job to use the new configuration without
   restarting the worker.
7. Invalid broker authentication produces no credential response and no secret
   log entry.

Browser verification must follow the repository's browser-first testing rule:
observe playback through the visible application before updating or adding the
smallest Playwright coverage. Deterministic protocol, redaction, and failure
semantics belong in Vitest.

Gate:

- all required journeys pass;
- Vitest, types, lint, build, OpenAPI, compute-boundary, and relevant Playwright
  checks pass;
- the full Compose `admin_providers` failure cannot recur because the worker no
  longer opens an application database;
- running services are left in the state explicitly requested for the test
  session, without duplicate Compose or Playwright-owned stacks.

### Phase 6: Documentation and final audit

Status: complete (2026-09-02).

Update active documentation to explain:

- the five authentication boundaries;
- the difference between control, broker, and playback tokens;
- why `AUTH_SECRET` remains app-only;
- required HTTPS for a remote broker;
- local-only Compose defaults;
- deployment and rotation procedures;
- broker failure troubleshooting without logging secrets.

Update other v5 architecture documents that currently describe narrow worker
SQL access. Do not rewrite frozen, versioned v4 documentation to describe v5.

Final audit searches for:

- worker database imports;
- worker `AUTH_SECRET`, `POSTGRES_URL`, and `SQLITE_DB_PATH` references;
- duplicate provider resolution/decryption implementations;
- provider API keys in queue and operation types;
- broker or control tokens in client bundles and responses;
- active documentation that teaches the retired worker-database path.

Gate:

- code, generated contracts, tests, Compose examples, environment templates,
  and active docs describe the same architecture;
- no compatibility implementation remains for an unreleased v5 path;
- completed work and verification evidence are recorded below.

---

## Required Test Inventory

### App broker tests

- accepts the exact configured broker bearer token;
- rejects missing, malformed, and incorrect bearer tokens;
- rejects invalid provider references;
- resolves an enabled provider by slug;
- preserves current preferred-provider selection when a built-in reference is
  used;
- rejects disabled or missing providers without revealing credentials;
- decrypts a provider record produced by the v4 `AUTH_SECRET` contract;
- sends no-store headers;
- redacts API keys and authorization headers from success and failure logs.

### Worker broker-client tests

- sends only provider reference and broker authorization;
- parses the canonical execution configuration;
- propagates cancellation;
- applies bounded timeout and retry classification;
- treats `401`, invalid response schemas, and unavailable providers as closed
  failures;
- never includes response bodies in errors;
- holds credentials only in the current generation invocation.

### Boundary tests

- compute-worker source cannot import `@openreader/database`;
- worker manifests cannot depend directly on the database package or Drizzle;
- queued jobs, operation state, events, plans, and sidecars do not contain a
  sentinel API key;
- browser bundles and playback responses do not contain worker or broker
  bearer tokens;
- playback audio continues requiring a valid, scoped, unexpired HMAC token;
- worker control routes continue requiring `COMPUTE_WORKER_TOKEN`.

### Deployment tests

- embedded SQLite playback;
- standalone Postgres playback without worker DB variables;
- remote-style HTTPS broker URL configuration;
- provider edit and disable behavior across subsequent jobs;
- clean startup with new volumes;
- upgrade-shaped startup with an existing v4-encrypted provider.

---

## Secret Rotation

Each secret has a distinct operational effect:

| Secret | Rotation effect |
| --- | --- |
| `AUTH_SECRET` | Existing Better Auth sessions and stored provider ciphertext are affected under the existing v4 contract |
| `COMPUTE_WORKER_TOKEN` | App-to-worker control calls fail until app and worker agree |
| `COMPUTE_CREDENTIAL_BROKER_TOKEN` | Worker credential resolution fails until app and worker agree |
| `TTS_PLAYBACK_TOKEN_SECRET` | Existing signed playback URLs become invalid until new sessions issue new URLs; segment text fingerprints also rotate and may be regenerated |

For v5, rotation is coordinated configuration replacement followed by app and
worker restart. Dual-token acceptance is not added preemptively. If zero-downtime
rotation becomes a real deployment requirement, it should be designed as an
explicit multi-key contract rather than an undocumented comma-separated
fallback.

---

## Release Acceptance Criteria

The authentication migration is complete only when all of the following are
true:

- Next.js is the sole application-database owner.
- Next.js contains the sole provider lookup and at-rest decryption logic.
- Existing v4-encrypted provider records work without re-entry or re-encryption.
- Compute workers receive neither `AUTH_SECRET` nor application database
  credentials.
- Compute workers have no database or Drizzle dependency.
- Provider secrets exist only in the app during resolution, in the authenticated
  broker response in transit, in worker memory during execution, and at the
  upstream provider boundary.
- Provider secrets never enter NATS, operation state, SSE, storage artifacts,
  browser state, or logs.
- Full Compose playback works from new volumes without an `admin_providers`
  database error.
- Current control-route and signed-audio authorization behavior remains intact.
- Active documentation explains local defaults and remote HTTPS requirements.
- No old worker credential resolver, fallback, feature flag, or duplicate test
  remains.

---

## Completed Work

Implementation checkpoint on 2026-08-27:

- Added one shared, strict credential-broker contract and the authenticated
  `POST /api/internal/compute/tts-credentials` app route. The route authenticates
  before reading its bounded body, delegates to the canonical app resolver,
  returns no-store responses, and emits only stable redacted failures.
- Preserved the v4 provider ciphertext contract. Route tests decrypt a provider
  created through the existing app `AUTH_SECRET` implementation and cover
  missing/wrong auth, invalid and oversized input, disabled providers,
  decryption failure, and unavailable app dependencies.
- Replaced worker SQL lookup/decryption with one bounded broker client. It
  enforces the canonical route, rejects public plain HTTP, supports cancellation
  and timeout, retries only transient failures, and never includes response
  bodies or credentials in errors.
- Deleted the worker credential resolver and removed direct database/Drizzle
  dependencies, Docker copies, `AUTH_SECRET`, `POSTGRES_URL`, and
  `SQLITE_DB_PATH`. A boundary test and built-image inspection enforce the cut.
- Replaced the worker's incidental `AUTH_SECRET` use for private segment text
  fingerprints with a domain-separated subkey derived from the already-required
  playback-signing secret, avoiding another configuration variable.
- Wired embedded bootstrap, all four Compose examples, standalone worker
  templates, and active deployment/reference documentation. Compose now also
  forwards the already documented anonymous-session switch with a secure
  `false` default.
- Updated the hard-cut Next route inventory and the cleanup/playback architecture
  documents so none retain the old provider-SQL exception.

Verification recorded at this checkpoint:

- focused broker/boundary coverage passed: 7 files, 31 tests, followed by the
  expanded broker and route-map coverage: 3 files, 34 tests;
- the final full Vitest suite passed: 122 files, 612 tests;
- root and compute-worker TypeScript checks passed;
- route-error, compute-boundary, OpenAPI, and server-bundle guards passed;
- active documentation and Next.js production builds passed;
- both local-full Docker images built successfully and all four Compose files
  passed configuration validation;
- a fresh local-full stack migrated and seeded Postgres, rejected an
  unauthenticated broker request with `401`, resolved the seeded provider from
  the built worker, and synthesized a 43,093-byte MP3 through Kokoro;
- the running built worker contained neither database packages nor app
  auth/database environment variables.

Live browser checkpoint on 2026-08-28:

- Rebuilt and ran exactly one local-full Compose project, uploaded the repository
  sample EPUB, and observed visible broker-backed playback transition from
  `Preparing audio…` to Pause with a moving global timeline.
- Disabled the seeded Kokoro provider while the worker remained running. The
  next uncached Chapter XXIV job failed closed with `PROVIDER_UNAVAILABLE` and
  emitted no credential or response-body data.
- Fixed the client start-buffer loop so a terminal failed seek layout immediately
  clears loading, returns the control to Play, and displays the existing paused-
  playback error instead of polling for 60 seconds.
- Changed the provider's default model while the worker remained running and
  verified the broker returned the edited non-secret configuration. Kokoro's
  resulting `400` responses proved the job consumed the edit rather than a
  worker cache; the original provider values were restored afterward.
- Fixed playback generation so an active run whose required segment has only an
  error artifact is terminal failed instead of incorrectly succeeding with no
  playable buffer. Stale or cancelled runs remain unaffected.
- Fixed alignment in-flight cleanup so a caught, best-effort Whisper timeout no
  longer creates a second unhandled rejection and crashes the worker. A cold
  model run reached 100%, survived the alignment deadline, completed, and then
  played Chapter XXIV from the restored provider.
- Paused playback after verification and left the single local-full stack
  running for inspection.
- Inserted a temporary upgrade-shaped provider using the unchanged v4
  AES-256-GCM ciphertext and IV contract, derived from the running app's
  existing `AUTH_SECRET`. The running worker resolved it through the v5 broker
  with the expected provider configuration and credential, proving that no
  provider schema or re-encryption migration is required. The temporary row was
  removed immediately after the check.

Fresh slim and dependency-upgrade checkpoint on 2026-08-29:

- A genuinely fresh local-slim SQLite volume exposed Better Auth 1.7's required
  account `issuer` identity field during signup. Added deterministic SQLite and
  Postgres migrations: credential accounts backfill to `local:credential`, the
  only configured social provider backfills to `local:oauth:github`, and an
  unknown legacy provider fails closed instead of receiving a guessed identity.
  This account-schema migration is a consequence of the dependency upgrade; it
  is unrelated to provider encryption and does not alter v4 provider rows.
- Verified fresh signup after the account migration. The disposable account,
  seeded Kokoro provider, document upload, EPUB reader, and broker-backed
  synthesis all worked in the built local-slim image.
- Fixed the embedded image's Next.js bind address so the same-container worker
  can reach the private loopback broker URL. The public `BASE_URL` remains the
  browser/auth origin, while Next.js listens on `0.0.0.0`; an unauthenticated
  internal broker request remains reachable but correctly returns `401`.
- A true zero-model browser run reached audible EPUB playback in 2.8 seconds
  while the UI simultaneously reported the cold Whisper download. Playback
  audio now becomes ready before best-effort word alignment, and the worker
  backfills exact word timing and emits a refresh when alignment completes.
  The live job succeeded in 15.9 seconds with no broker or playback error.
- Added a worker regression proving completed audio is published while
  alignment is still pending and exact timing is persisted afterward. The
  playback read model deliberately avoids caching that transitional sidecar so
  a live timeline can observe the alignment backfill.
- Follow-up EPUB timing audit found that the first implementation waited for
  the entire nine-segment ahead window before starting the first alignment.
  Generation now keeps audio-first readiness while running one ordered
  alignment lane beside later synthesis. Timeline rows label proportional and
  exact timing so the client refreshes the active word schedule until the exact
  backfill arrives. Regression coverage holds the second synthesis open and
  proves the first segment is already exactly aligned.
- Reused and recreated only the single
  `openreader-local-slim-fresh-20260828` Compose project throughout this check;
  no competing stack or Playwright web server was started. Its volumes remain
  preserved after the project was stopped for the subsequent full-stack check.

Postgres upgrade and standalone-worker checkpoint on 2026-08-30:

- Confirmed the preserved local-full Postgres database predated the Better Auth
  account change: the `account` table had no `issuer` column. Inserted one
  clearly synthetic pre-migration credential account, started the new image,
  and verified the migration produced `issuer=local:credential`, rewrote
  `accountId` to the linked user ID, and created the unique
  `(issuer, accountId)` index. The synthetic pre-migration row and user were
  removed immediately afterward.
- Created a disposable account through the visible signup UI after that real
  Postgres upgrade, proving the upgraded Better Auth schema works beyond the
  migration fixture. Uploaded the sample EPUB through the library UI and
  observed broker-backed playback reach Pause with a moving timeline.
- The standalone worker synthesized four MP3 segments, served the first audio
  byte, and completed the playback job successfully in 21.3 seconds. Its logs
  contained no `admin_providers`, broker, or playback error.
- Final verification passed: 124 Vitest files / 616 tests, root and worker type
  checks, ESLint, route-error and compute-boundary guards, generated OpenAPI,
  Next.js production build and bundle guard, documentation build, both local
  Docker images, and Compose service health.
- Exactly one OpenReader project is running: `openreader-local-full-build` on
  port 3003. Playback is paused and the upgraded EPUB reader remains open for
  inspection; the slim project is stopped with its volume preserved.

True v4.4.0-to-v5 full-Compose upgrade checkpoint on 2026-09-02:

- Started the published `v4.4.0` web and compute-worker images with the released
  full-Compose topology and fresh named Postgres, SeaweedFS, NATS, and docstore
  volumes. Through the visible application, created a disposable credential
  account, accepted onboarding, created a folder and encrypted Markdown
  document, opened the document to persist `html:1:1`, and initiated TTS through
  the v4 encrypted shared Kokoro provider.
- Recorded the pre-upgrade database shape: the credential account had no
  `issuer` column, the provider retained its v4 AES-256-GCM ciphertext and IV,
  and five legacy TTS segment rows/artifacts existed. Stopped the project without
  `-v`, built the current web and standalone-worker images, and started them with
  the same Compose project name and the same four volumes.
- Startup migrated the credential account to `issuer=local:credential`,
  normalized `accountId` to the user ID, preserved the account, authenticated
  session, document, folder, onboarding row, reading locator, and provider
  ciphertext, and removed the legacy TTS tables plus five `tts_segments_v2/`
  objects.
- Reloaded the already-authenticated reader after the image replacement. The
  preserved document rendered from object storage, the library still showed its
  folder, and playback using the v4-encrypted provider moved from
  `Preparing audio…` to a progressing timeline while model-download SSE advanced
  from 8% to 91%. The standalone worker normalized and served the new MP3 and
  completed the playback job successfully.
- The upgraded worker has no app database or `AUTH_SECRET` environment variable,
  emitted no `admin_providers`/broker/playback error, and created no ONNX `.ses`
  telemetry identifier. Exactly one project, `openreader-v5-upgrade-check`, is
  running on port 3003 for inspection.

## Release-wide Follow-up

- Run the final Playwright matrix after stopping this single Compose project so
  the test-owned server can use port 3003 without creating a competing stack.
- Repeat the release-wide verification commands and CI dispatch after the final
  version/changelog changes. The authentication boundary audit itself is clean:
  the worker has no database dependency or app secret, active docs teach only
  the broker path, and the live v4.4.0 upgrade journey passed.
- Stop or leave the single Compose stack running according to the active test
  session request; never start a Playwright-owned stack on the same ports.

## Opt-in account email implementation — 2026-09-13

- Added DB-backed **Admin → Email** configuration without a schema migration.
  The Resend key is encrypted with the existing `AUTH_SECRET` helper and is
  never returned by an admin or public runtime response.
- Better Auth is now resolved asynchronously from cached enabled/disabled
  configurations on each request. Enabled password sign-in fails closed for
  unverified accounts; verification and reset tokens expire after one hour and
  password reset revokes existing sessions.
- Verification, recovery, and test mail use the durable `email_delivery`
  operation. NATS stores an encrypted envelope and nonsensitive identifiers;
  the standalone worker retains no SQL access or `AUTH_SECRET` and fetches
  execution data through `/api/internal/compute/email-execution` using the
  existing broker token.
- Email has a dedicated JetStream consumer with concurrency one. The worker
  uses the official Resend SDK, fixed escaped HTML/plain-text templates, and
  the delivery UUID as the Resend idempotency key. Successful operation state
  says `accepted`, not delivered.

## Desktop owner session — 2026-10-14

- Added the fifth boundary from `plan-docs/DESKTOP_SINGLE_OWNER.md`:
  `src/lib/server/auth/desktop-owner.ts` (Better Auth plugin and owner
  creation), registered by `src/lib/server/auth/auth.ts` only when
  `src/lib/server/auth/desktop-launch-token.ts` reports a configured token.
- The owner id lives in the `desktopOwner` `admin_settings` row
  (`{ version: 1, userId }`); no schema change or migration.
- `packages/bootstrap` builds every embedded child environment through
  `embeddedServiceEnv`, which drops the token; preflight refuses a token shorter
  than 32 characters. Account email delivery refuses `.localhost` recipients, so
  nothing is ever queued for the owner's placeholder address.
- Coverage: `tests/unit/desktop-owner-session.vitest.spec.ts` drives the real
  Better Auth handler against a migrated SQLite database.

## Delegated public API access — 2026-11-01

- OAuth is boundary six, implemented entirely in Next.js with Better Auth and
  `@better-auth/oauth-provider` 1.7.15. Authorization code with S256 PKCE and
  device authorization issue scoped JWT access tokens for exactly
  `BASE_URL/api/v1`. Refresh tokens rotate. No OAuth token becomes a browser
  session or reaches private/admin, broker or worker routes. MCP is a separate
  resource, `BASE_URL/api/mcp`, added in phase 5 of `plan-docs/API_REFACTOR.md`.
- JWT signature, type, issuer, audience and expiry are verified locally. Current
  consent ID, approved scopes, account eligibility and client state are checked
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
