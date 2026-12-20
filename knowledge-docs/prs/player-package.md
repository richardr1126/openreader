# Browser playback package (`@openreader/player`)

- Planned branch: `player-package`, after `shared-ui-kit`.
- Goal: the browser extension imports only workspace packages, so its build
  can drop the `@` → `src` alias and can never pull in app code by accident.

## Plan

1. Create `packages/player` (`@openreader/player`), source-only like
   `@openreader/tts`, for the browser playback layer the app and the extension
   share: `playback-grid`, `playback-control`, `playback-refresh`,
   `highlight-char-map`, `highlight-range-painter`, `format-playback-time`,
   `operation-events`, and the playback types they use from `src/types`.
   Runtime-neutral logic stays in `@openreader/tts`; the worker never imports
   this package.
2. Untangle the app couplings: `operation-events` takes its request function
   as a parameter instead of importing `@/lib/client/api/http`; move the
   types it and the grid need with them.
3. Decide whether player UI (`PlaybackSpeedPanel`, the scrubber styles) lives
   here on top of `@openreader/ui` or in the kit itself.
4. Give the two leftovers a home: `src/lib/shared/extension-consent.ts` and the
   extension's import of `desktop/src/protocol.mjs`.
5. Switch app and extension imports, remove the extension's `@` alias, and run
   the extension tests, Vitest and the Playwright matrix.

Before merging, record the package boundary in
`knowledge-docs/CODEBASE_CONVENTIONS.md` and `knowledge-docs/BROWSER_EXTENSION.md`
and delete this file.
