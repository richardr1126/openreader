# Seed audit

Planned. Not started. Branch name to be decided.

OpenReader has two ways to configure an instance at deploy time. Both live in
`src/lib/server/admin/seed.ts`:

- **Runtime seed JSON:** `RUNTIME_SEED_JSON` or `RUNTIME_SEED_JSON_PATH`. It sets
  every runtime setting, any number of shared providers of any type, account email
  and the Project Gutenberg server. The Compose examples and the desktop app use it.
- **Env provider seed:** `API_BASE`, `API_KEY` and `API_MODEL_NAME`. It adds one
  `custom-openai` provider, slug `default-openai`, only while there are no providers
  and only when the JSON seed has no `providers` key. This is the v4 configuration,
  kept so v4 installs upgrade without changes.

The docs still lead with the env seed. Every self-hosted provider guide, and the
OpenAI guide, has an "Add it from the environment instead" accordion; the local
development page and `.env.example` set `API_BASE`. The JSON seed appears only in
the environment variable reference.

## What is current

- The seed sections and their validation match the reference table in
  `environment-variables.mdx#runtime-json-seed`.
- `examples/openreader-seed.json` holds every runtime key. A test in
  `tests/unit/runtime-seed-json.vitest.spec.ts` parses it and fails when a key is
  added to `RUNTIME_CONFIG_SCHEMA` without it.
- The four Compose examples use the same JSON seed: one Kokoro-FastAPI provider,
  slug `kokoro`, set as the default.

## Problems found

1. **The full example pins a default to a provider it doesn't create.**
   `examples/openreader-seed.json` sets `defaultTtsProvider` to `custom-openai`,
   the schema's placeholder, while its only provider is `default-openai`. Without
   the row, `resolveImplicitDefaultTtsProvider` would pick `default-openai`; with
   it, the default points at nothing.
2. **The two instructions on copying the example disagree.** The reference says
   "Include only what you want to change". `.env.example` says to set
   `RUNTIME_SEED_JSON` to "the complete JSON". Copying the whole file stores
   every default as a `json-seed` row, so later changes to a default (the
   changelog feed URL, the compute limit policy) never reach that instance.
   Nothing marks the file as a reference rather than a starting point.
3. **The OpenAI guide's env seed makes the wrong provider type.** `API_BASE` at
   `api.openai.com` creates an **OpenAI-compatible server**, not the **OpenAI**
   type, so it misses that type's models, voices and instructions support. The
   env seed can only make `custom-openai`; the JSON seed can make any type, and no
   guide shows it.
4. **`.env.example`'s seed comment is out of date.** It lists runtime config,
   providers and account email, not the Project Gutenberg server.
5. **Two mechanisms with an interaction most readers miss.** A `providers` key,
   even `[]`, turns the env seed off. Each guide documents only the env seed, so a
   reader with a JSON seed for other settings can't tell why `API_BASE` stopped
   working.

## Who depends on the env seed

- v4 installs upgrading: `upgrade-from-v4.mdx` tells them to keep `API_BASE` and
  `API_KEY`. v4 and v5 are released, so the path stays unless the owner decides to
  deprecate it.
- `.env.example` and `local-development.mdx` (a Kokoro-FastAPI at `:8880`).
- `playwright.config.ts`, which seeds the settings journeys' provider from
  `API_BASE` (an unused port in CI).
- `knowledge-docs/CODEBASE_CONVENTIONS.md` lists it as a documented fresh-install
  path, not a compatibility path.

## Plan

Decide first, with the owner:

- **A. Keep both, lead with JSON.** The provider guides show a JSON `providers`
  entry with the right `providerType`; the env seed moves to one section for v4
  upgrades and quick local runs. No code change beyond the example fixes.
- **B. Deprecate the env seed.** As A, plus Maintenance flags `API_BASE`/`API_KEY`
  the way it flags `S3_ENDPOINT`, and the upgrade page shows the JSON equivalent.
  Removal waits for a later major version.

Then, in either case:

1. Fix the example: `defaultTtsProvider` names the provider it seeds, and the
   docs and `.env.example` say to copy only the sections you need.
2. Consider a test that every seeded `defaultTtsProvider` in the example and the
   Compose files names a provider in the same seed.
3. Replace the guides' env accordions with a JSON `providers` entry per guide,
   including the hosted ones (OpenAI, Fish Audio, Google AI Studio, OpenRouter,
   Replicate), and say once on `tts-providers.mdx` how the two interact.
4. Update `.env.example`'s comment, `admin-panel.mdx` and the env reference.
5. For B: the Maintenance row, its test, the upgrade page and the env reference,
   kept in sync per `AGENTS.md`.

Before merge, fold what stays true into `knowledge-docs/CODEBASE_CONVENTIONS.md`
(if B, move the env seed into the compatibility table) and delete this file.
