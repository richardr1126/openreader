# Compute Limits

How OpenReader limits user-initiated compute, metered TTS and document intake,
provider throughput, queued work and worker execution. The contract lives in
`packages/runtime-config/src/compute-limits.ts`; the app side is in
`src/lib/server/compute-limits/`.

## Ownership

Everything shares one policy vocabulary, but each boundary enforces it with the
smallest correct mechanism:

- **Next.js and SQL** own per-user and site admission, active-work and usage
  limits.
- **The compute worker** owns local execution scheduling and provider-capacity
  coordination. It never reads the application database.
- **NATS JetStream** owns durable job and operation state. It is not a usage
  ledger.
- **Object storage** decides whether a derived artifact or TTS segment already
  exists.

Every action is configurable in **Settings → Admin → Limits** and through the
runtime seed JSON. User and provider limits have a direct enabled switch
(enabled means enforced). Worker safety limits are always enforced.

Constraints:

- Only new work counts. Artifact reuse, operation reuse, cached TTS audio and
  idempotent retries never consume usage twice.
- Provider credentials never reach NATS; the worker gets them from the
  authenticated credential broker for the provider calls it makes. Raw IP
  addresses and device identifiers reach neither NATS nor the worker.
- Cached playback, plan creation, alignment and export assembly are never billed
  as TTS characters, and synthesis is never interrupted mid-segment.
- `maxUploadMb` is a separate request and storage limit, and Better Auth request
  throttling is not a substitute for compute admission.

Limits are per user and per site only. The only IP-based check is the account
and guest creation cap (`src/lib/server/auth/creation-limits.ts`), which keeps
rolling counts in `compute_limit_buckets` under scope type `creation_ip` with an
IP hash labeled separately from session IP hashing. Migration 0027 removed the
earlier IP and device scopes, and the parser drops any `ip` or
`anonymous_device` rows still present in a saved policy while keeping its user
and site values.

## TTS threshold

TTS character allowance is a soft, segment-level threshold rather than a hard
cap. When an uncached segment is about to be synthesized:

1. If the bucket is already at or above its threshold, that segment is denied.
2. If it is below, the complete segment is allowed and charged once, even when
   it crosses the threshold.
3. Later uncached segments are denied until the bucket resets.
4. Cached segments stay available and are free.

This keeps sentence-level playback and bounds the overrun to one segment. Do not
return to whole-plan accounting or to `used + segmentCharacters <= threshold`.

```text
threshold                     50,000
current usage                 49,900
next uncached segment            420   allowed -> 50,320
following uncached segment             denied
cached segment at any ordinal          allowed, no charge
```

The atomic predicate is `used < threshold`, followed by `used += units` in the
same transaction, so concurrent callers cannot each cross the threshold.

## Terminology

| Term | Meaning | Owner |
| --- | --- | --- |
| Admission rate | How often new work may be requested | Next.js + SQL |
| Active limit | How much queued or running work may exist at once | Next.js SQL lease projection |
| Usage allowance | Metered work consumed in a fixed window | Next.js + SQL |
| Queue limit | How much unstarted work may wait for a kind | Worker and NATS |
| Execution limit | How many jobs or expensive phases may run together | Worker scheduler |
| Provider limit | Requests, characters and calls in flight against one provider | Worker + NATS KV |
| Threshold | A soft usage boundary that permits the unit which crosses it | SQL usage engine |
| Cap | A strict boundary that may not be exceeded | Admission and scheduler |

An **action** is a policy identity (`COMPUTE_ACTIONS`). Most match a worker
operation kind. Two are metered sub-actions with usage only and no execution
policy:

- `tts_synthesis`: characters, charged per uncached segment inside a
  `tts_playback` operation;
- `document_intake`: files, charged once per new document before any source
  fetch or transfer (`src/lib/server/documents/intake.ts`).

`tts_playback_document` schedules whole-document (audiobook) `tts_playback`
operations apart from interactive playback. They publish to
`jobs.tts_playback_document` with their own consumer, so an hours-long export
queues behind other exports on any replica instead of holding the interactive
playback slot.

Adding a worker operation kind must fail type checking until it declares an
admission and an execution policy. Metered sub-actions are declared explicitly.
A stored policy saved before an additive action existed
(`ADDITIVE_COMPUTE_ACTIONS`) is completed with that action's defaults; unknown
actions are rejected.

## Policy document

The runtime setting `computeLimitPolicies` is one versioned, fully validated
document (`ComputeLimitPolicyDocument`, `schemaVersion: 2`). One document allows
cross-field validation, atomic admin saves, one policy version for worker
refresh and complete seed coverage. It holds a policy per action, worker totals
and resources (including `policyRefreshSeconds`, default 300) and provider
defaults with per-provider overrides.

Validation:

- Exactly the supported schema version, action keys and fields; anything
  unknown is rejected.
- Every count and duration is a positive integer.
- `tts_synthesis` usage is `characters` with `soft_unit`; `document_intake` is
  `files` with `strict`. Other actions may not have usage entries until they
  wire a measured unit at their owning boundary, and their admission is strict.
- Active limits are `user` or `site`.
- Provider override keys must be valid provider references.
- An action cannot request more concurrency or resource units than the worker
  owns.

## Defaults

The maintained default leaves every operation admission limit and both usage
allowances disabled; the values are opt-in guardrails for a public or shared
install. Worker, resource and provider capacity stay enforced.

| Action | User admission windows | User active | Site active | Queue / per-worker |
| --- | --- | ---: | ---: | --- |
| `tts_playback` | 12 / 60 s; 60 / hour | 2 | 50 | 100 / 2 |
| `tts_playback_document` | 6 / 600 s; 30 / day | 1 | 20 | 50 / 1 (6-hour queue age) |
| `tts_playback_plan` | 12 / 60 s; 60 / hour | 2 | 20 | 100 / 1 |
| `pdf_layout` | 8 / 60 s; 24 / 600 s | 1 | 8 | 50 / 1 |
| `tts_playback_export` | 2 / 600 s; 6 / day | 1 | 4 | 20 / 1 |
| `document_preview` | 30 / 600 s; 200 / day | 4 | 20 | 200 / 1 |
| `document_conversion` | 4 / 600 s; 20 / day | 1 | 8 | 50 / 1 |
| `account_export` | 2 / hour; 4 / day | 1 | 4 | 20 / 1 |

Daily usage allowances, when enabled: `tts_synthesis` 50,000 characters for
anonymous users and 500,000 for signed-in users; `document_intake` 10 files for
anonymous users and 100 for signed-in users.

Worker defaults are `maxExecutingPerWorker` 3, one unit each of `cpu_heavy`,
`model_inference`, `whisper_alignment`, `ffmpeg` and `libreoffice`, and two of
`archive_io`. Provider defaults are enabled with 3 concurrent requests, 60
requests and 100,000 characters per minute, and a 30-second maximum wait.

## Admin settings and seed

**Settings → Admin → Limits** has a card per action with its enabled switch and
numeric controls, worker totals and resources, and provider defaults and
overrides. It explains that the TTS character value is a soft per-segment
threshold and that cached audio is free, refuses to save an invalid document
with one clear error, resets the whole document to defaults, and shows whether
the value comes from the default, the seed or an admin.

Unknown policy fields fail the complete seed before any setting or provider is
written, matching the seed's all-or-nothing validation. When the contract
changes, update `examples/openreader-seed.json`, the environment and admin docs,
seed parsing and full-key coverage tests, and the client `RuntimeConfig` shape
together. `tests/unit/compute-limit-policy.vitest.spec.ts` checks that the
example below equals `DEFAULT_COMPUTE_LIMIT_POLICIES`.

Both seed forms must support the complete policy document:

```json
{
  "version": 1,
  "runtimeConfig": {
    "computeLimitPolicies": {
      "schemaVersion": 2,
      "actions": {
        "pdf_layout": {
          "enabled": false,
          "admission": {
            "windows": [
              { "scope": "user", "limit": 8, "windowSeconds": 60 },
              { "scope": "user", "limit": 24, "windowSeconds": 600 }
            ],
            "active": [
              { "scope": "user", "limit": 1, "leaseSeconds": 86400 },
              { "scope": "site", "limit": 8, "leaseSeconds": 86400 }
            ]
          },
          "usage": [],
          "execution": {
            "priority": "foreground",
            "maxQueued": 50,
            "maxConcurrentPerWorker": 1,
            "maxQueueAgeSeconds": 600,
            "resources": { "cpu_heavy": 1, "model_inference": 1 }
          }
        },
        "tts_playback": {
          "enabled": false,
          "admission": {
            "windows": [
              { "scope": "user", "limit": 12, "windowSeconds": 60 },
              { "scope": "user", "limit": 60, "windowSeconds": 3600 }
            ],
            "active": [
              { "scope": "user", "limit": 2, "leaseSeconds": 1800 },
              { "scope": "site", "limit": 50, "leaseSeconds": 1800 }
            ]
          },
          "usage": [],
          "execution": {
            "priority": "interactive",
            "maxQueued": 100,
            "maxConcurrentPerWorker": 2,
            "maxQueueAgeSeconds": 60,
            "resources": {}
          }
        },
        "tts_playback_document": {
          "enabled": false,
          "admission": {
            "windows": [
              { "scope": "user", "limit": 6, "windowSeconds": 600 },
              { "scope": "user", "limit": 30, "windowSeconds": 86400 }
            ],
            "active": [
              { "scope": "user", "limit": 1, "leaseSeconds": 43200 },
              { "scope": "site", "limit": 20, "leaseSeconds": 43200 }
            ]
          },
          "usage": [],
          "execution": {
            "priority": "background",
            "maxQueued": 50,
            "maxConcurrentPerWorker": 1,
            "maxQueueAgeSeconds": 21600,
            "resources": {}
          }
        },
        "tts_playback_plan": {
          "enabled": false,
          "admission": {
            "windows": [
              { "scope": "user", "limit": 12, "windowSeconds": 60 },
              { "scope": "user", "limit": 60, "windowSeconds": 3600 }
            ],
            "active": [
              { "scope": "user", "limit": 2, "leaseSeconds": 1800 },
              { "scope": "site", "limit": 20, "leaseSeconds": 1800 }
            ]
          },
          "usage": [],
          "execution": {
            "priority": "foreground",
            "maxQueued": 100,
            "maxConcurrentPerWorker": 1,
            "maxQueueAgeSeconds": 600,
            "resources": {}
          }
        },
        "tts_playback_export": {
          "enabled": false,
          "admission": {
            "windows": [
              { "scope": "user", "limit": 2, "windowSeconds": 600 },
              { "scope": "user", "limit": 6, "windowSeconds": 86400 }
            ],
            "active": [
              { "scope": "user", "limit": 1, "leaseSeconds": 7200 },
              { "scope": "site", "limit": 4, "leaseSeconds": 7200 }
            ]
          },
          "usage": [],
          "execution": {
            "priority": "foreground",
            "maxQueued": 20,
            "maxConcurrentPerWorker": 1,
            "maxQueueAgeSeconds": 600,
            "resources": { "ffmpeg": 1, "archive_io": 1 }
          }
        },
        "document_preview": {
          "enabled": false,
          "admission": {
            "windows": [
              { "scope": "user", "limit": 30, "windowSeconds": 600 },
              { "scope": "user", "limit": 200, "windowSeconds": 86400 }
            ],
            "active": [
              { "scope": "user", "limit": 4, "leaseSeconds": 1800 },
              { "scope": "site", "limit": 20, "leaseSeconds": 1800 }
            ]
          },
          "usage": [],
          "execution": {
            "priority": "background",
            "maxQueued": 200,
            "maxConcurrentPerWorker": 1,
            "maxQueueAgeSeconds": 3600,
            "resources": { "cpu_heavy": 1 }
          }
        },
        "document_conversion": {
          "enabled": false,
          "admission": {
            "windows": [
              { "scope": "user", "limit": 4, "windowSeconds": 600 },
              { "scope": "user", "limit": 20, "windowSeconds": 86400 }
            ],
            "active": [
              { "scope": "user", "limit": 1, "leaseSeconds": 600 },
              { "scope": "site", "limit": 8, "leaseSeconds": 600 }
            ]
          },
          "usage": [],
          "execution": {
            "priority": "foreground",
            "maxQueued": 50,
            "maxConcurrentPerWorker": 1,
            "maxQueueAgeSeconds": 600,
            "resources": { "cpu_heavy": 1, "libreoffice": 1 }
          }
        },
        "account_export": {
          "enabled": false,
          "admission": {
            "windows": [
              { "scope": "user", "limit": 2, "windowSeconds": 3600 },
              { "scope": "user", "limit": 4, "windowSeconds": 86400 }
            ],
            "active": [
              { "scope": "user", "limit": 1, "leaseSeconds": 7200 },
              { "scope": "site", "limit": 4, "leaseSeconds": 7200 }
            ]
          },
          "usage": [],
          "execution": {
            "priority": "background",
            "maxQueued": 20,
            "maxConcurrentPerWorker": 1,
            "maxQueueAgeSeconds": 3600,
            "resources": { "archive_io": 1 }
          }
        },
        "tts_synthesis": {
          "enabled": false,
          "admission": { "windows": [], "active": [] },
          "usage": [
            { "scope": "user", "audience": "anonymous", "metric": "characters", "window": "utc_day", "limit": 50000, "boundary": "soft_unit" },
            { "scope": "user", "audience": "authenticated", "metric": "characters", "window": "utc_day", "limit": 500000, "boundary": "soft_unit" }
          ]
        },
        "document_intake": {
          "enabled": false,
          "admission": { "windows": [], "active": [] },
          "usage": [
            { "scope": "user", "audience": "anonymous", "metric": "files", "window": "utc_day", "limit": 10, "boundary": "strict" },
            { "scope": "user", "audience": "authenticated", "metric": "files", "window": "utc_day", "limit": 100, "boundary": "strict" }
          ]
        }
      },
      "worker": {
        "maxExecutingPerWorker": 3,
        "resources": {
          "cpu_heavy": 1,
          "model_inference": 1,
          "whisper_alignment": 1,
          "ffmpeg": 1,
          "libreoffice": 1,
          "archive_io": 2
        },
        "policyRefreshSeconds": 300
      },
      "providers": {
        "defaults": {
          "enabled": true,
          "maxConcurrent": 3,
          "requestsPerMinute": 60,
          "charactersPerMinute": 100000,
          "maxWaitSeconds": 30
        },
        "overrides": {}
      }
    }
  },
  "providers": []
}
```

### Worker policy refresh

The worker reads the current validated policy and its content-derived version
from `GET /api/internal/compute/limits/policy`, authenticated with the existing
broker token (it already authorizes the more sensitive credential read). It
loads the policy before starting consumers and refreshes it every
`policyRefreshSeconds`. A newer valid policy replaces the scheduler policy
atomically. A refresh failure keeps the last valid policy and reports degraded
health; on a first-boot failure the worker uses conservative compiled defaults
and retries, never unlimited capacity. Queue admission and semaphore changes
apply without a restart. ONNX thread counts fixed at model-session creation
apply on the next model load, and the worker derives its ONNX thread budget
from `maxExecutingPerWorker`. There is no `COMPUTE_JOB_CONCURRENCY` variable.

Admin → Providers → Advanced reads the connected worker’s effective numeric
generation and job settings through the app-to-worker bearer boundary. The
report is read-only and scoped to the worker reached by the app; it never
includes environment variables or credentials. Settings readback does not
refresh the policy. A saved override remains pending until the worker reports it
as applied, and an unavailable worker does not cause the app's schema defaults
to be displayed as live values. PDF layout attempts are only reported after
JetStream confirms the consumer setting, together with the override used.

## SQL data model

SQLite and PostgreSQL express the same constraints and indexes
(`packages/database/src/schema_{sqlite,postgres}.ts`).

### `compute_limit_admissions`

One row is one admitted user-originated attempt or one canonical TTS session
allowance. It is the projection for active limits and the opaque subject
through which the worker consumes metered usage.

| Column | Contract |
| --- | --- |
| `id` | Opaque UUID, safe to place in a job or session |
| `request_key` | Idempotency identity chosen by the action |
| `user_id` | Better Auth user (including anonymous), cascade delete |
| `is_anonymous` | Audience snapshot for later worker-originated usage |
| `action` | A `ComputeAction` |
| `state` | `reserved`, `active`, `finished` or `cancelled` (check constraint) |
| `operation_id` | Worker operation once created (indexed for terminal callbacks) |
| `active_scopes_json` | Exact active scopes charged, possibly `[]` |
| `policy_version` | Policy in force at creation |
| `created_at`, `activated_at`, `finished_at` | Epoch milliseconds |
| `lease_expires_at` | Crash-safe active lease expiry |

Unique `(user_id, action, request_key)` makes retries of the same attempt
idempotent. Indexes `(user_id, action, state, lease_expires_at)` and
`(action, state, lease_expires_at)` serve user and site active limits, export
and lease reconciliation.

| Action | Request key |
| --- | --- |
| `pdf_layout` | document, version and force token |
| `tts_playback` | canonical session incarnation |
| `tts_playback_document` | canonical export session plus start time |
| `tts_playback_plan` | plan signature |
| `tts_playback_export` | export artifact id plus attempt |
| `document_preview` | source fingerprint plus preview kind |
| `document_conversion` | conversion id plus source fingerprint |
| `account_export` | export artifact id plus attempt |

Artifact and operation reuse are resolved before admission. If a race still
makes the worker return an existing operation (`reused` rather than
`created`), the redundant admission is cancelled at once and its active gauge
released; the start window keeps counting the attempt.

### `compute_limit_buckets`

Atomic fixed-window counters and active gauges, keyed by
`(scope_type, scope_key, action, metric, window_start)`, with `window_end`,
non-negative `used` and `updated_at`. Scope types are `user`, `site` and
`creation_ip`; metrics are `starts`, `characters`, `input_bytes`, `files` and
`active`. Active gauges use `window_start = window_end = 0`. Index
`(window_end, metric)` serves pruning.

- Strict admission updates only when `used + units <= limit`.
- The soft TTS threshold updates only when `used < limit`, then adds the whole
  segment.
- An active admission increments the gauge only when `used + 1 <= limit`.
- Finish, cancel and expiry decrement once, never below zero.
- All buckets for one decision change in one transaction in a deterministic
  order; any binding failure rolls the whole decision back.

The UTC-day window is `[UTC midnight, next UTC midnight)`. Admission windows are
aligned fixed windows; several windows give burst and sustained protection, and
the active gauge stops boundary bursts becoming excess concurrency.

### `compute_limit_events`

The idempotency and audit record of consumed usage: `event_key` (primary key),
nullable `admission_id`, `user_id` (cascade), `action`, `metric`, positive
`units`, `policy_version` and `created_at`, indexed by
`(user_id, action, created_at)` and `created_at`. Only allowed consumption is
recorded, so a denied unit can be retried after reset. The event insert and all
bucket changes share one transaction, and a duplicate event returns the
original decision without charging again.

The TTS event key is
`tts_synthesis:v1:<storage-user>:<cache-epoch>:<audio-content-hash>`. Provider
retries for one segment reuse it, and clearing the TTS cache advances the epoch
so genuinely regenerated audio is charged again. Document intake uses
`document-intake:<user>:<id>`.

Usage is consumed once, immediately before the provider call; there is no
reserve, commit or refund. A failed or cancelled provider request costs at most
one segment. Add refunds to the event lifecycle only if production shows those
charges are materially unfair.

## Admission flow

Every app-owned operation creation goes through `createAdmittedComputeOperation`
(`run-admitted.ts`), backed by `reserveComputeAdmission`,
`activateComputeAdmission`, `touchComputeAdmission` and
`finishComputeAdmission` in `admission.ts`.

```text
authenticate, authorize, validate
  -> resolve durable artifact or current operation  (reusable: return it)
  -> admission transaction: idempotency lookup, start windows,
     user/site active gauges, admission row
  -> create worker operation with admissionId
       created -> activate with operationId
       reused  -> cancel redundant admission, release gauge
       failure -> cancel admission, release gauge
```

A database failure for an enabled limit fails closed with a retryable 503 before
any work is created. A disabled limit never touches buckets. A background
preview denial does not fail the upload; the preview stays pending for the
on-demand path. Foreground preparation, conversion and export return a typed
limit response.

Lifecycle:

- `reserved` exists only while the app calls the worker, with a short expiry.
- `active` begins when a new operation is accepted or a prepared TTS session is
  activated.
- The worker sends an idempotent, authenticated terminal callback
  (`/api/internal/compute/limits/complete`) for succeeded, failed, cancelled or
  superseded operations, decrementing the gauge once. A lost callback is
  covered by lease expiry.
- Long jobs renew their lease at a bounded interval on existing progress, not
  on every SSE message.
- SQL admission state is an enforcement projection; NATS operation state stays
  authoritative.

## TTS segment usage

Session creation and export resolve do no whole-plan quota check. The canonical
playback session carries its `admissionId`, so worker continuations share it.

```text
next planned segment -> current generation/cursor check
  -> sidecar + audio present: play or rebuild metadata, no usage call
  -> missing: win the segment generation lease
  -> POST /api/internal/compute/limits/consume (session, user, eventKey, characters)
       denied  -> leave retryable, publish typed quota state, stop
       allowed -> acquire provider capacity -> synthesize -> audio -> sidecar
```

The app applies the admission's stored scopes; the worker never sees scope
identities. Ordering rules:

- Cache, generation and foreign-lease checks happen before consumption, and
  consumption happens before the provider request.
- Quota denial is transient: never write an `error` sidecar for it.
- Cached audio stays playable after the threshold; alignment and sidecar repair
  are free.
- Whole-document generation uses the same per-segment path; export assembly has
  its own non-character policy.

Denials take two shapes. Admission (rate or active work) fails operation
creation with `ComputeAdmissionLimitedError`: HTTP 429,
`COMPUTE_ADMISSION_RATE_LIMITED`, `details.retryAfterMs`. A character-usage
denial at an uncached segment stops the run with `stopReason: 'usage_limit'`
and `lastError` `COMPUTE_USAGE_LIMIT_REACHED` (or the account or guest storage
limit code), reported through the existing SSE snapshots and as export state
`usage_limited`. The player stays available so cached audio can be played and
sought: the worker records the stop without replacing the player or discarding
the timeline, and starts no new sessions or continuations while the bucket is
binding. After
reset, ordinary play continues on the same timeline.

## Worker scheduler

One scheduler owns local machine capacity:

- pullers stay bounded, and a pulled message waiting for its slot sends
  `working()` heartbeats so JetStream does not redeliver it;
- it enforces `maxExecutingPerWorker`, each action's `maxConcurrentPerWorker`
  and every declared resource unit in one decision;
- interactive work runs before foreground, then background, FIFO within a
  class;
- a live playback run at least 12 segments past its cursor finishes its
  provider requests and, if it still has that lead and playback work is waiting,
  gives up its slot. Queue order and free capacity decide which waiter takes it;
  the run rejoins behind waiting playback work, without a queue deadline. It is
  never ended for this: a stale cursor can be a suspended page still playing;
- a live run releases its slot once synthesis settles, while alignment drains in
  its own lane. Live playback keeps one pull loop beyond capacity plus one per run
  without a slot, so a running job can see that work is waiting. Work beyond those
  loops stays in JetStream and can reach its queue deadline if no run yields or
  finishes. An extra loop stops
  after its current pull or job once it is no longer needed;
- excess waiters past `maxQueued` are NAKed back to JetStream, and work older
  than `maxQueueAgeSeconds` fails with a typed retryable error;
- resources are released in `finally` on every outcome;
- queue depth, running counts, resource use and oldest queue age appear in
  health state and structured logs.

SQL site-active limits bound user-originated work across replicas; local limits
scale with the number and size of workers.

| Action | Priority | Principal resources |
| --- | --- | --- |
| `tts_playback` | interactive | provider capacity; Whisper alignment when needed |
| `tts_playback_document` | background | provider capacity, leaving one request for interactive playback |
| `tts_playback_plan` | foreground | object I/O |
| `pdf_layout` | foreground | model inference, CPU, memory |
| `document_conversion` | foreground | LibreOffice, CPU, memory |
| `tts_playback_export` | foreground | FFmpeg, object I/O |
| `account_export` | background | archive and object I/O |
| `document_preview` | background | CPU rendering, object I/O |

A job whose resource profile changes takes a scoped scheduler lease around the
expensive phase: provider synthesis and Whisper alignment are separate, and
export assembly holds no provider slot.

Queue admission: app-side active admission is checked before an operation is
created, bounding queued plus running work across replicas. Reused
deterministic operations consume no admission, stream byte limits are only a
storage backstop. Each kind's pull loops (`worker-loop.ts`) fetch one message
at a time and grow to `maxExecutingPerWorker` (live playback goes past it), so the scheduler, not a
JetStream consumer setting, decides concurrency.

### Recovery

The worker stages the job envelope in JetStream KV before claiming the
operation key, and the publication reconciler retries a missing publish under
the same job ID. The jobs stream deduplicates that ID for the life of the KV
entry, rejects new jobs when full while keeping accepted ones, and expires
messages after 48 hours so a lost advisory cannot hold capacity. Delivery
exhaustion advisories are persisted and processed in bounded batches.

Each delivery claims the operation before running; a newer delivery owns
progress and completion. Terminal reconciliation retries the SSE event and the
admission callback until both succeed, and the admission stays linked to one
operation across attempts. If a terminal callback arrives before an admission
is linked, Next asks the worker to retry; Next also checks for a terminal
result after linking. Playback operations link to their session before
publication, and redeliveries bypass the queue deadline only after execution
started.

PDF layout resumes from saved page batches on redelivery. Plans, audiobook
exports, previews, conversions and account exports recover across up to three
deliveries by reusing or rebuilding the result; artifact publication checks the
observed object revision so a delayed write cannot replace a newer result.
Playback and whole-document generation keep the session and cursor, adopt
cached audio and repair unfinished segment metadata. Model downloads redeliver
to an available worker, reuse verified files per replica, and an admin
cancellation settles the shared operation.

## Provider throughput

Provider limits protect an external service; the daily allowance protects site
spend and fairness. The worker resolves the effective provider, then applies the
default or override policy before the upstream call:

- `maxConcurrent` is a lease renewed every 30 seconds while the request runs, so
  a killed worker frees its slots quickly;
- `requestsPerMinute` and `charactersPerMinute` are strict;
- `maxWaitSeconds` bounds how long playback waits before returning a retryable
  buffering state;
- an upstream 429 with `Retry-After` cools down the provider bucket for every
  worker.

Buckets and leases are shared across replicas in a dedicated JetStream KV
namespace with CAS and expiring holders; they hold provider references and
counts, never credentials. Waits are abortable by pause, seek, superseded
generation, shutdown and session expiry, and never create error sidecars or
extra usage events. Live playback keeps a three-segment synthesis pipeline
bounded by `maxConcurrent`; an override can lower it for a single-request local
server.

## Status, errors and observability

The signed-in user's TTS allowance is part of the account read model
(`src/lib/server/api/me.ts`). It shows only that user's policies and usage, with
an explicit enabled state and a nullable limit rather than placeholder maximums,
and never scope keys, other users or provider details.

Rejections use `application/problem+json`: `429` for user, provider or site
limits, `409` only for genuine identity conflicts, `503` when enforcement or
worker capacity is unavailable, and `Retry-After` whenever the retry time is
known. Logs and metrics carry action, decision, metric, units, scope type,
policy version, queue depth, wait time and reason, with identifiers absent or
hashed. A disabled limit emits no decisions.

## Retention, export and deletion

The `prune-compute-limits` scheduled task expires elapsed leases (releasing
gauges once), deletes terminal admissions after the idempotency window, usage
events after the longest usage window plus a margin, and finished fixed-window
buckets, repairs active gauges from live admissions, and reports counts without
identifiers.

Account export includes sanitized user-scoped admission and usage history and no
site bucket identities. User deletion cascades admissions and events and removes
the user's bucket rows; site buckets are retention-owned.
