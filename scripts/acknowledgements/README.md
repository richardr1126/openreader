# Release licensing notices

Run `pnpm acknowledgements` after a production dependency, model, or embedded
binary changes. `pnpm acknowledgements --check` compares the exact local
snapshot; `--verify` checks that the committed snapshot covers the installed
production graph (including platform-specific optional dependencies). The
generator rejects packages without a known license and license text.

The npm manifest's license identifier is not, by itself, a license notice.
When a version's published tarball lacks the actual text, inspect its source,
README, or published metadata. Record the exact package/version, declared
license, provenance URL, and applicable text(s) in `npm-fallbacks.json`. Use
the upstream notice when supplied. A package that supplies its license grant
and author only through npm metadata is attributed as such; do not invent
copyright lines. A new release with changed licensing must be reviewed
independently. The checked-in upstream texts preserve the cited notices
(normalised line endings/whitespace only, with README excerpts limited to the
license sections and Node v7 excerpt limited to the original core notices).

The web/worker notices are served by Settings → About and included in Docker
and Desktop packages. The Desktop shell separately generates a notice from
the actual production dependencies in its own install. Browser extensions
generate their notices from modules contributing to their built JS, along
with the Tailwind CSS and Vite helper notices; ZIP and Safari bundle release
checks confirm those files are carried unchanged.

The acknowledgement manifest covers dependencies and known shipped components;
it does not replace an upstream binary's own license, source provision, or
third-party notices. In particular, preserve the pinned FFmpeg source and
license archives, the Electron and Chromium notices, and the native
dependencies' original metadata and notices.

The canvas native npm package includes a CycloneDX SBOM but no separate
license files. Its version-bound notices include the pinned Skia source and
vendor-reported native libraries, as well as the normal Cargo dependency
closure obtained from the exact upstream `Cargo.lock` with
`cargo tree --locked --target <native-target> --edges normal,no-proc-macro`
for x86_64/aarch64 macOS, Linux and Windows. Retain complete license texts
from source archives (including MPL source URLs and vendored codec/allocator
notices); refresh them when the pinned canvas release changes. The normal
dependency closure is conservative and does not claim optional code or build
tooling is linked into the final binary.

Windows sharp bundles libvips and declares both Apache-2.0 and LGPL-3.0-or-later.
The exact package manifest and LICENSE in `platform-packages/sharp-win32-x64`
provide a reviewed additional platform variant in the portable notice list.
The Unix sharp and split libvips variants are similarly kept in the list when
regenerated on Windows.
The lock-version check prevents accidentally carrying an old notice forward.

The pinned sharp-libvips vendor list is supplemented by the actual original
license/copyright/patent texts for the component versions in the binary's
`versions.json` (including the matching Windows native package), using the
corresponding pinned source build recipe and libvips's bundled libnsgif
license. Refresh these version-bound native notices when Sharp or libvips
updates.
