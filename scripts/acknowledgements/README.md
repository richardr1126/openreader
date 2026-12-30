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
