# Desktop Shell

Status: shipping. Each release builds macOS (signed and notarized), Windows
x64 and arm64, and Linux x64 and arm64 installers (see CI below), offered on
`/download` and through electron-updater. Companion to
`knowledge-docs/DESKTOP_SINGLE_OWNER.md`, which owns the auth boundary and the
profile.

## Decision

The desktop app is an Electron shell (electron-builder) around the same slim
runtime the Docker image runs: the standalone Next.js app, the bootstrap
supervisor, the embedded worker, nats-server, SeaweedFS and SQLite. There is no
Docker and no separate install step. The shell adds no server code: it starts
the runtime, signs the owner in, and shows one window.

Its installed name is **OpenReader Desktop**, distinct from the OpenReader
Swift app available on macOS. Desktop uses `dev.richardr.openreader.desktop`
for its app identity on all platforms, including the macOS Developer ID signing
identifier and the Windows app identity. Its URL scheme is
`openreader-desktop://`. Desktop 5.6 users replace the app once, without
deleting the unchanged `<appData>/OpenReader` library.

`desktop/` is its own pnpm project (like `docs-site/`), outside the root
workspace, so Electron and electron-builder never enter the app's dependency
graph or lockfile.

## Layout

```
desktop/
  runtime-binaries.json  nats-server and weed per target, pinned by SHA-256
  scripts/stage.mjs      assembles stage/runtime for this machine
  scripts/package.mjs    electron-builder for this machine
  scripts/smoke.mjs      starts the staged runtime headless and checks sign-in
  src/main.mjs           window, cookie store, navigation policy, bridge, quit
  src/preload.cjs        the page's bridge into the shell
  src/open-documents.mjs reads opened documents and hands them to the library
  src/menu.mjs           the application menu
  src/updates.mjs        automatic updates from GitHub Releases
  src/runtime.mjs        ports, environment, spawn/stop, readiness, token exchange
```

The staged runtime mirrors the Docker image:

| Path | Contents |
|---|---|
| `node/` | the official Node.js binary (the version that ran staging) and its LICENSE; on Linux, `lib/libatomic.so.1` when that Node.js links it, since some systems lack it |
| `app/` | `.next/standalone` plus `.next/static` and `public`, with `.env*` removed |
| `bootstrap/` | `pnpm deploy` of `@openreader/bootstrap`, `better-sqlite3` rebuilt |
| `embedded-compute-worker/` | `pnpm deploy --prod` of the worker, `onnxruntime-node` binaries pruned to the target |
| `bin/` | nats-server and weed from `runtime-binaries.json` |
| `ffmpeg/` | the LGPL build from `packaging/ffmpeg` |
| `licenses/` | OpenReader licence, app/worker acknowledgements, Desktop production dependency notices, and NATS and SeaweedFS licence texts |

It ships as an `extraResources` directory (`Resources/runtime`), outside the
asar, because it runs as ordinary processes. Native modules come from the
checkout's install and the bundled Node.js is the version that staged it, so
every target is staged and packaged on its own platform and architecture.
The staging scripts collect the Desktop shell's installed production
dependencies separately from the web/worker workspace (excluding builder
tooling). On Linux, if `libatomic.so.1` ships with Node, its copyright text and
exact distribution-source information accompany it in `node/lib/`.

## Runtime supervision

`src/runtime.mjs` spawns `node bootstrap/src/cli.mjs -- node app/server.js`,
the same command as the Docker entrypoint. It is plain Node.js with no Electron
import, so the smoke test runs the shell's own startup and sign-in code.

- **Environment.** Built from an allowlist (home, temp, locale and Windows
  system variables), never the user's whole environment, so a developer's
  OpenReader settings cannot leak in. `PATH` gains `runtime/bin` in front and
  LibreOffice's install folder at the end when present (see DOCX below). On top: `AUTH_SECRET`,
  `DESKTOP_LAUNCH_TOKEN`, `BASE_URL`, `HOSTNAME=127.0.0.1`, `PORT`, the embedded
  service ports, `USE_EMBEDDED_WEED_MINI=true`, `FFMPEG_BIN`, `LOG_FORMAT=json`,
  `IMPORT_LIBRARY_DIRS`, and `RUNTIME_SEED_JSON` with one provider, `kokoro`
  (`kokoro-local`), so a fresh install has a voice (see "Local voices" in
  `knowledge-docs/DESKTOP_SINGLE_OWNER.md`). No new variables.
- **Ports.** The app keeps its port across launches in `<userData>/app-port`
  (`appPort()`): the stored port is reused unless another program holds it, and
  then a free one is chosen and stored. OAuth compares the issuer and token
  audience exactly with `BASE_URL`, so a stable port keeps connected apps
  (Settings → Connected apps) working after a restart; it also keeps the
  window's `localStorage`, which is per origin, port included (cookies are not
  port-scoped). When the port has to move, connected apps need the new address from Connected apps. The worker,
  NATS, NATS monitor and SeaweedFS S3 ports are chosen free on 127.0.0.1 at each
  launch, never the app's.
- **Data.** The working directory and `PWD` are the userData directory, so the
  bootstrap and worker put SQLite, SeaweedFS, JetStream and models in
  `<userData>/docstore`, as they would beside a checkout. The deployed worker
  reuses that existing data directory. Workspace discovery stops at the
  `pnpm-workspace.yaml` that `pnpm deploy` writes inside deployed packages,
  so a staged runtime cannot pick up an enclosing checkout's data. A worker
  running from source uses its own checkout before the inherited `PWD`.
  The local library
  defaults to `<userData>/docstore/library` through `IMPORT_LIBRARY_DIRS`,
  because the standalone server runs from the read-only bundle.
- **Secrets.** `AUTH_SECRET` is generated once into `<userData>/auth-secret`
  (mode 0600); the playback secret derives from it as on any embedded install.
  The launch token is new on every launch and lives only in memory and the
  app's environment.
- **Logs.** Bootstrap output goes to `<logs>/runtime.log`, rotated once at
  10 MB.
- **Readiness.** The window stays hidden until `/api/auth/ok` answers and the
  app's first render, so it only ever shows the app. On a cold start that render
  is the `AuthLoader` loading overlay. A startup failure shows an error box with
  the log path instead.
- **Stopping.** The shell owns an IPC channel to bootstrap and disconnects it on
  quit; bootstrap treats that as SIGTERM and stops every service (this works on
  Windows, where there are no signals, and the channel also closes if the shell
  dies). The shell kills bootstrap after 15 seconds if it has not exited. If the
  runtime stops by itself, the shell shows the log path and quits.

## Window and navigation

- One window, single-instance lock; a second launch focuses it.
- Owner sign-in runs in the main process: `POST /api/auth/desktop/session`
  with the bearer token and a JSON body, then each `Set-Cookie` goes into the
  default session with `session.cookies.set`. The window then loads `/app`.
- A navigation, redirect or client-side route change to `/signin` repeats the
  exchange and reloads `/app`.
- Pages outside the app origin open in the system browser (`http`, `https` and
  `mailto` only); new windows on the app origin are allowed. The one exception
  is an approval's redirect, which may use the app's own callback scheme
  (`myapp://callback`); `file`, `javascript`, `data` and similar never open.
- The app registers the `openreader-desktop://` scheme (electron-builder `protocols`
  and `setAsDefaultProtocolClient` when packaged). macOS delivers links through
  `open-url`, Windows and Linux on the command line (first launch or
  `second-instance`). `handoff.mjs` accepts only connected-app approval links
  (DESKTOP_SINGLE_OWNER.md); one that arrives during launch or re-sign-in opens
  once the owner is signed in, and an approval interrupted by re-sign-in
  resumes. Opening another page abandons it.
- The renderer runs with context isolation and the sandbox and no Node.js
  integration.
- There is no system title bar. The window uses `titleBarStyle: 'hidden'` with
  the Window Controls Overlay, so the app's own `TopBar` (marked `.titlebar`
  in `globals.css`) is the title bar. The
  traffic lights (macOS) or the minimize/maximize/close buttons (Windows and
  Linux) sit inside it. `.titlebar` pads itself with `env(titlebar-area-*)` to
  clear the controls and is a drag region whose controls opt out; pages without
  a top bar keep a drag strip from `body::before`. Outside the desktop shell the
  env values are unset and the rule changes nothing. Paint the shared bar's
  background and border on the bar itself: a decorative pseudo-element can
  inherit the native drag region and swallow clicks on its controls. Windows
  packaging CI exercises native pointer clicks and window dragging.
- On Windows and Linux the shell draws the controls, so the page reports the
  theme's `--base` and `--foreground` through `setTitleBarColors` whenever the
  theme changes (`DesktopTitleBarColors`); macOS draws its own.

## Bridge, menu and opened documents

`preload.cjs` exposes `window.openreaderDesktop` with fixed actions:
`onOpenFiles(callback)`, `setTitleBarColors(colors)`, `revealDataFolder()`,
`openLogsFolder()`, and the updater's `getUpdates()`, `onUpdateState(callback)`,
`checkForUpdates()`, `installUpdate()` and `setAutomaticUpdates(boolean)` (see
Updates). The page never passes a path (the shell accepts only two hex colours
for the title bar and a boolean for updates), and the main process ignores
bridge calls from any frame outside the app origin. The UI treats the bridge as
a capability (`useDesktopBridge()` and `useDesktopUpdates()` in `src/hooks`).
Settings → Library and storage offers "Show data folder", Maintenance offers
"Open logs folder", and the update controls appear, only when the bridge has
them.

Documents reach the library one way, whatever opened them:

- **File → Open…** (Ctrl/Cmd+O) shows a native dialog filtered to PDF, EPUB,
  TXT, Markdown and DOCX.
- **File associations.** The package claims `.epub` and offers itself for
  `.pdf` (macOS rank Alternate). macOS delivers `open-file` events, which can
  arrive before the window exists. Windows and Linux pass paths on the command
  line, and the single-instance lock forwards a second launch's paths.
- Drag and drop from the file manager needs nothing: the library's dropzone
  already accepts it.

`DocumentInbox` reads each file and queues it until a library page listens.
`DesktopDocumentOpener`, mounted in the `/app` layout inside `DocumentProvider`,
registers through the bridge and calls `uploadDocuments`, the same flow as a
drop. If no library page is listening (a reader is open, say), the shell loads
`/app` first. One opened document then opens in its reader; several land in the
library. A full page load drops the listener, and the inbox notices through
`did-navigate`.

The menu adds Open…, Settings (Ctrl/Cmd+,, which loads `/app/settings`), and
Help (documentation, logs folder) to the standard roles. DevTools appear only
when unpackaged. Play and pause stay with the page's own keys and media keys
(`mediaSession`).

## Updates

The packaged app updates itself from GitHub Releases with electron-updater
(`src/updates.mjs`). Unpackaged runs never check.

- **Automatic updates.** On by default: 30 seconds after the runtime is up,
  then every 4 hours, the shell checks and downloads a newer release in the
  background. Settings → Advanced → Instance → Desktop app turns it off; the choice lives in
  `<userData>/updates.json`, owned by the shell rather than the database, and
  joins that panel's save bar. Off stops background checks and downloads only.
- **Checks.** A check fetches the latest release's feed from GitHub; it sends
  nothing about the library or the owner. The release must be a published,
  non-prerelease release, and one whose feed for this platform is not uploaded
  yet counts as up to date.
- **Where it shows.** The Settings sidebar, under Changelog, has Check for
  updates (in the toolbar on narrow windows); it reads Checking for updates…,
  Downloading v… with a percentage, then Restart to update, and reports a
  manual check's result as a toast. Once an update is downloaded, Restart to
  update also appears above Settings in the library sidebar. The application
  menu has the same item (the app menu on macOS, Help elsewhere), which answers
  in a message box. Nothing appears unprompted otherwise; an update not
  installed through Restart to update installs on the next quit. Downloads are
  differential where the previous release's blockmap exists.
- **Runtime first.** Installing stops the runtime before the app quits, as an
  ordinary quit does (which now ends through `app.quit()`, not `app.exit()`, so
  electron-updater's quit hook runs), so no bundled process holds files the
  installer replaces. The new version runs bootstrap's startup, including
  migrations, against the same userData directory.
- **Platforms.** macOS installs the zip through Squirrel.Mac, which needs the
  signed, notarized release build; an unsigned build cannot install an update
  and logs why. Windows runs the NSIS installer silently and relaunches. Linux
  replaces the AppImage in place, or installs the `.deb` through `pkexec`, which
  asks for a password; an AppImage the user moved somewhere read-only cannot
  update.
- **Logs.** Checks and failures go to `<logs>/updates.log` (rotated at 1 MB);
  background failures appear nowhere else.

## Packaging

`pnpm --dir desktop package` builds for the host: a DMG on macOS, an NSIS
installer on Windows, an AppImage and a `.deb` on Linux, plus a zip on macOS
for updates. The Desktop version comes from `desktop/package.json` and must
match the root version for a tagged release. The `publish` setting bakes the
GitHub repository and `latest-desktop` channel into `app-update.yml`.
Packaging writes `latest-desktop.yml`, `latest-desktop-mac.yml`,
`latest-desktop-linux.yml`, `latest-desktop-linux-arm64.yml`, and blockmaps
beside the installers; it never uploads. On macOS electron-builder signs every Mach-O in the bundle with
the hardened runtime and Electron's JIT entitlements, which the bundled Node.js
needs; a local build uses whatever identity is in the keychain.

There is no Intel Mac build: onnxruntime-node has shipped no darwin-x64 binary
since 1.24, so `stage` stops there. Desktop and Docker bundle SeaweedFS 4.59.
It must stay at 4.25 or later: older `weed mini` routes its internal gRPC
through `/tmp` Unix sockets, which do not exist on Windows (seaweedfs#9430).
Newer `weed mini` keeps its SSE-S3 key in `.mini_sse_kek` and ignores the key
an older version stored on the filer, so an upgraded data directory's objects
would stop decrypting. After weed starts, bootstrap reads the filer's key
(unwrapping it with `.mini_kek_passphrase` when weed has wrapped it), writes it
to `.mini_sse_kek` when the two differ, and restarts weed once. This also
repairs a directory a newer weed already opened without that step. Embedded mini
disables unused listeners (including the 4.59 legacy admin port and MQ broker)
so they cannot collide with another runtime.

## CI

`.github/workflows/desktop.yml` runs on pull requests that touch `desktop/`,
`packaging/` or `packages/bootstrap/`, on demand, and when a GitHub Release is
published. Each of macos-15, windows-2025, windows-11-arm, ubuntu-24.04 and
ubuntu-24.04-arm builds the app with Node.js 26.12.1, stages, runs
`pnpm --dir desktop smoke`, packages and uploads the installers for seven days.
Installers are named `OpenReader-Desktop-<version>-<arch>.<ext>` except Linux
AppImages, which use `OpenReader-Desktop-<arch>.AppImage` (x86_64 or arm64).
electron-updater preserves an unversioned installed filename, so launchers stay
valid across updates; existing versioned installs may need a one-time re-link.
Both the docs release manifest and web download page accept stable AppImages
using their release-scoped URLs and retain historical versioned installers.

Pull requests package unsigned. A published release builds its tag, which must
be `v` plus the root package version. Its macOS job runs in the `Release`
environment: electron-builder signs with `MAC_CERTS` (a base64 Developer ID
Application `.p12`) and `MAC_CERTS_PASSWORD`, then notarizes and staples with
the App Store Connect API key (`APPLE_API_KEY_P8`, the base64 `.p8`;
`APPLE_API_KEY_ID`; `APPLE_API_ISSUER`), and the job requires `spctl` to report a notarized Developer ID app.
A final job attaches every installer to the release, then the update feeds, so
an installed app never reads a feed naming a file not yet uploaded. Windows x64
and arm64 each build `latest-desktop.yml`; the job merges them into a feed
listing both installers. To reattach builds to an ordinary release, run the
workflow with its tag as `release_tag`. The one-time 5.7.0 cutover instead keeps
the already verified assets staged in its release draft, as described below. A manual run with `sign` checked signs and notarizes without touching
a release, to check the credentials. Windows and Linux installers are unsigned.

The public download page (`/download`) lists installers from the docs changelog
feed, never the GitHub API: the docs site (`docs-site/src/lib/releases.ts`) adds
each release's `desktop_installers` (name, URL, size, platform, arch, format) and
the repository's star count. The feed is rebuilt from GitHub at most every 10
minutes, so installers attached after a release appear without a redeploy.

The smoke test starts the staged runtime in temporary directories and checks
that a wrong launch token gets 401, the real one returns an HttpOnly session for
the admin owner, `/app` loads without a redirect, the runtime runs until
stopped, and the token never reaches the log. It needs no TTS provider and does
not open a window.

## Building

```bash
OPENREADER_DESKTOP_BUILD_VERSION="$(node -p "require('./desktop/package.json').version")" pnpm build
pnpm --dir desktop install
pnpm --dir desktop run stage
pnpm --dir desktop smoke
pnpm --dir desktop start
pnpm --dir desktop package
```

`stage` fetches the pinned ffmpeg and checks it against the SHA-256 values in
`packaging/ffmpeg/manifest.json`. To use a local build instead, pass
`--ffmpeg-dir <dir>` laid out like `fetch.mjs` output.

## Not done yet

- **Windows signing.** Windows installers and updates are unsigned, so
  electron-updater cannot verify the publisher and SmartScreen warns on a fresh
  install.
- **SeaweedFS admin gRPC.** Bootstrap now keeps each of `weed mini`'s internal
  ports (persisted, else mini's default) unless it is taken, and turns off
  WebDAV, Iceberg and the admin UI. The admin server itself cannot be disabled
  and ignores `-ip.bind`: its HTTP port serves only health and metrics, but its
  gRPC port still listens on every interface. Worth an upstream issue.
- **DOCX.** Conversion needs LibreOffice, which desktop does not bundle (it is
  several hundred MB and MPL-licensed). The shell appends LibreOffice's standard
  install folders to the runtime's `PATH` (`/Applications` and
  `~/Applications/LibreOffice.app/Contents/MacOS`, `%ProgramFiles%\LibreOffice\program`),
  because apps opened from the Dock or Start menu do not inherit a shell `PATH`.
  Without it, the upload reports that LibreOffice is not installed. The upload
  dialog still offers DOCX either way.
- **Size.** The staged runtime is about 625 MB on macOS arm64 (the worker
  236 MB, SeaweedFS and NATS 149 MB, Node.js 112 MB, the app 84 MB).
- **Worker data path in a checkout.** The worker prefers a `pnpm-workspace.yaml`
  above its working directory for `docstore/`, so a runtime run from inside the
  repository (`desktop/stage` or `desktop/dist`) keeps models in
  `desktop/docstore/` (ignored), next to `desktop/pnpm-workspace.yaml`.
  Installed apps are unaffected.
- **Associations on Linux.** The `.deb` registers the MIME types. The AppImage
  registers nothing unless the user integrates it.


## One-time 5.7.0 release cutover

5.7.0 uses the usual OpenReader version tag and GitHub release. The version
tag runs the existing Docker publication workflow; do not publish a separate
Desktop release for this version. For this release only, stage the Desktop
and browser downloads in the normal GitHub release draft before publishing.
The regular attachment jobs skip this tag so they cannot overwrite the signed
files already staged in the draft. The ordinary attachment jobs remain active
for other versions.

With the tagged version confirmed and the signed builds rehearsed, use
`desktop/scripts/prepare-cutover-assets.sh LEGACY MODERN OUTPUT` on the
verified 5.6.1 and 5.7.0 packages and their merged update manifests. Stage all
30 resulting files, the tested Chrome ZIP and notarized Safari DMG, and
`desktop-manual-update.json` with `{"version":"5.7.0","manual":true}`.
Compare the draft's asset names and hashes to the signed inputs, and verify
the Docker images from the exact same source tag before making the draft
public/latest. Keep the 5.6.1 release available and retain the marker on the
5.7.0 release: existing 5.6.1 installations read that specific URL.
