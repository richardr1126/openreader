# Cleanup Findings

Concerns found while checking the knowledge docs against the code
(2026-11-28). Each is verified in code unless marked otherwise. Remove an entry
once it is fixed or deliberately kept.

## Next sweep

The owner is open to a sweep for outdated code (2026-11-30). Nothing is
off-limits for review, the v4 surface included. For each candidate, recommend
remove, keep or replace, and give the reason. Only change something when:

- released v4 data and the documented v4-to-v5 upgrade still work, or the
  change updates that guide, the bootstrap notice and the env reference
  together;
- released v5 stored data keeps working without a migration the owner hasn't
  approved;
- a self-hoster relying on the old path gets a clear startup or admin message
  (preflight, **Settings → Admin → Maintenance**), never a silent break or a
  confusing UI.

Start with the entries below and the **Keep** rows of the compatibility
register in `CODEBASE_CONVENTIONS.md`, checking each removal condition against
the code. Then look for code nothing reaches: unused exports, settings or env
variables nothing reads, and comments or docs describing mechanisms that are
gone. Record what you decide here or in the register, and delete what you remove.

## Overdue compatibility entries

`CODEBASE_CONVENTIONS.md` lists three entries past their removal point. Each
needs a decision weighed against the v4 upgrade guide (see Next sweep):

- `S3_ENDPOINT` alias and warning (`src/lib/server/storage/s3.ts`): the warning
  says it was removed in 5.0.
- `API_BASE` / `API_KEY` / `API_MODEL_NAME` provider seed
  (`src/lib/server/admin/seed.ts`): planned for removal in 5.0.
- Browser `openreader-db` IndexedDB deletion (`src/app/providers.tsx`): due
  after v4.4.0.

## Unused playback constants

`PLAYBACK_REFILL_WALL_MS` (45 s) and `PLAYBACK_AHEAD_WALL_MS` (60 s) in
`packages/tts/src/playback-buffer.ts` are exported and referenced nowhere.
Delete them, or wire them in if a wall-time refill target was intended (refill
is currently ordinal-based: a quarter of the 48-ordinal window).

## Unbounded broker request bodies

`AUTHENTICATION.md` requires the normal small JSON size limit on broker routes.
`storage` (`readApiJson(request, 2048)`) and `tts-credentials` (Content-Length
check, then a byte check) enforce it; `limits/consume` checks the size only
after reading the whole body; `maintenance`, `limits/complete` and
`email-execution` call `request.json()` with no limit. `limits/policy` is a GET.
The callers hold the broker token, so this is defence in depth, not an open
hole. One shared bounded reader for all six would remove the drift.

## Misleading session instance name

`resolveTtsPlaybackSessionInstanceId` (`packages/compute-worker/src/playback/storage.ts`)
returns `legacy:<expiresAt>:<generationRunId>` when a record has no
`sessionInstanceId`. #137 (2026-09-03) added the field and wrote this to
derive an id for records already in KV, hence `legacy:`. But session creation
(`putSessionState` in `src/api/playback/session-controller.ts`) never sets the
field, so `putSessionIfNewer` fills it from this fallback and stores it: every
session since #137 has a `legacy:` id. It stays stable because it is stored
once, and unique because each start gets a later `expiresAt`.

Records older than the field are long gone under the `compute_state` bucket's
24-hour TTL. Mint the id explicitly at creation, make the field required, drop
the fallback, and drop the `sessionExpiresAt` match in `sidecarMatchesSession`
for cursor and activity rows without an instance id. Every cursor and activity
write already stores the instance id, so the `sessionExpiresAt` they also write
can go too. No stored-data migration:
live records keep the id already stored on them.
