# Compute capacity from the machine and the provider

- Planned branch: `compute-capacity`, after `shared-ui-kit`.
- Goal: each worker sizes its own local capacity from its hardware, provider
  concurrency adapts to how each TTS server actually responds, and the admin
  policy keeps only fairness and abuse limits. Live playback stops holding a
  local slot while it only waits on a remote provider, so the slot handoff
  machinery can mostly go.

## Why

`ComputeExecutionScheduler` (`packages/compute-worker/src/jobs/execution-scheduler.ts`)
counts every job against `worker.maxExecutingPerWorker` (3) plus fixed resource
units (`cpu_heavy`, `model_inference`, `whisper_alignment`, `ffmpeg`,
`libreoffice` at 1, `archive_io` at 2), and each action against its
`maxConcurrentPerWorker`. Provider requests are capped at a fixed
`maxConcurrent` (3) in `provider-capacity.ts`. The defaults live in
`packages/runtime-config/src/compute-limits.ts`. Today:

- A slot measures "a job", not what the job uses. A live playback run against
  a remote provider mostly waits on HTTP yet holds a job slot like a PDF layout
  that saturates the CPU. The yield logic (`YIELD_BUFFER_SEGMENTS` in
  `playback/playback-job.ts`, the extra pull loops, queued playback that can
  expire when no run yields) exists to work around that.
- Every number is hand-set, and one site-wide policy sizes every worker: a
  desktop laptop, a Railway container and a small VPS get the same capacity.
  Only ONNX threads derive from the machine
  (`getOnnxThreadsPerJob` in `infrastructure/config.ts`).
- The fixed provider cap is too low for a fast local server and too high for a
  strict free tier.
- Self-hosters face many interacting knobs in Settings → Admin → Limits
  (`ComputeLimitsEditor.tsx`).

## Plan

1. **Measure first.** Log and expose, per action: queue wait, run time, and
   time spent waiting on a provider versus computing locally. Collect it from
   the Playwright stack (core and playback runs) and from production logs.
   Record the numbers here; let them decide which of the later steps pay off
   and in what order.
2. **Separate waiting from computing.** Remote provider synthesis takes only
   provider capacity, never a local job slot. Local work (`kokoro-local`
   synthesis, Whisper alignment, PDF layout, previews, LibreOffice, FFmpeg)
   draws from one local budget. Check what the scoped leases around synthesis
   and alignment already give before adding anything.
3. **Size the local budget from the machine.** At startup the worker derives
   its budget from `os.availableParallelism()` and total memory, and each
   action declares roughly what it uses (a Kokoro or layout run asks for its
   ONNX threads; LibreOffice and FFmpeg for a process and a memory share). The
   ONNX thread split follows the same budget. Report the derived values in
   worker health and in the effective worker settings that Admin → Providers →
   Advanced already reads from the connected worker (#303,
   `/api/admin/worker-settings`), rather than a second report.
4. **Adaptive provider concurrency.** Per provider: start low, add a request
   while latency stays steady, halve on a 429, a timeout or rising latency
   (AIMD, as in TCP and Netflix's concurrency-limits). The admin's provider
   `maxConcurrent` and request/character rates become optional ceilings.
5. **Priority instead of slot handoff.** Interactive playback runs ahead of
   background work under contention. Background jobs check between steps and
   give way (PDF layout already resumes from saved pages; previews are short).
   Remove the playback yield path, its extra pull loops and the conditional
   handoff docs once steps 2 and 4 make them unnecessary.
6. **Policy keeps fairness only.** The stored policy keeps admission windows,
   active user/site limits, usage allowances, queue limits and priorities. The
   per-worker numbers become optional caps (or go), with a policy
   `schemaVersion` bump and a migration that keeps every admin's existing user
   and site limits. Update the Limits editor, the seed JSON shape
   (`examples/openreader-seed.json`), the admin docs and the environment
   reference together.
7. Run Vitest, `pnpm test:e2e` (this reaches playback) and the worker
   typecheck; compare the step 1 measurements before and after.

## Constraints

- No new environment variable; the machine is read at runtime.
- The worker still never queries the database; policy stays app-owned and
  reaches it through the broker.
- Released v5 policies must load and keep their meaning after the migration.
- Playback invariants hold: cancellation and superseded cursors still stop
  forward generation, and nothing buffers whole documents in worker memory.

## Open questions for the owner

- Drop the per-worker numbers entirely, or keep them as optional caps?
- Should desktop get a more generous default share of the machine than a
  server worker, given it is the only tenant?

Before merging, fold the resulting behavior into
`knowledge-docs/COMPUTE_LIMITS.md` (scheduler, provider capacity, policy shape)
and delete this file.
