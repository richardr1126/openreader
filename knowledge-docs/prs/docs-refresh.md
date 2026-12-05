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

- **Old versions:** the last GitHub Pages deployment of the Docusaurus site stays
  as a frozen archive, with no further deploys. The docs app rewrites `/v<x.y.z>/…`
  and that build's root-relative `/assets/…` to it, and lists the versions on
  **About → Older Versions**. v5.6.0 was that site's root, so only v5.5.4 and
  older are archived. `/next/…` and `/search` redirect to the new pages.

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
2. Done: every page rewritten and checked against the code, with screenshots in
   the user and admin guides.
3. Done: version archive; `versioned_docs/`, the Docusaurus workflows and
   `scripts/build-changelog-feed.mjs` removed; root `docs:*` scripts and Docs
   Check (typecheck and build) updated.
4. Done: every old URL and fragment checked against a local build, CodeRabbit,
   full Vitest and Playwright. Left: check the Vercel preview before the DNS switch.

## Deployment, owner-coordinated

Vercel's GitHub integration replaces the old Pages workflows: production from
`main` and a preview per PR. The changelog feed refreshes itself every 10 minutes,
so no release relay is needed. Each project's `ignoreCommand` skips a build when
nothing it serves changed since its last successful deployment on that branch
(`VERCEL_GIT_PREVIOUS_SHA`): the root `vercel.json` ignores `docs-site/` and
`knowledge-docs/`, and `docs-site/vercel.json` looks only at `docs-site/`. A
project with no baseline, or one missing from the clone, builds.

Create the Vercel project with root directory `docs-site`, set `GITHUB_TOKEN` for
the changelog feed (read-only, public repositories), and check the preview. Then
remove the custom domain from GitHub Pages, so the archive answers at
`richardr1126.github.io/openreader` instead of redirecting to the docs domain,
point the docs DNS at Vercel, and confirm the feed from an installed app. Keep the
Pages site published: it is the archive.

Once this merges, nothing redeploys GitHub Pages, so its changelog feed stops
updating. Switch the DNS before the next release.
