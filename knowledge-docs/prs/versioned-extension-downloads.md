# Version browser extension download filenames

- Planned branch: `versioned-extension-downloads`.
- Goal: make the Chrome and Safari package versions visible in Downloads, just as they are for Desktop installers.

## Plan

1. Name new extension assets from the verified packaged version: `OpenReader-Chrome-<version>.zip` and `OpenReader-Safari-<version>.dmg`. Use the same naming rule for packaging, upload checks, and release verification. Do not change extension bundle IDs, manifests, signing, or notarization as part of the rename.
2. Update the docs release feed (`docs-site/src/lib/releases.ts`) and website consumer (`src/app/(public)/release-feed.ts`) together. Accept both naming formats, require versioned assets to match the release version, and prefer a matching versioned file if both formats are present. Keep the existing 5.7.0 and older unversioned assets and links intact.
3. Test legacy-only, versioned-only, mixed, and mismatched-version releases. Rehearse a package without publishing and confirm the Chrome manifest version and signed Safari DMG still match its version. Check that the homepage and `/extension` use the correct links from the feed.

Before merging, fold the permanent naming and compatibility rules into the browser extension knowledge docs and remove this plan.
