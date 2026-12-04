# Docs refresh

In progress on a branch named `docs-refresh`.

## Decided

- The docs become their own Next.js app in `docs-site/`, deployed as a second
  Vercel project, not a static export and not part of the OpenReader app.
- `docs-site/` stays its own pnpm project, so nothing it installs reaches the
  Docker image or the desktop app.

- **Framework:** Fumadocs, with server features: search, Markdown by `Accept` or
  `.md`, `llms.txt`, social images, and the changelog feed as cached routes.
- Pages are served at the root from `content/docs/(guide)`, `(self-host)` and
  `(api)`, so existing URLs stay the same.
- **Ask AI and a docs MCP:** not in this PR.

## To confirm

- **Old versions:** the 32 snapshots (926 files) are built once with Docusaurus
  and frozen at their existing URLs, outside the new app's build. Per-release
  snapshots stop, so `docs-version-on-tag.yml` goes away. The archive host is
  open: its Docusaurus output uses root-relative assets, so a proxy must cover
  those paths as well as `/v*/`.

## URLs that must keep working

- `/changelog/manifest.json` and the release files it points to. Installed apps
  fetch it. It currently answers with `access-control-allow-origin: *` and
  `cache-control: max-age=600`; keep cross-origin access.
- Every current docs path. Moved pages get permanent redirects. Shipped code
  (`packages/bootstrap`, `desktop/src/menu.mjs`, `src/`) and the README link to
  existing pages, including `/reference/mcp#connect-a-client`; a redirect keeps a
  fragment, but the target heading must keep that ID.

## Structure

Top tabs: **Guide**, **Self-host**, **API & Apps**. API & Apps holds:

- Connect: overview, connected apps, MCP setup
- MCP: tools, security
- Authentication: OAuth quick start, registration, PKCE, device flow, scopes
- API guides: quick start, uploads, audiobooks, reader control, errors, paging
- API reference: generated, grouped by tag

## Generated inputs

`docs-site/generated/openapi.json` and `mcp-tools.json` are written by Vitest file
snapshots from `src/lib/server/api/openapi.ts` and the MCP tool list, so a stale
file fails the suite and the docs build needs none of the app's dependencies. The
API reference has no "Try it": every instance has its own URL and the API has no
general cross-origin access.

## Stages

1. Done: spec tags, descriptions and examples; app shell, theme, server routes,
   changelog feed; API & Apps section; home, reading, voices, reader settings,
   bookmarks, Docker pages. Every other page is converted but not rewritten.
2. Rewrite the rest, one task per page: a short opening, steps for procedures,
   tabs for choices, callouts for limits, screenshots in the user guides.
   Done: environment variables, admin, TTS providers, auth, features, limits,
   maintenance, database, storage, compute worker and v4 upgrade, each checked
   against the code. Left: a light pass on library, desktop, Vercel, stack, local
   development and the provider guides, and screenshots.
3. Version archive; remove `versioned_docs/`, the Docusaurus workflows and
   `scripts/build-changelog-feed.mjs`; update root `docs:*` scripts and the
   remaining docs workflows.
4. Compare every old URL and fragment against the preview; CodeRabbit; full tests.

## Deployment, owner-coordinated

Create the Vercel project with root directory `docs-site`, set `GITHUB_TOKEN` for
the changelog feed (it refreshes every 10 minutes), check the preview, point the docs DNS at
Vercel, confirm the feed from an installed app, then retire GitHub Pages.
