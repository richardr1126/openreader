# Playback and Derived Media Architecture

The shared architecture for TTS playback and adjacent derived-media work
across the web reader, browser extension, independent Public API clients,
the Next.js control plane and the compute worker. Hosted, self-hosted and
Desktop installations use these same boundaries. The independent client
contract is in `PUBLIC_API.md`, the web reader's open sequence in
`READER_BOOTSTRAP.md`, per-reader and
voice settings in `READER_SETTINGS.md`, and compute and provider limits in
`COMPUTE_LIMITS.md`.

---

## Core Rules

Classify playback state by `durability x write-frequency`. Reserve CAS for the
low-frequency worker-owned session record and operation state; hot client state
must remain contention-free.

| State | Home | Write model |
|---|---|---|
| Playback plan | S3, immutable object under `tts_playback_plan_v1/<documentId>/` | write once |
| Segment audio | S3, content-addressed MP3, FLAC, WAV or Ogg/Opus under `tts_playback_segments_audio_v1/` | idempotent put |
| Segment duration/alignment/status | S3, one sidecar per plan ordinal | put to unique key |
| Session record | JetStream KV, `tts_playback.session.*` | retrying CAS for patches and generation ownership |
| Cursor/playhead | JetStream KV, `tts_playback.cursor.*` | expiry-tagged plain `put`, last-write-wins within one session generation |
| Playback activity | JetStream KV, `tts_playback.activity.*` | expiry-tagged plain `put`, latest user intent wins |
| Job queue | JetStream stream, `compute_jobs` subjects | small durable work messages |
| Operation index/state | JetStream KV, `op_index.*` / `op_state.*` | CAS only for op claiming/state machine |
| SSE events | JetStream stream, `compute_events` subjects | replayable operation snapshots |
| Large manifests/artifacts | S3/object storage | write once or idempotent put |

The important invariant is that hot cursor updates never rewrite the worker-owned
session record. Cursor writes happen on their own KV key, so a per-second browser
heartbeat, audio-range re-anchor, and worker status update cannot collide on one
revision. Session patches use bounded retrying CAS so a superseded generation
run cannot overwrite its successor after an ownership check. Initial requests
for a reused canonical session are also installed conditionally, ordered by the
control plane's session expiry, so delayed requests cannot restore an older run.
Cursor and activity records carry that same expiry; reads ignore a late record
write when its session generation no longer matches the canonical record.

Classify API ownership by `request duration x compute/memory/streaming cost`.
Next.js routes run under Vercel's request-duration model and should own
authentication, scope resolution, quota/rate checks, database metadata,
presigned URL issuance, short worker job creation/resolution, and short JSON
snapshots. The Railway compute worker should own any work that can stream for
minutes, wait on provider/model generation, transcode, render, parse, convert,
package archives, or scan large object sets.

The worker should not become a SQL application server. SQL remains the Next.js
control-plane database for users, auth, document metadata, folders, admin UI,
quotas, rate/concurrency ledgers, and account records. Worker-owned jobs should
persist job identity, operation state, session state, and progress in
NATS/JetStream, and persist large inputs/outputs/manifests in object storage.
Job messages should carry canonical scope, object keys, settings hashes,
operation ids, and small options; they should not carry large blobs, provider
credentials, or require the worker to query app tables. At execution time, the
worker obtains one provider configuration from the app-owned authenticated
credential broker, keeps it in memory for the generation job, and never reads
`admin_providers` directly.

---

## Components

```
[Reader / extension / API client] --HTTP--> [Next.js] --HTTP--> [Compute worker]
  media clock and navigation                auth/control       Fastify
  timeline projection                       signed URLs        JetStream + S3
                  |                                               ^
                  +-------- signed audio and operation SSE ------+
```

The Next.js app is not the durable media worker. It remains the authenticated
control plane for browser-owned requests: it validates users, resolves document
and storage scope, applies quota/rate policy, mints signed worker/public object
URLs, creates or resolves worker jobs, and returns short snapshots. The client
opens operation SSE directly on the worker after obtaining a scoped ticket.
[Direct worker operation events](OPERATION_EVENT_STREAMS.md) defines reconnects.

The compute worker owns durable playback state, artifact layout, generation and
stream construction, and every long-running derived-media job: audiobook
packaging and transcoding, document preview rendering, DOCX conversion, account
export packaging and derived-artifact deletion. Next keeps only
resolve/create/download control-plane routes for them. A worker job keeps its
queue, progress and state in NATS/JetStream and its files in object storage; the
worker never reads or writes SQL ownership tables.

The worker is the authority for the durable plan and absolute ordinals. The
client owns only reader-surface rendering, stable navigation anchors, and
visible-range projection. Plan application, ordinal selection, rendered-surface
commit, and initial highlighting form one startup boundary for PDF, EPUB, and
HTML. Playback start never branches across CFI, viewport locator, text, segment
key, or current index; it requires one selected worker-plan ordinal.

New EPUB and Markdown plans can additionally store speech-only ruby omission ranges in the
segment's own UTF-16 text coordinates. Ruby selection precedes optional citation
and bracket filtering, and their maps compose back to the displayed text.
Already-persisted plans remain immutable, including plans generated before
ruby support; do not change the plan signature or settings hash merely to add
this metadata. Existing ordinal-addressed audio must remain tied to its plan.
An explicit per-document cache clear can rebuild an older plan.
Markdown supports an allowlisted, balanced inline ruby AST transform, not
arbitrary raw HTML. Web article imports serialize only Ruby tags and inert
text; no arbitrary attributes enter the Markdown renderer. Plain text and PDF
layout extraction do not infer annotations without semantic markup.

### Next API Surface

Next route ownership:

- Auth, account, admin, user-state, document metadata, folders, runtime config,
  and TTS provider metadata are ordinary short JSON routes.
- Document upload, download and preview bytes use the configured browser object
  transport (`S3_BROWSER_TRANSPORT`: presigned URLs against
  `S3_PUBLIC_ENDPOINT`, or the self-hosted proxy). There are no fallback byte
  proxies, which would buffer bodies inside Vercel functions.
- Browser upload progress comes from the direct object-storage transfer itself;
  worker-owned DOCX conversion progress comes from the direct
  worker operation stream. These phases feed one client upload lifecycle rather than
  polling or component-local progress reconstructions.
- PDF parse and TTS playback generation are worker-owned jobs. Next creates or
  resolves deterministic jobs, returns short snapshots, and signs operation
  tickets for a bounded, reconnectable direct worker stream. The parsed PDF reaches the reader
  inside the bootstrap payload.
- The web reader, connected extensions and independent clients start playback
  and use cursor, timeline and event tickets through document-scoped v1 routes.
  Independent clients prepare the same canonical plan using
  `POST /api/v1/documents/{id}/playback/prepare`. Session start
  submits a canonical plan ID, signature and ordinal; the server resolves the
  saved speech configuration and verifies the plan. The timeline is also the
  seek grid. Page bootstrap remains a private UI composition.
- Live playback audio uses the signed worker URL directly (boundary 3).
  Audiobook downloads use worker-owned export artifacts with same-origin
  authorization and object-storage presigning.
- Scheduled tasks are leased by the Next scheduler (`src/lib/server/tasks`,
  ticked by the Vercel cron at `/api/admin/tasks/tick`). SQL-only pruning
  (`prune-compute-limits`, `prune-api-records`) runs there; every storage task
  (`delete-users`, `expire-anonymous-users`, `reap-orphaned-blobs`,
  `cleanup-temp-uploads`, `retry-storage-cleanups`, `repair-storage-usage`) is
  a worker `maintenance` operation that reaches SQL only through the boundary-4
  maintenance broker.

---

## Durable State

### Session and Cursor KV

`createTtsPlaybackKvStore` (`packages/compute-worker/src/playback/storage.ts`)
keeps three keys for a session:

- `tts_playback.session.<hash(sessionId)>`: worker-owned session metadata such as
  status, settings, plan key, generation start, expiry, and last error.
- `tts_playback.cursor.<hash(sessionId)>`: hot playhead state,
  `cursorOrdinal` and `cursorUpdatedAt`.
- `tts_playback.activity.<hash(sessionId)>`: client-owned `playbackActive`
  intent.

`getSession` reads the session record and overlays the cursor and activity keys
that match its incarnation before returning the row. `putSession` initializes both keys. `patchSession` strips cursor fields
out of record patches and writes them to the cursor key; a cursor-only patch does
not rewrite the session record. Record patches are a bounded retrying CAS
(`kv.update` with the read revision). `updateCursor` is a single plain `put` to the
cursor key.

### Plan

The playback plan is immutable and stored in S3. It provides the ordered segment
list, ordinals, text, locators, and segment keys used by generation, streaming,
timeline, highlighting, and sidebar readers. A worker-plan ordinal is the only
valid playback-start identity. Reader locators/CFIs can help the UI navigate and
map visible DOM ranges, but they must not be competing playback-start inputs once
the canonical plan exists.

Every reader waits behind the shared bootstrap gate until the matching plan
has been produced, validated and adopted (`READER_BOOTSTRAP.md`); a PDF plan is
built from its parsed layout on the server. A plan change swaps into the mounted
renderer.

Client text extraction may establish rendered anchors and highlighting maps,
but it may never synthesize playback segments or substitute for a missing,
failed, stale, or malformed plan. A valid zero-segment plan is authoritative
and reveals the document with playback unavailable; it is not treated as an
incomplete operation. Queued plan operations take part in worker stale-operation
reconciliation, so a lost queue delivery becomes an explicit failure instead of
an endless active snapshot.

The splitter prefers sentence endings, then semicolons/colons and nearby
clause punctuation (commas and em dashes), before falling back to a word
boundary. Existing immutable plans and their audio keys stay unchanged.
An absent plan with surviving ordinal-addressed narration is not rebuilt
under new segmentation rules: the worker looks for sidecars matching this
plan's effective settings or a variant that cannot safely be ruled out,
rechecks the plan for concurrent publication, and only then fails with
`PLAN_CACHE_MISSING`. A document-only cache clear is an explicit user
action; it is not triggered automatically on upgrade.

A normalized plan does not imply a current segment. `currentSegment` remains
null until a plan ordinal is explicitly selected. For a readable surface,
reader readiness then requires the selected ordinal to commit to the current
surface:

- EPUB commits a stable rendered spine anchor and visible text maps before it
  selects and paints the segment range.
- PDF commits the current PDF.js canvas and text layer, maps the exact selected
  segment through stable worker-to-PDF.js text-item identity, and paints that
  range. Block geometry alone is not a readable-surface commit. The replacement
  lifecycle is specified in `READER_BOOTSTRAP.md`.
- HTML commits the rendered block tree and maps the selected segment into that
  tree.

A committed non-text EPUB surface is explicit: it pauses playback and clears the
selected ordinal and highlight. It is not forced through a text-segment mapper,
is not persisted as though it owned a plan segment, and is not confused with an
empty worker plan.

When highlighting is enabled, the initial highlight is part of that surface
commit. A mapping or paint failure enters the shared render-error state. It does
not reveal an unhighlighted reader, select segment zero implicitly, start a
timer retry loop, or use a second renderer-specific highlighting mechanism.

Segment and word visibility are independent presentation preferences. A word-only
reader still resolves the selected segment's source range and word mapping as
part of the surface commit, while omitting the segment background. EPUB keeps
separate paint layers, PDF prepares its token window without requiring a segment
overlay, and flowing text retains an unpainted region for word mapping and follow.
Changing either preference does not alter audio timestamps, plan identity, or
cached audio.

### Segment Audio

Oversized narration sentences prefer sentence endings, then semicolons and
colons, then commas and em dashes, before falling back to word boundaries.
The parser looks before the selected target and within its existing bounded
overflow window. Previously persisted plans and audio remain paired by ordinal;
clearing a document's cache rebuilds its plan using the current segmenter.
If a persisted plan is missing but its cached narration survives, the worker
refuses to rebuild that plan under the old identity until the document cache
is cleared; it must not attach cached audio to a different passage. The check
matches stored voice variants against the requested segmentation signature, not
the presence of an outline (which can be published before the plan). The
reader exposes the existing document Storage controls on this terminal error.
Cache deletion remains an explicit user-selected reset of the entire document's
generated cache, not a conditional repair command attached to a failed plan.
If another reader has recovered the plan, reloading is sufficient.
App plan reads are cached within an operation/session incarnation so a cache
clear can rebuild an object key without reusing the previous segment grid.

Segment audio is content-addressed by text plus voice/model/settings/language and
segmentation inputs. The deterministic key is the source of deduplication. If two
workers synthesize the same segment concurrently, they write the same bytes to the
same key; that is wasteful but correct.

Playback language is resolved by reader bootstrap: an explicit document setting
wins, then a single-language Kokoro voice, then the document's imported/detected
language, then English. Metadata-only English regional tags collapse to `en` to
preserve existing plan and audio identities; voice-derived and explicit tags keep
their existing behavior. Correcting non-English fallback changes the language in
the cache scope, so previously generated wrong-language audio is not reused.
The client adopts bootstrap's effective language for playback and export; voice
previews use the same precedence with their draft voice. PDFs without language
metadata sample at most 60k characters of the worker's existing parsed text at
bootstrap and persist a successful detection with the normal opened-at update.

Voice compatibility warnings compare against the explicit document setting or,
in Auto, its detected language. They do not use the voice-inferred playback
language as evidence of the document's language. Unknown document language
produces no mismatch warning; unsupported Kokoro languages direct the reader to
another model, while supported languages with a mismatched voice direct them to
a voice in the document's language.
The local Kokoro warning uses its narrower published voice catalogue rather
than assuming every language in the full Kokoro catalogue is available locally.

The default audio path normalizes to a single **CBR** MP3 profile before storage —
`normalizeToMp3` re-encodes every segment to `STREAM_AUDIO_PROFILE` (44.1 kHz mono,
128 kbps CBR, Xing header stripped) in `packages/tts/src/audio-format.ts`, which is
what makes the whole-document stream byte↔time linear and seekable.

The reader can instead request FLAC, WAV, or Ogg/Opus when both its browser
and the worker's actual FFmpeg support the format. Keep one stored copy in
the chosen format and preserve matching provider bytes when valid. The
format participates in cache identity without changing existing MP3 keys.
Standalone WAV and Opus clips are played separately so clip trim is retained;
FLAC is packet-copied to fragmented MP4 without storing a second rendition.
All formats use the same seek timeline. Failed slots use compatible silence;
the worker bounds in-request FLAC remux and FLAC/Opus silence rendering.
Extension clients using progressive delivery continue to request MP3.

Playback stores generated stream audio in its own content-addressed prefix,
independent of every pre-v5 prefix (only `runV4Decommission` knows those):

`tts_playback_segments_audio_v1/[ns/<ns>/]users/<userId>/docs/<documentId>/<version>/<settingsHash>/<audioContentHash>.<extension>`

This sits beside the sidecar prefix rather than inside it on purpose: audio is
keyed by content (`settingsHash + audioContentHash`) for cross-ordinal/session
dedup, while sidecars are keyed per ordinal. The audio content hash is a worker
implementation detail, not a playback cursor/start identity and not a persisted
sidecar or client row field. The playback plan, audio, and sidecar prefixes are
v5-owned derived artifacts and are cleared together on clear-cache so a stale or
malformed immutable plan cannot survive while regenerated audio uses a new view
of the document.

### Segment Sidecars

The old mutable aggregate index and KV claim store are gone. Each segment writes
one sidecar object:

`tts_playback_segments_v1/users/<userHash>/docs/<documentId>/<version>/<settingsHash>/segments/<ordinal>.json`

The sidecar stores duration, alignment, audio key, status, updated time, and the
segment identity fields. It is keyed by plan ordinal, not segment id, so readers
can address it directly from the plan without recomputing audio hashes or listing
S3. Because each ordinal has its own object, there is no read-merge-write race.

Completed sidecars are treated as immutable and cached by the worker process.
Missing or non-completed sidecars are re-read so new generation progress from this
or another worker is discovered.

---

## Worker Flows

### Create/Start Playback Target

1. The client ensures the canonical worker plan is loaded.
2. The client maps the selected/highlighted UI state to exactly one worker-plan
   ordinal from that plan.
3. The client asks the Next proxy to prepare a playback session with that ordinal.
4. The compute worker validates the ordinal against the immutable plan, writes an
   inactive session record, and returns its instance identity without queuing generation.
5. After the browser accepts the response, it activates that exact session instance
   by writing the cursor and active playback intent.
6. Activation queues a JetStream operation and uses the ordinal as
   `generationStartOrdinal`.
7. The generation job patches non-cursor session fields such as status and
   generation start through `patchSession`.

There is no alternate playback-start path through EPUB CFI, viewport locator,
segment text, segment key, or page-start anchor. If the client cannot map the
requested start to a worker-plan ordinal, it must not start audio. It must first
load/fix the plan-backed mapping, then create the playback session from that
ordinal.

### Generate Segments

For each planned segment:

1. Build the deterministic content-addressed audio key.
2. Read the per-ordinal sidecar.
3. Check `objectExists(audioKey)` as the durable source of "audio already exists".
4. If audio exists, rebuild or self-heal the sidecar when duration/alignment is
   missing, using the stored audio when available.
5. If a terminal error sidecar exists and no audio exists, leave the gap instead
   of repeatedly hammering the provider.
6. Otherwise synthesize, write audio and its exact duration, and publish the
   completed sidecar immediately so playback is never gated by alignment.
7. Enqueue that segment into one ordered alignment lane. The lane starts exact
   Whisper timing for the first playable segment while synthesis continues for
   the remaining ahead window; it never runs more than one alignment at once.
   English language tags use the smaller timestamped Whisper tiny English model;
   other and unknown languages use the multilingual timestamped base model.
   Each cross-attention row comes from the decoder step that predicts the next
   token, so a DTW jump marks where a token ends. A word starts where the
   previous token ended (#244); the functions in `whisper/timestamps.ts` say
   "end" to keep that convention visible. Stored alignments keep the timings
   they were made with; there is no re-alignment migration.
8. Replace the provisional sidecar timing with exact alignment and emit another
   progress snapshot. A paused, superseded, or cache-cleared generation run
   stops both further synthesis and timing backfills at the same ownership
   boundary. An alignment that was already running when the run paused or was
   superseded is still saved, since it describes audio that is already cached.
   A cleared cache discards it.

There are no segment claims and no completed-claim stale takeover path. Object
storage is the correctness boundary.

### Stream Audio and Layout

The unwindowed timeline remains a whole-document grid. The audio byte
stream is a session-relative suffix whose byte/time zero is the session's
`generationStartOrdinal` (or an explicitly validated `fromOrdinal` when a
backward seek rebases the stream). This keeps startup identical for EPUB, PDF,
and HTML: the browser plays from media time zero and never has to load a long
synthetic prefix before attempting a deep initial seek.

The client retains one stream-base time and translates between session-relative
`audio.currentTime` and whole-document UI time. A seek within the current suffix
is an ordinary media seek. A seek before the suffix rebases the same session at
the target plan ordinal; it does not introduce a reader-specific restart path.

The audio route builds the suffix CBR layout from the canonical plan plus
completed sidecars. Generated segments use exact probed duration. Missing
segments are represented by frame-aligned silence estimates, so byte-range
seeking can target ungenerated regions without cutting a segment in half.
The advertised length is a deterministic upper bound with headroom over that
estimate; the remainder after the document's real audio is silence padding.

Readiness is derived from sidecars:

- Single-ordinal reads are used by the stream wait loop.
- Timeline readers list existing sidecars for the exact
  user/document/version/settings prefix and share concurrent catalogue reads.
  They do not probe ungenerated ordinals before a deep cursor.
- Reads are batched in groups of 32.
- Completed sidecars with exact alignment are cached within an LRU-ish scope
  cache capped at 8 document/settings scopes; cache epochs invalidate cleared data.
- The default `/segments` listing returns the complete discovered cached set;
  explicit-window requests still read only their requested ordinal window.

When audio is ready before exact alignment, the timeline omits word timing for
that segment. The client starts audio without inventing a word schedule and
shows word highlighting only after SSE announces progress and the refreshed
timeline contains exact timing.

### Cursor Updates

Cursor updates are hints, not durable truth. The browser heartbeat and worker
stream re-anchors can both write the cursor key. Last write wins, which is the
right behavior for "where playback probably is now".

---

## Client State

Client playback state is split across three owners.

Playback EQ is listening-only: each field of the book override inherits the
account preference when absent (explicit false and zero are not missing).
The browser resolves the effective EQ before configuring its playback effects;
the book editor's preview and queued saves are scoped to its account/document,
not its mounted reader. A shared reader-settings writer orders EQ/presentation
and speech settings acknowledgements across remounts. EQ never changes a
synthesis request, plan identity, cache entry or audiobook export.

`TTSContext` is the app-level coordinator. It exposes playback state/actions and
owns document/config inputs that are outside the media controller:

- Playback plan request construction through the Next proxy.
- Settings mutations for voice, speed, provider, language, and PDF skip kinds.
  Voice, native speed, language, max segment length, and PDF skip kinds change
  the plan/audio identity, so each is gated by `usePlanChangeConfirm`
  (`src/components/PlanChangeConfirm.tsx`) before it re-plans. Audio player
  speed is a browser playback rate and is never gated.
  A change writes under a new `settingsHash`/`planSignature`; the previous
  plan, audio, and sidecars are kept and hit again if the user switches back.
  Only Clear document cache or document deletion removes them.
  A PDF's layout revision (the parsed artifact's `narration-revision`) is part
  of both identities: the settings hash appends it, and the request names it so
  the worker plans from that exact layout and refuses a held plan or layout
  body from another revision. Redoing the layout therefore names new passage
  records, sessions, exports, and audiobooks instead of reusing ordinals that
  belonged to the previous passages. A request without the field (an older web
  app during a deploy) has the worker read the revision from the layout itself.
  Each reader is pinned to one parser version's layout until it chooses Update
  or redoes the layout (`PDF_LAYOUT.md`).
- Segment/word highlight state and current document anchor.
- EPUB cursor-follow navigation guards.
- Non-playback interaction busy state for navigation and settings changes.

High-frequency projection is intentionally split out of that app-level context.
`TTSPlaybackProgressContext` carries the media clock and generated-track layout
only to the player, while `TTSHighlightContext` carries sentence/word projection
only to the mounted reader surface. Timer ticks and segment-ready events therefore
do not rerender reader pages, settings, export controls, or unrelated consumers.

The exposed `isProcessing` value is derived from that interaction state plus the
authoritative playback phase. The media controller does not maintain a second
processing boolean, so a stale async callback cannot disagree with the playback
lifecycle about whether audio is preparing, buffering, seeking, or playing.
Planning, ready-to-start, seeking, and buffering are processing phases only while
playback intent remains active; paused, playing, ended, failed, and idle are not.

`useTtsPlaybackModel` is the single client model for worker-plan state:

- The normalized worker playback plan.
- Canonical playback segments derived from that plan.
- Derived sentence strings and current row.
- The selected worker-plan ordinal.
- The seek layout returned by the worker.

Array indexes are derived display/navigation values only. They are not playback
identity and are not serialized into worker requests.

`useTtsPlayback` is the media controller. It owns:

- Playback phase state.
- Playback session/timeline refs.
- Playback session creation through the Next proxy.
- Audio event wiring.
- Seek and resync logic for generated and not-yet-generated regions.
- Timeline refresh and playback projection from `audio.currentTime`.
- Foreground SSE sync, cursor heartbeat, visibility resync, and projection loop.
- The in-flight playback guard and false-to-true playback driver edge.

`usePlaybackAudioElement` owns the browser media primitive: creating and reusing
the `<audio>` element (one per tab, from `page-audio.ts`), Safari/iOS gesture
unlocking, playback-rate updates, source clearing, and unmount cleanup. A
`NotAllowedError` from `play()` pauses at the same session and position instead
of entering stalled-stream recovery, since only a gesture can help. Session, seek, and recovery policy remain
in the media controller and do not leak into this browser-specific hook.

`usePlaybackSeek` owns document-time targeting, generated-buffer checks, and one
pending-seek state. Cached and not-yet-generated seeks share the same media
positioning path. Pending readiness reacts to the seek layout already refreshed
by foreground SSE; it does not run a second HTTP polling loop. Its bounded
expiry returns paused playback to ready and stops active playback with visible
failure feedback rather than leaving the client indefinitely buffering.

`usePlaybackForegroundSync` is the only client owner of worker cursor writes. It
coalesces rapid updates to the newest ordinal, retargets the operation SSE from
the cursor response, and uses the same writer for the foreground heartbeat and
explicit seeks. Activity changes share its command queue and resolve the cursor
at dispatch, so a delayed activation cannot restore an obsolete seek target.
Distinct SSE progress snapshots, keyed by operation, request one cursor-window
timeline read, which supplies both projection timing and seek-layout state. The
heartbeat only retargets the subscription; it never reads the timeline. Reads run
at a bounded four-per-second cadence with one trailing refresh, so cached-segment
bursts cannot monopolize browser JSON parsing or React delivery.

The player scrubber draws three layers from that same seek layout: the rail is
the whole document, ready bands are merged runs of generated segments, and the
fill is the heard position. A committed scrub offers a ten-second "Undo scrub"
that returns to the start of the sentence playing at touch-down through
`seekPlaybackTo`. Only native `input` events preview a scrub: the trailing
`change` after pointer-up can carry a value already snapped to a sentence
start, and treating it as input left the preview holding the playhead and a
stale commit armed for blur. OS media controls (`useMediaSession`, owned by the player)
route `seekto`/`seekforward`/`seekbackward` through the same seek path and keep
`setPositionState` in sync on whole-second, rate, duration, and play/pause
changes. None of these add a session, cursor writer, or polling loop.

The scrubber is meaningful before Play. Shared reader bootstrap resolves the
effective playback request, including an unsaved provider-default voice, and
reads that cache scope through the worker's
`POST /v1/tts-playback/segments/completed`. It returns the initial seek layout
with the plan and request. The shell adopts them together before revealing the
reader; a failed cache read reaches shared Retry. Plans can be shared across
voices, so their artifact settings hash cannot name the audio cache scope.
There is no detached plan-only client layout request. `GET` with a `sessionId`
remains the session-owned layout. While nothing plays, the media controller rests the playhead on the
selected sentence (`restingPlayheadSec`): the restored position on open, or the
sentence a page turn selects. A pause inside that sentence keeps its exact
time; `usePlaybackProjection` remains the only writer of the playback clock.
The length shows a `~` while any sentence is still a text estimate.

Loading is shown by the play control alone. Its activity ring spins throughout
preparation, buffering, seeking, and browser loading, respecting reduced motion.
The ring does not claim a percentage: generated audio readiness cannot measure
the remaining browser or network wait. The "ahead" chip separately measures
ready listening time. Previous/next keep
their icons and stay enabled during preparation and buffering: a skip
is a superseding seek, so it retargets generation instead of waiting behind it.
The time label stays visible; loading status moves to the right-hand chip.

Startup retains the visible grid and waits for the latest selected ordinal and
in-segment offset, rechecking after asynchronous reads. Browser media positioning
waits for metadata, accepted time, and playable data before completing. One
abort owner cancels superseded positioning; old clock/end events cannot complete
a pending seek. Idle scrubbing only selects, without starting generation.
Recovery also expires when no ready target appears, rather than waiting forever.

Startup and active seeks share one readiness deadline
(`createPlaybackReadinessDeadline`). It fails after 60 seconds without
progress, and only newly playable ordinals inside the target's 64-slot cursor
window count as progress. A target also has a hard 120-second cap
(`PLAYBACK_PROGRESS_TIMEOUT_MS`), so repeated or unrelated snapshots cannot
extend it. Once the runway is ready, browser positioning has its own 30-second
deadline. A retarget starts a fresh wait. A fetch `TimeoutError` is a failure
that settles loading and allows retry, never a user cancellation, even though
its message says "aborted". These bounds came from production walkthroughs:
slow providers took about 58 seconds to ready an uncached target, past an
earlier fixed 60-second seek timer.

Text-only duration estimates use a fixed per-character rate for the native
speed. Calibrating that rate from completed audio is deliberately deferred:
the worker sizes the frame-quantized silence it emits for skipped or
never-generated slots from the same rate, and the grid must match it exactly to
keep highlighting in sync. Changing the estimate therefore needs one
calibrated rate frozen per stream request and shared with the grid.

Full teardown has one entrypoint: `abortAudio` invalidates the active run,
aborts session creation, stops recovery/foreground work, and resets the session
and projection. That reset is idempotent so unmount and replacement races are
safe. Pausing intentionally does not use full teardown: it preserves the active
session and cached stream so resume does not create a new playback timeline.

For EPUB specifically, the client owns only reader rendering/navigation concerns:

- `TTSContext` owns synchronous follow intent. The rendition controller reads
  that same ref, rather than a layout-effect copy of React state, so an explicit
  return cannot be discarded before React commits. A browse command can still
  cancel unresolved automatic follow navigation.
- It builds rendered text maps for the visible page.
- It records a stable spine anchor for visible highlight mapping and CFI
  navigation.
- It maps the current worker-plan segment to visible ranges; it does not
  materialize client-owned playback segments.
- It paints those ranges with the shared non-mutating DOM Range painter. EPUB.js
  CFI annotations are not a secondary highlighting path.
- It does not use CFI, viewport locator, page-start anchor, text, segment key, or
  array index as playback-start identity.

## Live Generation

A live session is prepared inactive and enqueues nothing. The browser activates
that exact session incarnation only after accepting the preparation response,
so an abandoned request stays inert and a delayed start or pause from a replaced
incarnation is rejected. Cursor and activity sidecars belong to the incarnation,
not to the session's rolling expiry.

Live activity is client-owned KV state, separate from the session record and the
cursor. Pause, teardown, natural end and failure publish inactive intent; resume
publishes active intent. Each canonical session records its current generation
run id. Live jobs watch the generation and activity keys: pause, a superseding
seek and a cache clear abort the in-flight provider request through the run's
`AbortSignal`, and a superseded run exits at its next segment boundary without
marking the newer run failed. An expected pause or supersession abort counts as
successful cancellation; only genuine errors from the current run fail it. A
successor run of the same session may take over the old run's generation leases
at once, while unrelated sessions still deduplicate work.

The ahead window is 48 ordinals (`DEFAULT_TTS_PLAYBACK_AHEAD_WINDOW`), refilled
once a quarter of it has been played (`session-controller.ts`). Runs publish the
ordinal window they satisfied, so cursor heartbeats do not enqueue while the
remaining window is above that mark, and cursor and seek races collapse onto one
deterministic operation key whose identity includes the predecessor run. A
bounded run publishes its satisfied boundary as soon as synthesis settles rather
than waiting for its alignment lane.

Only the projected client heartbeat and the start ordinal of an explicit range
seek drive generation. Audio HTTP delivery does not: browser prefetch can run
far ahead of the playhead, so a response blocked at the generation frontier
waits for the real cursor.

A cursor move supersedes a running window only when the run no longer serves
it (`playbackRunServesCursor`): the segment after the run's
`completedThroughOrdinal` is the one in flight, so a forward seek past that
frontier, or a backward jump of more than one window, supersedes it, while a
short skip inside the window, a run already at `cursor + aheadWindow`, and a run
that has completed nothing yet are kept. A stream reopened at a new position
applies the same rule, so the stream a seek opens does not supersede the run
that seek just started. A model call already running on the provider still
finishes there.

Synthesis runs a bounded, ordered pipeline of three
(`TTS_SYNTHESIS_PIPELINE_DEPTH`), never more than the provider's `maxConcurrent`,
which stays the only upstream limit. Alignment is one ordered lane with the
listener's earliest segment first, and one Whisper inference per process. Cold
Whisper downloads publish bounded progress (8 MiB or one second) that updates
only the word-timing toast; audio plays without word highlighting meanwhile.

Startup readiness is contiguous playable listening time (10 seconds,
`PLAYBACK_START_BUFFER_WALL_MS`), not a segment count. A sentence the provider
fails to synthesize has a terminal error sidecar; the stream pads its estimated
slot with silence, the listing reports it in `erroredOrdinals`, and the grid
marks it `audioState: 'error'`. `isPlaybackSlotPlayable` counts that slot as
playable silence for start buffers, deadlines, recovery, pending seeks and end
detection, so seeking onto it proceeds. A run fails only when its requested
segment failed and nothing at or after it completed.

## Read Model and Recovery

Readiness follows the operation's SSE snapshots only. A fresh SSE subscription
replays the latest event for its subject before following new ones, and
cursor-based reconnects keep sequence replay. The cursor heartbeat returns the
current operation and only retargets the subscription; it never reads the
timeline. The snapshot dedupe key includes the operation id, so a refill run's
first snapshot always triggers a read.

Reads come in two profiles feeding one canonical grid. A bounded cursor window
(`[cursor, cursor + 64)`) carries audio readiness and exact alignment; a client
that holds the grid sends `rows=window`, receives only those rows
(`readWindow.rowsOnly`) and overlays them with `mergePlaybackGrid`. The
whole-document overview runs when media reports `playing`, when an operation
succeeds, and when a snapshot completes audio outside the window. Completed audio
and exact timing are monotonic within a run and cache epoch, so a late overview
cannot erase newer window data. Timeline reads are scoped to their run, and a
reset aborts old requests. The web route keeps a few parsed plan artifacts in
memory per instance, since plan keys are immutable.

A seek reuses the current media source only when the browser has downloaded the
target and it lies inside the contiguous generated extent recorded when that
source opened. A seek into uncached audio updates worker intent and waits for
the SSE seek layout to prove a start buffer, then reopens the same canonical
stream at the target ordinal rather than pointing the media element at
not-yet-generated bytes. Direct and `fromOrdinal` starts do no duration scan.

The audio response uses byte-mode backpressure with a 64 KiB high-water mark,
and nonzero ranges read their prefix in batches of 32. Content-Length is the
plan estimate at a slow worst-case speaking rate, so real audio is never cut
off; the client ends at the last generated segment's exact end rather than
playing the padding.

Stalled-stream recovery (`src/lib/client/tts/playback-recovery.ts`) watches the
media clock. After five seconds without progress it reconnects only when the
SSE read model proves 20 seconds of playable runway
(`PLAYBACK_RECOVERY_BUFFER_WALL_MS`), reopening the same session at the current
ordinal. Two unsuccessful reconnects, or 60 seconds with no ready target, pause
with Retry. A terminal generation state detaches the failed source at once
instead of reconnecting it.

Clear document cache waits for physical cleanup before reporting success, with a
45-second app-to-worker deadline and a 60-second browser deadline. A timeout
reports uncertain completion and never retries destructive cleanup on its own.
Cleanup filters by document, version and settings before reading session
ownership, so clearing one document never invalidates another document's jobs.

## Audiobook Export

Whole-document generation reuses the per-segment playback path and the same
segment cache, under its own deterministic export session. Runs publish to
`jobs.tts_playback_document` under the `tts_playback_document` compute action,
so a long export queues behind other exports on any replica and each run leaves
one provider request for interactive playback. Document runs ignore the live
session expiry and end only when finished, stopped or superseded. Every start
or resume carries a fresh `generationRunId`, and stop
(`POST /v1/tts-playback/sessions/:sessionId/cancel`) is conditional on the run
the request observed, so a stop racing a resume never cancels the replacement.
Cached audio is kept.

Provider-capacity waits do not consume segment attempts, timeouts are
retryable, transient failures back off, and document runs allow at least 120
seconds per segment. A resumed run after a worker crash takes over leases held
by a different run of the same session. Error sidecars become one second of
silence in the artifact, and an explicit `retrySkipped` start regenerates them;
an artifact is reused only while its generated and skipped counts match the
current sidecars. A usage-limited run is reported `usage_limited` and resumable
and never assembled into a whole book. Queued work cancelled by a shutdown fails
with `COMPUTE_WORK_NOT_STARTED`.

Snapshots report generation state (`idle`, `preparing`, `queued`, `generating`,
`complete`, `stopped`, `usage_limited`, `interrupted`, `failed`) with its cause,
per-chapter progress from `POST /v1/tts-playback/exports/progress`, and artifact
state (`none`, `building`, `waiting`, `ready`, `stale`, `failed`). Progress is
keyed by cache scope and plan rather than session, so a book whose segments are
all settled is `complete` even after its session expires. Chapters are plan
locator groups shared with the M4B markers (EPUB rows use TOC labels), and a
chapter artifact needs only its own segments settled. Assembly also works when
reading filled the cache without an export session: the worker validates the
plan's scope and requires every requested sidecar to be settled, with
cache-epoch and run checks through publication.

An MP3-only export can copy compatible frames at 1×. Count the written
frames, including silence, for chapter offsets rather than assuming nominal
durations. Exports containing standalone audio decode in bounded batches to
temporary PCM, then encode once to the requested export format. Export files
are separate from stored narration.

Request intent, `advanceAudiobook` and the v1 routes are in `PUBLIC_API.md`.
`useAudiobookExport` is the one client owner of audiobook requests and their
SSE subscriptions; the export sidebar is presentation over it.

## Derived Artifacts

| Artifact | Prefix | Lifetime |
|---|---|---|
| Plan | worker plan prefix, document-keyed and shared | Until document reset |
| Segment audio | `tts_playback_segments_audio_v1/` | Until audio, document or account cleanup |
| Sidecars | `tts_playback_segments_v1/` | Same as segment audio |
| Audiobook files | `tts_playback_exports_v1/users/<userId>/docs/<documentId>/<artifactId>/` | Until explicit cleanup |
| Account export ZIPs | `account_exports_v1/` | Seven days, via the `cleanup-temp-uploads` task |

Export operation keys carry the owning storage user, so cache clears match
owner, document, version and settings from the key alone and never touch another
user's exports. Account deletion removes `tts_playback_exports_v1/users/<userId>/`
as a prefix. Signed download links last five minutes.

Deleting a document removes its ownership row only. The worker's
`reap-orphaned-blobs` maintenance task then finds sources and derived artifacts
with no owner, claims each under a lease renewed through the app's maintenance
broker, clears its parsed PDF, preview and plan artifacts
(`storage/document-derived-cleanup.ts`) and only then deletes the source blob.
A lost lease or a failure stops that document and leaves it for a later run.
Per-kind worker policy (`reusesSucceeded`, slow-job thresholds) lives in one
exhaustive registry, `WORKER_OPERATION_KIND_POLICY`.

For the MP3 playback profile, every provider response (even MP3) is
normalized to that stream profile before storage or streaming; this also
repairs malformed provider headers. Explicit standalone FLAC/WAV/Opus
storage uses the format-specific validation and assembly path described
above, not that MP3 transcode.

---

## Invariants

- CAS is limited to low-frequency session-record patches and generation ownership.
- Cursor state lives on its own KV key and is overlaid onto sessions on read.
- Cursor writes are plain `put`, last-write-wins.
- Session record patches must not rewrite cursor-only updates into the session
  record.
- Segment audio is content-addressed; sidecars point at audio and carry metadata.
- There is no mutable aggregate segment index.
- There is no KV segment claim store.
- Stream and timeline readers derive readiness from per-ordinal sidecars.
- Seek intent uses whole-document time and plan ordinals; stream byte ranges are
  relative to the active ordinal suffix and do not split segments.
- Audio streams start at a validated plan ordinal; media time is translated to
  whole-document time by one shared client stream base for every reader type.
- The browser projects UI state from `audio.currentTime`; highlights do not drive
  audio time.
- Playback start requires a canonical worker-plan ordinal.
- A loaded plan with no selected ordinal has no current segment.
- Readable-surface readiness requires the selected ordinal to commit to the
  current rendered surface; when highlighting is enabled, that commit includes
  the initial segment highlight. A committed non-text EPUB surface explicitly
  has no selected ordinal.
- PDF, EPUB, and HTML do not use timer retries or alternate renderer highlight
  mechanisms to recover a missed startup commit.
- EPUB CFI, viewport locator, page-start anchor, segment text, and segment key are
  not playback-start inputs.
- The worker validates the requested ordinal against the canonical plan and stores
  it as `generationStartOrdinal`.
- The client may use locators/CFIs only for reader navigation and visible
  highlight mapping.
