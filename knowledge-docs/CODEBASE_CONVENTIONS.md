# Codebase Conventions

How code is removed, split and kept compatible, plus settled ownership
decisions that have no other home. The architecture boundaries themselves are in
`AGENTS.md` and the other documents in this folder.

## Removing a path

When an endpoint or runtime path is retired, remove all of these in the same
change:

- the route implementation and its request/response schema;
- app and worker protocol types;
- the client method and every caller;
- the OpenAPI entry and generated client surface (regenerate with
  `pnpm compute:openapi:generate` and commit the result with the source change);
- route-map and contract assertions;
- tests that only cover the retired behavior;
- active documentation and environment or configuration references.

A negative regression assertion may stay when it protects an important hard
cut, but it should not pin an obsolete replacement in place.

## Splitting files

Split a file when it holds several independently testable responsibilities or
domain owners: one domain's routes, one worker job kind, one lifecycle
controller, one settings panel with its mutations, one persisted-state adapter,
one storage or configuration concern. A long algorithm with cohesive state stays
whole.

Do not split by line count, add thin wrappers with no ownership or testing
benefit, split state that must stay synchronized into separate React sources of
truth, or duplicate parsing, validation or storage logic. Prefer small
composition roots over broad barrel files, keep React providers to the smallest
stable consumer surface, and keep operation-key parsing beside its
construction. Generated code, frozen versioned docs, migration history and
model code are never size debt.

Keep structural moves separate from dead-code deletion and from behavior
changes, and cover complex logic with tests before moving it.

## Runtime seeds and worker settings

Runtime seeds fill missing rows only. Scheduled task seeds use registry keys
and the same editable settings validation as Maintenance, then insert before
the scheduler fills in defaults. Existing rows are never rewritten.

Put operator-editable generation, cache and job policy in admin settings.
The worker refreshes explicit stored overrides through the existing compute
policy broker; legacy worker environment values remain fallbacks, not a competing
configuration source. Keep connection, secret and startup infrastructure
settings in the environment. Changing sign-in provider configuration is a
separate auth design, not a runtime seed change.

## Development startup

Bootstrap owns the complete `pnpm dev` service lifecycle. Its embedded worker
runs through the worker's installed `tsx watch` CLI, watching worker `src/`
(including thread entrypoints and assets) and the shared `tts/src/` and
`runtime-config/src/` trees. Worker edits restart only the worker; Next keeps
its own Fast Refresh lifecycle. Generated `dist/`, application sources and
runtime data stay outside the worker's explicit watches.

The development watcher and its worker share a process group on POSIX so
bootstrap can stop both on shutdown, including forced termination. Production,
Docker and desktop starts run built JavaScript without watching. An explicitly
configured external worker remains outside bootstrap's lifecycle.

On source edits, tsx gives the worker five seconds to exit before forcing a
restart. Durable work follows the existing JetStream redelivery and artifact
publication contracts in `COMPUTE_LIMITS.md`; development does not add a separate
queue or retry policy. On Windows, bootstrap stops the source worker's entire
process tree with the built-in `taskkill /t /f`, because a Windows termination
signal cannot run the watcher's forwarding handlers.
The development-only IPC preloader runs in both tsx and the source worker.
If bootstrap exits before cleanup can run (for example, a terminal hangup),
losing its IPC channel stops tsx; losing the watcher also stops the worker.
This is independent of process-tree cleanup. POSIX gives processes time to
shut down, and repeat signals do not interrupt the worker's cleanup.

For a manual smoke test, use the documented Compose setup or the owner's
`pnpm build` then `pnpm start` flow. Keep manual and Playwright stacks separate.
Start the manual stack from the shell, then open its URL in the browser.

## Deployment and docs

- The app and the Fumadocs site (`docs-site/`, a separate pnpm project) use
  separate Vercel projects. Use `pnpm docs:dev` or
  `pnpm docs:build` for the docs. Coordinate worker rollout and any migrations
  with the web production release. Wait for the Docker publish workflow's
  matching release-tag worker image and pin its digest. For an urgent deployment
  from `main`, dispatch Docker publish on a branch pointing to the exact
  selected web commit with `use_latest_tag=false`; confirm the run's head SHA
  and pin the published worker image digest. Don't restart the worker from a
  moving `main` tag while web production is on a different revision. Railway
  rollout remains separate.
- Automatic Git deployments are disabled for both Vercel projects. The
  [Vercel Deploy workflow](../.github/workflows/vercel-deploy.yml) deploys the
  exact stable published release to web production and docs changes on
  `main` to docs production. To preview a PR or deploy an urgent fix, run
  the workflow from `main`, choose the target and enter the source ref.
  Production sources must be on `main`; manual preview refs must be reachable
  from a branch or tag in the repository. Deployments use tracked source without
  symbolic links or executable Vercel configuration; both projects use static
  JSON. Use the resulting preview URL
  and temporarily trust only that exact origin when approved; remove it
  when finished. Ordinary PR CI remains automatic. The workflow uses
  independent project-scoped [Vercel OIDC policies](https://vercel.com/docs/cli/oidc)
  bound to the official repository, reviewed main-branch reusable runner, and
  allowed deployment events. It exchanges GitHub job identity for short-lived
  deployment-only access using the selected project's audience; no saved token
  or environment secret access is required. The workflow supports a validation-only
  dry run without a paid build. For local manual deploys,
  use a clean checkout or archive of the tracked ref, never a checkout
  containing env files or `docstore/`.
- Docs routes are served at the root. Preserve redirects and heading anchors
  for links shipped in the app, Desktop, and README (for example,
  `/reference/mcp#connect-a-client`). The generated OpenAPI and MCP JSON are
  checked by Vitest. Keep the installed-app changelog feed's cross-origin
  headers and ten-minute revalidation. The versions through 5.5.4 use the
  frozen GitHub Pages site; don't redeploy it or give it a custom domain.

## UI conventions

Use the existing native dialog components (`ModalFrame` and `DrawerFrame`).
An open modal makes the rest of the page inert, so render actionable errors
inside it. Use `AboveModals` for toasts that must remain visible above dialogs.
Extend the existing admin system check and onboarding surface for new health
checks instead of creating another setup wizard.

## Compatibility register

Every retained compatibility path has an owner, a reason and a removal
condition. Words such as `legacy` or `deprecated` are not reasons to delete
something on their own. Reviewed 2026-11-30; v5.0.0 shipped 2026-09-17.

| Path | Reason | Removal condition | State |
|---|---|---|---|
| v4 storage decommission (`runV4Decommission`), frozen migration history and versioned docs | Migrates v4 object layouts and preserves released documentation | Kept permanently as migration history | Keep |
| `S3_ENDPOINT` fallback (`resolveStorageTransport` in `packages/runtime-config/src/storage-transport.mjs`, `runV4Decommission`, the `s3-endpoint` system check, v4 upgrade notice) | v5.0.0 shipped honouring it in place of an unset `S3_INTERNAL_ENDPOINT` or `S3_PUBLIC_ENDPOINT`, so released installs still depend on it. Embedded storage runs on loopback and ignores it. Maintenance and the admin setup check ask admins to replace it | A major version drops it, with the upgrade guide saying so | Keep |
| Safari PDF.js legacy build (`src/lib/client/pdf.ts`) | Safari 18 and earlier need the legacy build | Supported Safari baseline drops 18 and standard-build PDF E2E passes on the oldest supported Safari | Keep |
| Provider preference normalization (`src/lib/server/user/preferences-normalize.ts`) | Converts stored built-in/sentinel selections to shared providers | A migration rewrites those values and the oldest supported snapshot no longer has them | Keep |
| Legacy filesystem claim cleanup (`src/lib/server/user/legacy-fs-claim-cleanup.ts`) | Claims can still meet pre-server-storage filesystem records | The upgrade floor excludes filesystem-backed user data | Keep |
| Non-EPUB TTS locator `location`/`page` fields | PDF and HTML plans still use them | A versioned plan migration moves every persisted plan to typed locator fields | Keep |
| Historical `defaultTtsProvider` / `defaultTtsModel` row cleanup (admin seed) | Removes env-seed settings that conflict with provider-owned defaults | The upgrade floor guarantees a migration deleted those rows | Keep |

When a condition is met, remove the path as described above and update this
table in the same change.

Not compatibility paths, so not listed: the `API_BASE` / `API_KEY` /
`API_MODEL_NAME` first-provider seed (`src/lib/server/admin/seed.ts`) is a
documented way to configure a fresh install; the misaki `isTitleCaseWord` helper
is part of a model port; `WORKER_OPERATION_COMPUTE_ACTION` exists for its
compile-time `satisfies` check.

## Settled ownership

- **Uploads:** `useDocumentUploads` is the one client lifecycle owner. File,
  created-document, web-import, drag-and-drop and server-library uploads all go
  through it. The browser uploads to object storage through `XMLHttpRequest`
  (actual bytes, at most three at once); the short prepare and finalize
  requests stay with Next. DOCX conversion reports worker `fetching`,
  `converting` and `uploading` phases through the direct worker operation SSE into the
  same status model. There is no polling and no second progress source.
- **Reading position:** progress and bookmarks store only the playback segment
  cursor (`segment_key`, `segment_ordinal`). Migration `0021_ios_parity`
  rewrote older positions once, so no runtime position-token parsing remains.
- **Client IDs:** browser code creates IDs with `createClientId`
  (`src/lib/client/id.ts`), never `crypto.randomUUID` directly. The browser
  only provides `randomUUID` on HTTPS or localhost, so a self-hosted instance
  opened at a plain-HTTP LAN address would fail; the helper falls back to
  `crypto.getRandomValues`.
- **Chapters:** `deriveChapters` in `packages/tts/src/chapters.ts` is the one
  owner of chapter titles and ranges for the reader contents, the v1/MCP
  chapters listing and audiobook chapter names. It lives in `@openreader/tts`
  because the worker image only contains `packages/`; worker code must never
  import from the app's `src/`.
- **UI primitives:** `@openreader/ui` (`packages/ui`) is the one UI kit for the
  app and the browser extension. It is source-only, built on Base UI, and may
  not import `next/*` or `@/` (ESLint enforces both); Next-bound pieces such as
  `ButtonLink` stay in the app. Feature code imports the kit, never
  `@base-ui/react` directly. The kit owns `styles.css` (theme colors, Tailwind
  tokens, motion and the `glass-pane`/`glass-flush`/`glass-fill` surfaces); each
  consumer runs Tailwind, imports it and adds `@source` for `packages/ui/src`.
  Glass belongs to things that float over the page, not to surfaces in the
  page's flow, and in the app it carries no accent glow. Anything that floats
  over the page to tell the user something (dialogs, toasts, progress popups,
  notices, the refresh pill) uses the kit's `floatingPane`, so they all look
  alike; menus, tooltips, the player, the selection bar and the drag layer are
  glass too. Every pane has one dense tint, so colour shows through its frost
  but a page's text, even a white EPUB page in a dark theme, never reads behind
  its own; the bars are panes too, and `glass-flush` drops the outline and
  shadow where one meets the window edge (docked, or on a phone). The controls
  inside a pane keep the clearer control glass, and a small label drawn on a
  book cover adds `glass-clear` to take it too. Glass draws no lines inside a
  pane: `--line`, `--line-soft` and `--glass-line` are transparent there, so
  cards, fields and dividers part by tint alone, and return when glass is off. A modal's backdrop only dims
  the page without blurring it; content inside a
  modal must not paint its own full-size fill over the glass. `AppToaster` keeps react-hot-toast's bar transparent and draws
  each toast in that pane, because the library's unlayered styles would
  otherwise beat the kit's layered glass. The sidebars, banners, settings
  cards and the kit's `Section` are solid bordered surfaces.
  Glass is liquid rather than frosted: a light tint and a few pixels of blur,
  with what is behind bending near a pane's rim. `LiquidGlassFilters`
  (`liquid-glass.tsx`, mounted once in the root layout) shapes an SVG
  displacement filter to each `glass-pane` and `.lu-glass` and sets
  it as the pane's `--glass-refract`, which the glass rules put first in
  `backdrop-filter`. It does so only in Chromium (Chrome, Edge, the desktop
  app): WebKit ignores an SVG filter there and Firefox drops the whole value, so
  those browsers show the same glass without the bend. There is one glass rule,
  not a second look per browser.
  On wide screens the library and Settings sidebars, the library banners and
  the reader's player bar sit inset from the window with all corners
  rounded; phones keep the drawer and a flush bottom bar. Top bars stay
  full width: they are the desktop title bar, which draws the native window
  controls and drags the window. The player's inset lives on the
  `data-app-ttsbar` wrapper readers measure, so it counts as reserved height.
  Corners come only from the kit's radius tokens, each a base size times
  `--corner-scale`. The sidebars are `rounded-lg`, a step under other
  floating panes (`floatingPane`, `rounded-xl`), and banners `rounded-md`.
  Customize → Interface holds per-device look choices, each row with its own icon, saved in local storage
  like the theme and previewed live under the same Save/Discard bar:
  - Corners (Sharp, Default, Round) sets `data-corners` on `<html>`; `.lumen`
    pins the scale to 1.
  - Glass is a 0 to 100 slider (default 50). Above 0 it sets `--liquid` (0 to
    1) on `<html>`, from which `styles.css` derives the glass utilities' tint,
    blur, saturation and specular edges: higher is clearer and more liquid, and
    panes keep at least 60% of their tint and a 3px blur, so a page never reads through. At 0 it sets `data-glass="off"`, which turns
    the utilities into solid surfaces; `.lumen` keeps glass. Local storage
    keeps the level; the earlier `off` value reads as 0.
  - Library and Settings sidebar (Floating, Docked) sets `data-sidebar="docked"`
    on `<html>`, which the kit's `docked:` variant reads to put those sidebars
    flush against the window edge.
  - Top bar (Floating, Docked) sets `data-header="docked"`, read by the
    `docked-header:` variant, for a full-width bar flush with the top. The
    desktop app's native window controls sit at a fixed height, so there a
    floating top bar meets the window's top edge (`--top-bar-gap` in
    `globals.css` reads the title bar area).
  - Reader player bar (Floating, Docked) sets `data-player="docked"`, read by
    the `docked-player:` variant, for a full-width bar flush with the bottom.
  - Grid and gallery names (Over cover, Under cover) is read from the theme context by
    the grid tiles and gallery thumbnails: a glass name bar over the cover, or
    a solid row with the kind icon under a whole cover. A cover with its name
    over it, and the gallery's large cover, lean toward the mouse with a soft
    light while the picture (`cover-tilt-image`) zooms and shifts against it
    (`cover-tilt` in `globals.css`, driven by `doclist/cover-tilt.ts`, which
    writes only `--pointer-x`/`--pointer-y` and never renders). The rise and
    first lean glide in at one slow ease-out, and the cover follows the mouse
    closely only once settled (`data-following`). Touch and reduced motion get
    no lean.
  Every cover is an image the worker makes once, when the document is added:
  a PDF's first page, an EPUB's cover image, a Markdown document's image, or
  else a text document's opening drawn as a page (Markdown unless the name
  ends in `.txt`, as in the reader, in the bundled Figtree). The worker tries
  the first six images in the document's opening, in order, and takes the first
  that suits a cover (`document-preview-image.ts`): tiny images, banners and
  square author photos never do, and a logo, icon, badge, small square
  or low picture (under 300 pixels) is used only when nothing later is better. It fetches remote images itself, whatever
  the reader's Load remote images setting, through the AntiSSRF fetch in
  `@openreader/runtime-config`, and decodes only a JPEG, PNG, GIF or WebP whose
  header gives a bounded size. The request must not name AVIF even to refuse
  it: image hosts that pick a format send it anyway. An image its host
  refuses is asked for once more after a second, and one that fails gives way
  to the next; when none is usable the text page is kept, not retried, and
  the worker logs why, without addresses. The picture is cropped to the tile's
  3:4 page before it is shrunk, so a wide one stays sharp at the tile's height. Markdown and text covers are
  640 pixels wide for the gallery on a high-density screen; PDF and EPUB stay at 400.
  Markdown and text covers carry `TEXT_COVER_REVISION`
  (`@openreader/runtime-config/document-cover`) in their file name, operation
  key and browser address. Raise it when their drawing changes and each is made
  again when next shown; PDF and EPUB covers are untouched. The app does not
  record a cover under another name, so it can deploy before the worker.
  A tile loads the cover from `/api/documents/blob/preview?id&v`, where `v` is
  `documentCoverVersion` (the document's `lastModified`, plus the revision for
  text): a matching version is cached by
  the browser, as immutable bytes in proxy transport or as a redirect to one
  signed address per day in presigned transport, so a reload shows covers
  without a request. A cover still being made answers 202; the tile then
  follows the preview operation's events and loads the image again once.
  The pre-paint script in the root layout applies the `<html>` attributes,
  so neither shifts the page after load.
  Docked or floating, the top bar (`TopBar`, for the library, Settings and the
  reader) and the player bar lie over their screen, and its content scrolls
  under them: each publishes its height on `<body>` through
  `usePublishedHeight`, as `--header-inset` and `--reader-player-inset`, and
  scroll areas pad by it so their ends stay clear. A library banner is the
  first thing in its view's scroll, so it scrolls away under the bar with the
  documents. The List view's column headings (`listHeadings.ts`) are a second
  `data-bar="top"` that sticks below the top bar with its shape and glass.
  On a phone that draws a camera, a clock or rounded corners over the page,
  backgrounds and covers still fill the screen; what holds controls or page
  text pads by the side insets with the kit's `px-safe-*`, and floating bars
  and sidebars keep `--floating-gap` (`globals.css`) from the edges.
  Only what floats over content is glass: both
  bars look like the sidebar (`--surface` with its `--line-soft` edge) until
  content scrolls under them, then fade to glass. The HTML and PDF readers, the
  library views and Settings report that through `useRunsUnderBars`, which sets
  `data-under-top` and `data-under-bottom` on `<html>` for the bars marked
  `data-bar`; the EPUB reader never does, so its bars stay solid. While a bar is
  glass, the Glass setting decides how much shows through. Inside a glass pane,
  `bg-surface-solid` and `bg-surface-sunken` resolve to the pane's tint, so the
  fields and cards in a glass drawer are glass too.
  The public pages (`src/app/(public)/lumen.css`) use the same tokens and
  utilities: `.lu-glass` applies `glass-pane` with the specular `glass-rim`,
  and the layout's aurora is the kit's `.aurora` with `aurora-drift`.
  `.lumen` only retunes the variables (thinner glass, brighter aurora) and
  keeps the page's own storytelling effects; it imports no client code, so
  the pages stay cached.
  Popups inside a native `<dialog>` portal into it through
  `PopupContainerContext`, so they stay interactive while the page is inert.
  Enter and exit animations use Base UI's `data-starting-style` and
  `data-ending-style`, CSS `@starting-style`, or `usePresence` for elements the
  kit does not own. `Select` passes option keys, not option objects, to Base
  UI: callers rebuild options each render, and new item values reset keyboard
  navigation. Base UI renders a hidden input after a Select's trigger, so
  stack a Select with `grid gap-*`, not `space-y-*`, which would add margin to
  the trigger. Every Select needs an `aria-label`: a combobox takes no name
  from its value text.
