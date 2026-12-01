# Reader annotations

Bookmarks save locations; highlights save text ranges. Neither changes playback
or replaces its canonical timeline. Narration highlighting follows the cursor
and is a separate appearance layer. A bookmark does not paint text.

## Range contract

A highlight stores stable segment keys plus ordinal hints for both endpoints.
Migration 0030 adds nullable `start_offset` and `end_offset`: half-open UTF-16
offsets into displayed endpoint text. The same migration adds `source_texts`, sparse
JSON source context for precise endpoints and segments changed by speech preprocessing (for
example a visible URL spoken as a domain). It lets painting, splitting and
copying preserve selected source characters, rather than the generated speech
replacement. Context is bounded and matched back to the canonical content key.
Both offsets are absent on bookmarks;
older highlights with null offsets retain their complete endpoint segments.
The migration is additive for both SQLite and Postgres and changes no old rows.

Resolve an endpoint at its ordinal when the key still matches. Otherwise accept
only a unique key match. Missing or ambiguous endpoints remain stored but are
not painted or copied. Offsets must be in bounds and never split a surrogate.
Renderers map characters to their source positions, never proportional guesses.

Adding joins overlapping ranges. Removing subtracts only the selection, leaving
zero, one or two fragments of each affected range. The separate Delete action
in the saved-highlight list removes the whole row. Surviving fragments retain
the original label and creation time; merged labels are retained in reading order.
Markdown copying uses each saved substring, not its surrounding sentences.

## Persistence owner

The authenticated document bookmarks collection accepts PATCH with the expected
highlight snapshot and replacement highlights. Every bookmark writer acquires
the same per-document transaction lock, including create, rename and deletion.
The transaction compares the expected snapshot, enforces the total saved-mark
limit, and writes all fragments together. A stale snapshot returns 409 without
changing anything. Any failed insertion rolls back the entire edit.

The client keeps bookmarks and highlights in one TanStack Query entry. Mutations
share a mutation key so all mounted controls know when a save is pending. The
selection stays available when an action cannot yet be accepted. Rollback and
refetch reconcile a failure; there is no annotation polling or playback seek.

## Swift parity

Swift uses the same half-open UTF-16 selection semantics, referring to displayed
`pageText` when it differs from spoken text. Optional Codable endpoint offsets
preserve older stored and CloudKit payloads without a SwiftData model migration.
Each edit loads fresh bookmark state in an isolated context and saves once.
Replaced IDs receive deletion tombstones and fragments receive new IDs, keeping
offline edits from resurrecting the original passage. Names and creation dates
survive splits. PDF and EPUB map exact displayed characters; flowing readers use
native selectable text, shared between the scroll surface and spread columns.
