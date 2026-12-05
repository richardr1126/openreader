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

## Environment variables that could move

Read by the app or worker today, excluding `API_*`:

| Variables | Move? | Why |
| --- | --- | --- |
| `USE_ANONYMOUS_AUTH_SESSIONS` | **Yes: deprecate** | It only seeds `allowAnonymousSessions`, which is already in the admin panel and the seed. Keep honouring it for released installs, flag it in Maintenance like `S3_ENDPOINT`, and document `runtimeConfig.allowAnonymousSessions` instead. |
| `GITHUB_CLIENT_ID`/`SECRET`, `OIDC_*` | **Maybe, owner's call** | Sign-in providers fit beside account email (secret encrypted with `AUTH_SECRET`, test button). But Better Auth builds its social providers at startup in `src/lib/server/auth/auth.ts`, so this needs a runtime-configurable auth instance, and an admin could remove the only way they sign in. Needs a design first. |
| `COMPUTE_WHISPER_TIMEOUT_MS`, `COMPUTE_PDF_TIMEOUT_MS`, `COMPUTE_TTS_PLAYBACK_SEGMENT_TIMEOUT_MS`, `COMPUTE_PDF_JOB_ATTEMPTS`, `COMPUTE_OP_STALE_MS` | **Maybe** | The worker already refreshes `computeLimitPolicies.worker` from the broker every `policyRefreshSeconds`, so these could join that section. Against: they depend on the worker's hardware, and an external worker's operator may expect to set them on the worker. |
| `COMPUTE_PREWARM_MODELS`, `WHISPER_MODEL_BASE_URL`, `PDF_LAYOUT_MODEL_BASE_URL` | No | Used while the worker starts, before it asks the broker. |
| `IMPORT_LIBRARY_DIRS` | No | Server filesystem paths; an admin panel should not choose what the server reads from disk. |
| `BASE_URL`, `AUTH_SECRET`, `AUTH_TRUSTED_ORIGINS`, `CRON_SECRET`, `BOOTSTRAP_ADMIN_*`, `POSTGRES_URL`, `SQLITE_DB_PATH`, `S3_*`, `NATS_*`, `EMBEDDED_*`, `WEED_MINI_*`, `COMPUTE_*` tokens and URLs, `TTS_PLAYBACK_TOKEN_SECRET` | No | Secrets, addresses and storage the app needs before it can read the database. |
| `LOG_LEVEL`, `LOG_FORMAT`, `COMPUTE_LOG_LEVEL`, `FFMPEG_BIN`, `RUN_DRIZZLE_MIGRATIONS`, `RUN_V4_DECOMMISSION`, NATS stream sizes | No | Process and startup behaviour. |
| `DISABLE_AUTH_RATE_LIMIT`, `RUNTIME_CONFIG_CACHE_TTL_MS`, `DESKTOP_LAUNCH_TOKEN`, `RICHARDRDEV_PRODUCTION` | No | Tests, internals and the official instance. |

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

1. `scheduledTasks` seed section: parser, insert-if-absent, tests (a seeded task
   appears in Maintenance; an admin edit is not overwritten), the example, the
   env reference table and `examples/openreader-seed.json`'s completeness test.
2. Deprecate `USE_ANONYMOUS_AUTH_SESSIONS`: Maintenance row and test, env
   reference, and the upgrade page if it mentions it.
3. Provider guide JSON entries and the docs fixes above.
4. Ask the owner about sign-in providers and the worker timeouts; record each
   decision here, and split any accepted one into its own plan.

No schema change is needed for 1 to 3: tasks already have their own table.

Before merge, fold what stays true into `knowledge-docs/CODEBASE_CONVENTIONS.md`
and the env reference, and delete this file.
