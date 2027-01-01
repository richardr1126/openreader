# Browser extension

One WebExtension in `packages/browser-extension` builds Chrome and Firefox
packages and a standalone macOS Safari companion. The companion installs the extension; it
does not contain a reader, server, or Electron integration. The configured
OpenReader instance owns documents, folders, preparation, and the canonical
playback session and timeline. The article player is another playback surface.

The popup and the on-page player render from `@openreader/ui`: the build
compiles Tailwind with the kit's stylesheet, and `popup.css` and
`article-player-frame.css` hold only fonts, sizing and the frame's surfaces.
The player frame is an iframe, so it cannot blur the article behind it; it
keeps the glass rim, glint and shadow on a solid fill. The kit uses rem, so the
popup keeps a 16px root and sets its 14px text size on `body`.

## Capture and library

- Capture runs on demand in the selected tab. Article capture reads the rendered
  page and produces Markdown; the server does not need to refetch article HTML.
  This is different from saving a URL for server-side import. Do not send the
  current page's contents to OpenReader until the user saves.
- Keep image URLs, alt text and captions in saved article Markdown. Preview & Edit
  is text-only, and the popup does not download or store images. The web reader's
  existing remote-image setting controls display. Selection capture is text-only;
  PDF capture uses the existing document upload flow. If an import needs
  conversion, the popup follows the upload's ticket directly to the worker SSE,
  then reads the receipt once for the saved document. Closing and reopening the
  popup reconnects to the same import rather than submitting it again.
- The popup uses the app's shared light/dark theme tokens. Its compact Library
  action opens the signed-in instance. Recently added reads the five newest
  documents via the public API (`sort=added&limit=5`) when the Save view opens or a
  save finishes. It only renders the section if the server confirms that sort.
  There is no extension-owned save history.
- **Save & play on this page** saves an ordinary visible library document (or
  opens the identical existing document without touching its version or folder).
  The extension prepares the normal reader plan, follows the canonical worker
  audio stream, and draws the matched words on the original article. Playback
  does not use the single-clip speech API. An extension-origin frame owns audio,
  timing and credentials so the article can receive positions but not tickets.
  The article can keep playing when the popup is closed. If the browser blocks
  autoplay, the player remains on the page and prompts the user to press Play
  without saving again. The Listen popup offers the active article’s effective
  provider, model, and voice, preselected without writing an override. Apply
  changes only the saved document; Reset to default removes the choice. Both
  reader surfaces resolve the same document settings. The article bar stays
  compact and shows the voice and speed, not a separate picker. Follow narration
  uses the reader’s crosshair, suspends on manual scrolling, and reveals the
  reader’s Return to narration button without moving the audio playhead.
- Save & Listen opens the web reader. Remote playback operates on an eligible
  reader tab via the scoped [reader API](READER_AGENT_CONTEXT.md). While the
  Now reading panel is open, a separate read-only worker stream signals changes;
  the popup fetches the authorized shared snapshot only on a signal. Initial
  discovery and manual refresh can request sharing. Background updates never
  prompt, subscribe to the private command stream, or poll.

The web reader and extension share the v1 document playback session and voice
settings routes. The extension preserves a loaded voice override as its save
precondition and can use the shared model-speed control for supported models.
A document voice or synthesis-speed edit leaves account defaults and the
player’s playback-rate slider alone.

## Connection and permissions

Private windows cannot use the extension. Firefox and Chromium enforce this
in the manifest. Safari does not support that manifest value, so the popup
shows an unavailable message when opened on a private tab, and selection and
playback handlers refuse private tabs before reading or saving content.

For a web connection, the extension uses authorization code with S256 PKCE for the Public API,
not MCP. The official instance uses the extension's hosted HTTPS client metadata
document (CIMD) and production return URL. Localhost and self-hosted instances
register a public OAuth client with their exact same-origin return URL. Those
registrations show as unverified OAuth clients, even if the extension is signed.
If a self-hosted instance disables client registration, its administrator must
enable registration before the extension can connect for the first time.

First approval shows all six permissions on compatible instances. Only saving
and stay-connected permissions are checked by default. The user can approve
playback in the same screen or opt in later. The extension waits for its own
approval tab to return, checks state and the exact callback, and exchanges the
one-time code with its verifier. Older device-code grants can keep refreshing;
the next web connection uses browser sign-in.
See [Authentication](AUTHENTICATION.md).

For the packaged app, choose **Use OpenReader Desktop** and enter its local
address from **Settings → Connected apps → Browser extension**. An MCP address
also works as input, but the extension extracts the origin and requests a
Public API grant, not an MCP grant. A
prefilled device approval opens in Desktop's signed-in owner window; no manual
code entry is needed. Canceling or denying leaves the existing connection
intact. Saves go to the Desktop library, and **Open in Desktop** navigates the
app to the document. Reader control is still an optional permission.

## Discovery and release

The landing page, `/extension`, library banner, Connected apps, and URL-import
recovery use shared release availability. Offer downloads only once their
assets exist. The library waits for availability before choosing an eligible
extension banner or falling back to the iOS banner; each is dismissible.

The Browser Extension workflow packages unsigned PR builds. A published
release builds from its exact tag and attaches `OpenReader-Chrome-<version>.zip`
and `OpenReader-Safari-<version>.dmg`. The versions in the packaged Chrome
manifest and Safari bundles must match the build version and the release tag.
The docs feed and website prefer a file matching the release tag, reject
mismatched versioned files, and retain the original unversioned links for
older releases. The extension page keeps the newest available download for each
browser at the top. Its Past versions section groups the remaining downloads by
release, newest first, and is hidden when there are no earlier downloads.
Fumadocs discovers the assets on release-feed revalidation;
merging alone does not publish downloads. When changing release packaging or
signing, run the protected, no-publish signing rehearsal and clean-install both
artifacts. [Package README](../packages/browser-extension/README.md) owns the
build commands, signing instructions, and release recovery procedure. Firefox
PR builds are unsigned and installed temporarily in CI with GeckoDriver.
Publish only Mozilla-signed XPIs, after a normal install rehearsal in desktop
Firefox. The protected release workflow submits the tag-matched build and
reviewer source to AMO, smoke-tests the signed XPI, and attaches it independently
of Chrome and Safari. The downloads page picks up the signed, version-matched
XPI from the same feed; unsigned packages are never public installers.

## Regression checks

- Use installed Chrome and real Safari for capture (including JS-rendered
  articles), folder selection, save/open, and consent. Cover revoked or expired
  connections, denied host permissions, private/closed readers, and actual
  playback separately from mocked acknowledgements.
- Check the painted Safari toolbar popup. The native container sizes from
  the popup document; the minimum width and opaque background are required.
- CI tests the unpacked Chrome extension against a disposable real
  OpenReader stack and smoke-tests the actual release ZIP against a fixture.
  Playwright WebKit is useful for web flows, but does not install the native
  Safari companion.
