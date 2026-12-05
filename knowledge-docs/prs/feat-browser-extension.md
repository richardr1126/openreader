# Browser extension v1

Build one shared extension with a standalone Safari companion and a Chrome package. Keep authentication at the existing scoped v1 API boundary. No Electron change, migration, new worker service, or production deployment is part of the development worktree.

## Verify before release

- First worktree checkpoint: Safari rendered the repaired native popup and captured the real Royal Road chapter. The installed Chromium extension connected to a disposable OpenReader account, saved an article into the real reader, then paused actual generated speech remotely in a local audio run. The browser fixture also covers PDF transfer.
- Installed Safari follow-up: the native popup showed the active Royal Road chapter playing. The reader's playback clock advanced with local test speech, then a Pause sent from the same installed extension UI opened in a regular Safari tab left the real reader paused. Native popup click automation dismissed the popover, so this independent check did not verify the native Pause click itself; the owner reported already exercising the Safari journeys manually.
- Exercise device approval, capture, folder selection, save/open, and playback in real installed Safari and Chrome.
- Verify the Royal Road chapter from issue #268, selected text, links, PDFs, account switching, denied host permission, expired tokens, and private/closed readers. Check actual audio, not a mocked command acknowledgement.
- Compare the popup against the OpenReader reader UI and verify rendered pixels. The Safari native popover can appear blank if the popup document’s width feeds back into the initial viewport.
- The popup uses the same light/dark color tokens as the app, including the exact fills and label colors for selected tabs and primary buttons. Verified in the installed Chromium extension and the built Safari popup preview in WebKit.
- Open library goes to the signed-in instance. Recently added queries the five newest library documents when the Save screen opens or finishes saving, and only shows on instances that confirm the requested sort. The popup keeps no local document history.
- The web library asks the existing v1 list for a 24-row SQL-filtered page and loads subsequent pages explicitly. Its sidebar and toolbar counts come from SQL aggregates, not from loading the rest of the library. Old ID-ordered callers and filename search keep their previous contract.
- Verify public install links, the separately dismissible library banner, and the URL import recovery at desktop and mobile widths.
- Keep discovery honest: do not advertise or offer a download before its release asset exists. Reuse the same download eligibility in the library, Connected apps, and URL-import recovery, and don't let the iOS banner flash while that check is pending.
- Produce the signed and notarized Safari distribution build with the existing Developer ID credentials and an unpacked Chrome release ZIP. Only publish tags or releases with the owner's approval.
- Release workflow follows Desktop's pattern: a published release builds from its tag and attaches both extension assets. The Fumadocs release feed discovers the assets on revalidation. A blank-tag manual sign run is the no-publish rehearsal. Merging to main alone does not publish either download. A trusted GitHub signing/notarization rehearsal and clean-install of both artifacts are still required before publishing the beta.

## Connection and consent

- Device-code and browser redirects share the same permission checkboxes. Device approval narrows the pending code and saves consent atomically; the provider still redeems the code once. Existing grants are not revoked by narrowing a new grant.
- On compatible instances initial extension approval shows all six permissions, with playback unchecked. Existing instances without checkbox support still request playback only after explicit opt-in. Browser approval carries the initial default in its signed OAuth state; device approval recognizes the device-only extension registration as a presentation hint, not as verified identity.
- The branch includes the proposed hosted extension identity and a PKCE browser-return prototype. Leave `OPENREADER_BROWSER_OAUTH` off until the official HTTPS metadata, real Chrome and real Safari round trips, and denied/partial-grant behavior have been verified. The loopback-only build fixture uses a disposable dynamically registered client; it is not a hosted verification test.
