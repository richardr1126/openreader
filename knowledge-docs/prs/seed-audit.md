# Seed audit

Planned. Not started. Branch name to be decided.

Goal: the runtime seed (`RUNTIME_SEED_JSON` or `RUNTIME_SEED_JSON_PATH`, loaded
by `src/lib/server/admin/seed.ts`) can set everything an admin can set in
**Settings → Admin**, and environment variables are left only for what has to be
known before the app can read its database. The `API_BASE` / `API_KEY` /
`API_MODEL_NAME` provider seed stays: v4 upgrades, `.env.example`, local
development and `playwright.config.ts` rely on it.

## Does the seed cover the admin panel?

| Admin setting | Stored in | Seed section |
| --- | --- | --- |
| Access, features, limits, playback, provider choices | `admin_settings`, `RUNTIME_CONFIG_SCHEMA` | `runtimeConfig` |
| Shared providers | `admin_providers` | `providers` |
| Account email (Resend) | `admin_settings` `accountEmailDelivery` | `accountEmail` |
| Project Gutenberg server | `admin_settings` `gutendexCatalog` | `gutendex` |
| **Scheduled tasks: on/off and interval** | `scheduled_tasks` | **none** |

Every `RUNTIME_CONFIG_SCHEMA` key is in `examples/openreader-seed.json`, and
`tests/unit/runtime-seed-json.vitest.spec.ts` fails when one is missing. Users,
OAuth apps, local Kokoro voices and the bootstrap/desktop-owner markers are data
or one-off state, not settings, so they stay out of the seed.

**Gap: scheduled tasks.** The seven tasks in `src/lib/server/tasks/registry.ts`
can be turned on and given an interval only in Maintenance. The clearest case:
`anonymousUserIdleDays` is seedable, but `expire-anonymous-users`, which acts on
it, is off by default and can't be turned on from a seed. Add a `scheduledTasks`
section, keyed by task, with `enabled` and `intervalMs`, validated like
`PATCH /api/admin/tasks/[key]` (including the deployment's minimum interval) and
inserted only where no row exists, like the other sections.

## Settings the admin panel shows but the worker ignores

**Generation** in the admin panel (`AdminGenerationPanel.tsx`) has four settings
whose help says they act on the worker: `ttsUpstreamMaxRetries`,
`ttsUpstreamTimeoutMs`, `ttsCacheMaxSizeBytes` and `ttsCacheTtlMs`. The worker
never receives them. The broker sends it only `computeLimitPolicies`
(`/api/internal/compute/limits/policy`), so `packages/tts/src/generate.ts` runs on
its built-in defaults, and segment generation passes the worker's own
`COMPUTE_TTS_PLAYBACK_SEGMENT_TIMEOUT_MS` as the upstream timeout. Changing them,
or seeding them, does nothing. Fix this before anything moves into them.

## Environment variables that could move

The env reference says variables cover infrastructure (addresses, secrets,
database, storage, the worker connection) and everything else is in
**Settings → Admin**. These break that rule:

| Variables | Decision |
| --- | --- |
| `COMPUTE_WHISPER_TIMEOUT_MS`, `COMPUTE_PDF_TIMEOUT_MS`, `COMPUTE_TTS_PLAYBACK_SEGMENT_TIMEOUT_MS`, `COMPUTE_PDF_JOB_ATTEMPTS`, `COMPUTE_OP_STALE_MS` | **Move.** Job policy, not infrastructure. The worker already refreshes `computeLimitPolicies.worker` (`maxExecutingPerWorker`, resources) from the broker every `policyRefreshSeconds`; these join it or the generation settings above. The segment timeout and `ttsUpstreamTimeoutMs` become one setting. Keep reading the variables for released installs, as a fallback below a stored value, until a major version. |
| `GITHUB_CLIENT_ID`/`SECRET`, `OIDC_*` | **Move, design first.** Wanted in the admin panel beside account email: secrets encrypted with `AUTH_SECRET`, a check button, seedable. Better Auth builds social providers at startup (`src/lib/server/auth/auth.ts`), so it needs a runtime-configurable instance, and saving must not remove the only sign-in an admin has. Its own plan file. |
| `USE_ANONYMOUS_AUTH_SESSIONS` | **Keep, quietly.** Unlike `S3_ENDPOINT`, it configures nothing itself: it seeds `allowAnonymousSessions` once, when no row exists, so it is harmless to leave set. No Maintenance row; the env reference calls it the older form of `runtimeConfig.allowAnonymousSessions`. |

Staying as variables, because the worker or app needs them before it can ask the
broker or read the database: the NATS stream sizes, replicas and
`COMPUTE_NATS_DISCONNECT_WHEN_IDLE` (applied when streams are created),
`COMPUTE_PREWARM_MODELS` and the model mirror URLs, `PORT`/hosts, logging,
`FFMPEG_BIN`, `IMPORT_LIBRARY_DIRS` (server paths an admin panel should not
choose), every secret, address and storage option, and test or internal flags.

## Docs problems found along the way

1. Fixed on `docs-refresh`: the full example's `defaultTtsProvider` named the
   schema placeholder `custom-openai` instead of its seeded `default-openai`, and
   `.env.example` said to paste the complete example (which pins every default as
   a `json-seed` row) and left out the Gutenberg section.
2. The provider guides only show the `API_*` seed. It can make only a
   `custom-openai` provider, so the OpenAI guide's version creates an
   **OpenAI-compatible server** rather than the **OpenAI** type. Each guide should
   show a JSON `providers` entry with the right `providerType`, and keep `API_*`
   to one section on `tts-providers.mdx`, which also says that any `providers`
   key, even `[]`, turns `API_*` off.
3. The example file doesn't say it lists every section for reference; the env
   reference and the example should both say to copy only what you change.

## Plan

1. Deliver the generation settings to the worker through the broker, with a test
   that a changed `ttsUpstreamTimeoutMs` reaches segment generation.
2. Move the worker job timeouts and attempts into stored settings (variables as
   fallback), merging the segment timeout into `ttsUpstreamTimeoutMs`.
3. `scheduledTasks` seed section: parser, insert-if-absent, tests (a seeded task
   appears in Maintenance; an admin edit is not overwritten), the example, the
   env reference table and the example's completeness test.
4. Docs: provider guide JSON entries, the example-file note, the
   `USE_ANONYMOUS_AUTH_SESSIONS` wording, and the worker tuning table.
5. A separate plan for sign-in providers in the admin panel.

No schema change for 1 to 4: settings live in `admin_settings` and tasks in
`scheduled_tasks`. Ask the owner before 5 adds one.

Before merge, fold what stays true into `knowledge-docs/CODEBASE_CONVENTIONS.md`
and the env reference, and delete this file.
