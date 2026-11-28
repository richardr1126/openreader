# Cleanup Findings

Concerns found while checking the knowledge docs against the code
(2026-11-28). Each is verified in code unless marked otherwise. Remove an entry
once it is fixed or deliberately kept.

## Overdue compatibility entries

`CODEBASE_CONVENTIONS.md` lists three entries past their removal point. Each is
the owner's decision alongside the v4 upgrade guide:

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
`storage` uses `readApiJson(request, 2048)`, but `maintenance`,
`limits/complete` and `email-execution` call `request.json()` with no limit.
The callers hold the broker token, so this is defence in depth, not an open
hole. `tts-credentials`, `limits/consume` and `limits/policy` were not checked.

## Session instance fallback

`resolveTtsPlaybackSessionInstanceId` (`packages/compute-worker/src/playback/storage.ts`)
derives `legacy:<expiresAt>:<runId>` for session records without a
`sessionInstanceId`. Session KV records expire, so this likely only covered
records written before the field existed and could be deleted. Not verified
against the KV TTL.
