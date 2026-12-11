# OpenReader Browser Extension

One WebExtension for Chrome and Safari on Mac. The popup captures visible content only when opened or explicitly invoked from the selection menu. OpenReader authenticates it as a connected app. Save & play on this page plays a normal library document on the original article and highlights the spoken text. It needs an OpenReader app and worker that support document playback through the Public API. If the browser blocks autoplay, press Play in the on-page bar. The companion app does not contain the reader or a second server.

Article capture keeps image URLs, alt text, and captions in Markdown. Preview & Edit stays text-only. The popup does not fetch the images or store offline copies; the saved article uses the web reader’s existing remote-image controls. Selection capture is still text-only.

## Development

From the monorepo root, after installing the locked dependencies:

- `pnpm --filter @openreader/browser-extension dev`: preview the popup with example state, without connecting to a real account.
- `pnpm --filter @openreader/browser-extension build`: generate `dist/chrome`, `dist/safari`, and `dist/firefox`. Use **Load unpacked** on the Chrome output. To build only Firefox, append `firefox` to the command.
- `pnpm --filter @openreader/browser-extension safari:build`: build the standalone Safari companion in `dist/xcode/Build/Products/Debug`. For a local signed build, set `DEVELOPMENT_TEAM` and add `--sign`. Open the built app, then enable its extension in Safari Settings. The checked-in project uses the Xcode 27 project format and references generated assets rather than keeping a second copy.
- `pnpm --filter @openreader/browser-extension test`: capture and API-boundary unit checks.
- `pnpm --filter @openreader/browser-extension test:browser`: test the built Chromium extension against an isolated instance-shaped fixture. Pass an absolute folder path to test a ZIP you've unpacked instead, as release CI does. Install Playwright Chromium if it is not already available. The main OpenReader Playwright suite also exercises the unpacked extension against its real disposable OpenReader app.
- `pnpm --filter @openreader/browser-extension test:desktop`: test Desktop pairing, cancellation and denial in the installed Chromium extension against two isolated fixtures. Accepts the same absolute unpacked-build path. This does not replace testing the signed Safari extension with packaged Desktop.

When iterating on Safari, verify the *painted popup*, not just its accessibility tree. Safari uses the popup document’s dimensions to size its native panel; the root states a minimum width and opaque background. Use a local fixture or dedicated test account, not the owner's library. Verify actual narrated playback separately from a fixture acknowledgement.

Browser and Mac icons are generated from the default artwork layer of the native app’s `OpenReader.icon`. The source layer is vendored so CI does not need the iOS repo or Icon Composer. It is flattened on the landing-page red, clipped to the same proportional corner radius, and exported with transparent corners. The Safari companion uses the plain mark inside its window and a white frame with a puzzle piece for its macOS app icon. Update the source layer and its position in `scripts/icons.mjs` together if the native brand changes.

## Browser sign-in

Connect opens the selected instance's approval tab. After approving, reopen
the toolbar popup. The official instance shows the verified hosted identity.
Local and self-hosted installs need client registration enabled for their first
connection and show an unverified OAuth identity; this is separate from Safari
code signing. Sign-in tokens always come from the selected instance.

For OpenReader Desktop, use **Use OpenReader Desktop** in Settings and enter
the app’s local address. Confirm in the app and reopen the popup. Saves go to
the Desktop library; browser playback still uses the Public API, not MCP.

## Beta rollout

The **Browser Extension** workflow follows Desktop's release trigger. A GitHub release builds from its exact tag and attaches `OpenReader-Chrome-<version>.zip` and `OpenReader-Safari-<version>.dmg` after verifying both packages carry that version. The docs site's cached release feed discovers those assets for the landing page, `/extension`, and the in-app banner. Existing unversioned downloads remain supported. The links may take time to appear as the caches refresh. A merge alone does not publish anything.

### Firefox build and signing

The Firefox target is for desktop Firefox 140+ and has its own stable add-on
ID. The Chrome and Safari packages are unchanged. The **Browser Extension**
workflow produces a versioned, unsigned Firefox ZIP on PRs and on manual
build-only runs. It never attaches that ZIP to a public release.

For development, open `about:debugging#/runtime/this-firefox`, choose
**Load Temporary Add-on**, and select `dist/firefox/manifest.json` or the ZIP.
Firefox removes a temporary add-on when it exits. Use a disposable browser
profile and a test instance to verify connect, capture, save, and playback.

For an install that survives restart, submit the unsigned rehearsal ZIP through
[Mozilla's Add-on Developer Hub](https://addons.mozilla.org/developers/) as
**On your own** for unlisted distribution. Supply the matching reviewer source
ZIP from the same build. The signed download is an XPI. Verify its version and
clean-install it in desktop Firefox before publishing. Do not rename an unsigned
ZIP to XPI or publish it as an installer.

After the signed rehearsal, put the AMO API credentials for the same add-on
owner in the existing GitHub **Release** environment as `AMO_JWT_ISSUER`
and `AMO_JWT_SECRET`. Set the repository variable `FIREFOX_RELEASE_SIGNING`
to `true` to include Firefox in subsequent releases. The existing workflow
then builds from the exact tag, requests unlisted signing with matching reviewer
source, verifies and smoke-tests the signed package, and attaches
`OpenReader-Firefox-<version>.xpi` to the release. Chrome and Safari do not wait
for Firefox signing. It does not add a listing to the Firefox store.

If Mozilla needs manual review, check the submission in the Developer Hub.
Do not try to submit the same version again if Mozilla already signed it.
For release recovery, download the signed XPI from Developer Hub. Verify the
manifest version matches the release tag and smoke-test it as a normal Firefox
install before uploading it to the existing GitHub release as
`OpenReader-Firefox-<version>.xpi`. The extension page discovers that exact asset
through the docs release feed; allow for cache refresh and check the link.

### Chrome and Safari release recovery

- **Rehearse without publishing:** manually run **Browser Extension** on `main`, leave `release_tag` blank, and set `sign_safari` if you need a real notarized DMG. The workflow leaves downloads as Actions artifacts. Clean-install both before publishing a beta.
- **Recover a failed release build:** rerun it or dispatch on `main` with that exact existing published tag. The workflow validates that the tag matches the tagged root package version before signing and requires both build artifacts before upload.
- The Safari companion and embedded extension have separate bundle identifiers. Release builds use the existing Release-environment Developer ID Application certificate and notarization credentials; a local Development signature is not a release signature.
