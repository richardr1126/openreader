# PDF Layout

How the worker turns a PDF into the blocks that the reader shows and narration
reads aloud, how a parsed layout is stored, reused and replaced, and how the
reader draws word boxes on top of it. Readiness of the parse is owned by
`READER_BOOTSTRAP.md`; plans, audio and caching by `PLAYBACK_ARCHITECTURE.md`.

## Parsing

A parser version names the layout model and the pdf.js text extractor
together. `PDF_PARSER_VERSIONS` in
`packages/compute-worker/src/operations/contracts.ts` lists them newest first;
the first is the current version, and the only one a parse ever writes. A
version addresses the stored artifact and the parse checkpoints, so it never
reads another version's output. Add a new version at the front whenever a
parser change alters the blocks a stored PDF would get, and keep the older
ones listed while readers may still be pinned to them.

Each page combines two sources: the layout model's regions and pdf.js text
items. `mergeTextWithRegions`
(`packages/compute-worker/src/inference/pdf/document-layout.ts`) gives every
text item to one region:

- Text-like regions (paragraph, title, caption, footnote and so on) get
  first pick. A caption or a paragraph that overlaps a graphic therefore stays
  in its own block.
- Text that is left inside a table, chart, image or seal goes to that graphic
  block, which keeps its kind (#243). The PDF block-kind skip settings decide
  whether it is read aloud.
- Where regions overlap, the higher-scoring region wins, then the smaller one.
- Text inside no region is dropped. A graphic with no text stays as an empty
  block, so the overlay can still show it.
- Rotated text, such as a sideways chart axis title, is not extracted.

Within a region, the parser groups runs by their PDF baseline and overlapping
line bands before ordering each line left to right. Font ascent and raised or
lowered inline math can shift a box's top without changing its reading line.

`stitchCrossPageBlocks` (`stitch.ts`) joins a sentence that runs across a page
break. It stops at a hard boundary and at a graphic block that has text, since
moving the next page's opening text in front of a table would change the spoken
order. Empty image regions do not stop it.

Pages are parsed in batches with checkpoints. A redelivered job resumes from
saved batches for the same source bytes and parser version.

## Stored layout and its revision

The parsed artifact lives at one key per document and parser version. The
first write is conditional on the key being absent. A layout redo (part of
Clear document cache) overwrites it conditionally on the stored ETag. Every
parse sets the `narration-revision` object metadata to its operation ID, so a
new version's layout never shares plan or audio identity with an older one.
Only layouts written before that have no revision.

The revision is part of plan identity (#247, #250):

- The app's settings hash appends it, and the plan request names it, so the
  worker plans from exactly that layout. The worker refuses a held plan or a
  layout body from another revision with `409 PLAN_LAYOUT_CHANGED`.
- A first layout keeps the plan identity it had before revisions existed. A
  test pins this so a deploy replans nothing.
- Plan derivation checks the revision again after reading the layout. If a
  redo lands in between, it retries rather than storing the new text under the
  old identity.
- A held plan whose file is missing is rebuilt only if the current layout
  still matches it.
- Old plans stay in place for open sessions and audiobooks. Audio is keyed by
  its text, so passages the redo did not change reuse their cached audio.

## Per-reader layout pin

Each reader keeps the parser version it first opened a PDF with, so a parser
release never changes its narration or highlights on its own. The pin lives in
the reader's document settings as `pdfLayout: { parserVersion,
dismissedParserVersion }`. `src/lib/server/pdf-parse/layout-pin.ts` is its only
writer, and the settings route keeps it when it saves a client snapshot.
`updateDocumentSettingsRow` (`src/lib/server/documents/settings-row.ts`) is the
one writer of that row: a compare-and-swap on a strictly increasing
`updatedAt`, so the client's settings and the pin never overwrite each other.

- **First open:** the reader is pinned to the layout it is served. When two
  requests race, the one that loses serves the winner's layout.
- **Missing pinned layout:** the reader is moved to the newest stored version.
- **Update** (the reader's "Improved page layout available" notice) clears the
  book's cache and pins the current version, which is parsed on the restart
  if it is not stored yet. It never re-parses a stored layout.
- **Not now** records the current version as dismissed, so it is offered again
  only when a later version ships.
- **Redo layout** (Clear document cache) pins the current version and forces a
  fresh parse, which replaces the shared layout for every reader on it.

`/v1/pdf-layout/resolve` takes the pinned `parserVersion`. It reports an
operation only when the artifact is absent or is the current version, because
an older version is never parsed again.

A tab opened before the layout changed still holds the earlier plan. Its
audiobook lookup reports `PLAN_LAYOUT_CHANGED` instead of Idle. An audiobook
request stores the settings hash its plan was confirmed under, so deleting it
removes the file built from that plan even after the layout changes.

## Missing artifacts

Orphan cleanup or expiry can remove an artifact while the operation that
produced it still says it succeeded. A succeeded operation whose artifact is
confirmed missing no longer describes the document (#245):

- resolve does not report it;
- the next job request replaces it instead of reusing it, through
  `enqueueOrReuse(request, { replaceOpId })`, and concurrent requests share the
  replacement;
- a storage error counts as present, because only a confirmed absence may
  replace an operation.

The route reads the operation before the artifact, since an operation only
succeeds after its artifact is published. The same rule covers preview and
DOCX conversion operations whose output metadata is missing or invalid.

## What is read aloud

The skip list comes from the book's own setting, else the user's saved
preference, else the default for when the PDF was added
(`src/lib/server/tts/document-skip-kinds.ts`). It is resolved on the server, so
background generation does not depend on the client.

- PDFs added from `PDF_TABLE_TEXT_ADDED_AT_MS` (when #243 merged) skip tables
  and charts, as well as headers, footers and footnotes.
- PDFs added earlier keep the older list, without tables and charts, because
  their plans and cached audio were built without that text. The default is
  picked from `documents.created_at`, so it needed no migration.

## Word boxes

pdf.js lays each text-layer run out in a stand-in font and stretches it to the
run's width, so only the ends of each run are exact.
`src/lib/client/pdf/glyph-edges.ts` reads the page's glyph advances from its
operator list, following pdf.js's canvas `showText` arithmetic, and pairs them
with the text-content runs (#244). A word box takes its left and right edges
from those glyphs, and its top and bottom from the text layer.

A run that cannot be paired (rotated, right-to-left, or text that does not
match its glyphs) keeps its text-layer box. Edges load in the background once
per page, when its text layer renders, and are cached apart from the page
render. Measured against the ink, the worse edge of a word improved from about
1 pt to about 0.4 pt at the median, in both Chromium and WebKit.
