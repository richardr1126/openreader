# Playback and Derived Media Architecture

This is the current architecture for TTS playback and adjacent derived-media
work across the browser client, Next.js app on Vercel, and compute worker on the
Railway container. It reflects the cursor/session split, the move from the
mutable segment index/claim store to per-ordinal sidecars, the compute-worker API
hard cut, and the final Next/worker ownership model.

---

## Core Rules

Classify playback state by `durability x write-frequency`. Reserve CAS for the
low-frequency worker-owned session record and operation state; hot client state
must remain contention-free.

| State | Home | Write model |
|---|---|---|
| Playback plan | S3, immutable plan object | write once |
| Segment audio | S3, content-addressed CBR MP3 under `tts_playback_segments_audio_v1/` | idempotent put |
| Segment duration/alignment/status | S3, one sidecar per plan ordinal | put to unique key |
| Session record | JetStream KV, `tts_playback.session.*` | retrying CAS for patches and generation ownership |
| Cursor/playhead | JetStream KV, `tts_playback.cursor.*` | expiry-tagged plain `put`, last-write-wins within one session generation |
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
Cursor and activity sidecars carry that same expiry; reads ignore a late sidecar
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
[Browser client] --HTTP--> [Next.js API routes] --HTTP--> [Compute worker]
  <audio> element             auth + control plane      Fastify routes
  projection loop             presigned URLs            JetStream KV/streams
  scrubber/seek               bounded SSE proxies       S3 artifacts
```

The Next.js app is not the durable media worker. It remains the authenticated
control plane for browser-owned requests: it validates users, resolves document
and storage scope, applies quota/rate policy, mints signed worker/public object
URLs, creates or resolves worker jobs, and returns short snapshots. Bounded SSE
proxies are acceptable because the browser reconnects with event ids and the
worker owns the long-lived stream source.

The compute worker owns durable playback state, artifact layout, generation, and
stream construction. It also owns the target home for long-running derived media
jobs that currently still leak into Next routes: audiobook packaging/transcoding,
document preview rendering, DOCX conversion, and large account export packaging.
Those remaining Next routes should become resolve/create/download control-plane
routes, not Vercel-hosted compute routes. Moving a job to the worker means its
queue/progress/state moves to NATS/JetStream and its durable files move to object
storage; it does not mean the worker starts reading or writing SQL ownership
tables.

The worker is the authority for the durable plan and absolute ordinals. The
client owns only reader-surface rendering, stable navigation anchors, and
visible-range projection. Plan application, ordinal selection, rendered-surface
commit, and initial highlighting form one startup boundary for PDF, EPUB, and
HTML. Playback start never branches across CFI, viewport locator, text, segment
key, or current index; it requires one selected worker-plan ordinal.

### Next API Surface

Current Next route ownership is intentionally mixed only where Vercel hosting
patterns require it:

- Auth, account, admin, user-state, document metadata, folders, runtime config,
  TTS provider metadata, and rate-limit status are ordinary short JSON routes and
  stay in Next.
- Document upload/download/preview paths must use S3 presigned URLs. Do not keep
  fallback proxy routes for old browsers, local object reads, or degraded object
  storage behavior; storage is required and byte proxy fallbacks buffer request
  or object bodies inside Vercel functions.
- Browser upload progress comes from the direct object-storage transfer itself;
  worker-owned DOCX conversion progress comes from the existing authenticated
  operation SSE proxy. These phases feed one client upload lifecycle rather than
  polling or component-local progress reconstructions.
- PDF parse and TTS playback generation are worker-owned jobs. Next creates or
  resolves deterministic jobs, returns short snapshots, and proxies operation
  SSE only as a bounded reconnectable stream. Completed parsed PDF artifacts
  should be delivered through signed object URLs; same-origin parsed JSON byte
  proxying is route ownership debt to remove.
- TTS live playback audio should use the signed Railway worker URL directly.
  Same-origin Next audio byte proxy routes are route ownership debt to remove;
  normal audiobook downloads use worker-owned export artifacts plus same-origin
  control-plane authorization and object-storage presigning.
- Scheduled tasks may remain in Next while they are bounded maintenance work
  below Vercel's limit. They must not grow into parse/TTS/render/transcode/export
  jobs.

Current known ownership debt:

- None. The pre-v5 route debt (same-origin MP3 byte proxy, parsed JSON byte
  responses, blob fallback proxies) was removed by Step 17, and the export
  storage-layout and retention debt was closed by Step 20.

---

## Durable State

### Session and Cursor KV

`createTtsPlaybackKvStore` writes two keys for a session:

- `tts_playback.session.<hash(sessionId)>`: worker-owned session metadata such as
  status, settings, plan key, generation start, expiry, and last error.
- `tts_playback.cursor.<hash(sessionId)>`: hot playhead state,
  `cursorOrdinal` and `cursorUpdatedAt`.

`getSession` reads the session record and overlays the cursor key before returning
the row. `putSession` initializes both keys. `patchSession` strips cursor fields
out of record patches and writes them to the cursor key; a cursor-only patch does
not rewrite the session record. `updateCursor` is a single plain `put` to the
cursor key.

### Plan

The playback plan is immutable and stored in S3. It provides the ordered segment
list, ordinals, text, locators, and segment keys used by generation, streaming,
timeline, highlighting, and sidebar readers. A worker-plan ordinal is the only
valid playback-start identity. Reader locators/CFIs can help the UI navigate and
map visible DOM ranges, but they must not be competing playback-start inputs once
the canonical plan exists.

The browser treats that artifact as a reader-readiness dependency, not a
best-effort playback prefetch. PDF, EPUB, and HTML readers remain behind the
shared preparation gate until the matching worker plan has completed, been
strictly validated, and been applied. PDF additionally waits for its parsed
layout artifact before requesting the plan. A plan-signature change re-enters
the same blocking gate while preserving the mounted renderer underneath it.

Client text extraction may establish rendered anchors and highlighting maps,
but it may never synthesize playback segments or substitute for a missing,
failed, stale, or malformed plan. A valid zero-segment plan is authoritative
and reveals the document with playback unavailable; it is not treated as an
incomplete operation.

Plan lifecycle is scoped to the serialized request for the current document and
settings. The request identity is current during render, before any page effect
can request preparation. A result whose owner no longer matches the current
request is discarded and cannot apply its plan, selection, or lifecycle state.
Queued plan operations participate in worker stale-operation reconciliation, so
a lost queue delivery resolves to an explicit failure instead of an infinite
active snapshot.

A normalized plan does not imply a current segment. `currentSegment` remains
null until a plan ordinal is explicitly selected. For a readable surface,
reader readiness then requires the selected ordinal to commit to the current
surface:

- EPUB commits a stable rendered spine anchor and visible text maps before it
  selects and paints the segment range.
- PDF commits the current PDF.js canvas and text layer, maps the exact selected
  segment through stable worker-to-PDF.js text-item identity, and paints that
  range. Block geometry alone is not a readable-surface commit. The replacement
  lifecycle is specified in `READER_READINESS_STATE_MACHINE.md`.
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

Audio is already normalized to a single **CBR** MP3 profile before storage —
`normalizeToMp3` re-encodes every segment to `STREAM_AUDIO_PROFILE` (44.1 kHz mono,
128 kbps CBR, Xing header stripped) in `packages/tts/src/audio-format.ts`, which is
what makes the whole-document stream byte↔time linear and seekable. The encoding is
not changing.

Playback stores generated stream audio in its own content-addressed prefix. It no
longer writes the inherited `tts_segments_v2/` prefix used by the pre-refactor
system, so the v5 artifact set is self-contained and `tts_segments_v2/` can be
dropped wholesale during decommission:

`tts_playback_segments_audio_v1/[ns/<ns>/]users/<userId>/docs/<documentId>/<version>/<settingsHash>/<audioContentHash>.mp3`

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
   generation start with plain `put`.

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
8. Replace the provisional sidecar timing with exact alignment and emit another
   progress snapshot. A paused, superseded, or cache-cleared generation run
   stops both further synthesis and timing backfills at the same ownership
   boundary. An alignment that was already running when the run paused or was
   superseded is still saved, since it describes audio that is already cached.
   A cleared cache discards it.

There are no segment claims and no completed-claim stale takeover path. Object
storage is the correctness boundary.

### Stream Audio and Layout

Timeline and seek-layout responses remain whole-document grids. The audio byte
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
- Timeline and seek-layout readers list existing sidecars for the exact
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
the `<audio>` element, Safari/iOS gesture unlocking, playback-rate updates,
source clearing, and unmount cleanup. Session, seek, and recovery policy remain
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
- Stream/timeline/seek-layout readers derive readiness from per-ordinal sidecars.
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

---

## Migration Status

| Phase | Status | Notes |
|---|---|---|
| 1-6 Playback state/model cleanup | Done | Cursor/session split, sidecar-only readiness, ordinal-only playback start, client controller/model extraction, cache reset epochs, and schema/key consolidation are complete. |
| 7 Playback-owned audio prefix | Done | Generated audio now lives under `tts_playback_segments_audio_v1/`; playback no longer writes `tts_segments_v2/`. |
| 8 Legacy audiobook retirement | Done | Legacy audiobook routes/hooks/blobstore/tables/runtime reads were removed. Export now reuses worker playback generation; Step 13 moved durable export artifacts to the worker. |
| 9 v5 decommission | Done | Legacy TTS/audiobook tables and object prefixes are dropped/purged through migration/bootstrap tooling. |
| 10 Audiobook export hardening | Done | Export speed/format and authoritative `completedCount` progress were implemented. The temporary same-origin download bridge was superseded by Step 13 worker-owned artifacts. |
| 11 Idempotent playback jobs | Done | Live and export sessions are deterministic and separate; both share per-ordinal segment cache without sharing cursor/session state. |
| 12 Compute worker API hard cut | Done | Worker routes use the finalized resource/job shape with no old aliases. |
| 13 Audiobook export reconnect + worker-owned artifacts | Done | Export resolve now reconnects deterministic generation/artifact operations; speed transcode, M4B packaging, chapter metadata, artifact storage, and download serving are worker-owned. |
| 14 Worker-owned document preview jobs | Done | Preview ensure/presign now resolve/create worker preview jobs; PDF first-page rendering and EPUB cover extraction are worker-owned. Any preview fallback byte proxy is step 17 cleanup debt. |
| 15 Worker-owned DOCX conversion | Done | DOCX upload finalize resolves/creates deterministic worker conversion jobs; LibreOffice runs only in the worker, and Next registers completed PDF artifacts through a short finalize call. |
| 16 Worker-owned account export artifacts | Done | Next writes bounded manifests and returns short snapshots; the worker builds durable ZIP artifacts; Next authorizes downloads and redirects to signed storage URLs. |
| 17 Final route hard cut and dead-code removal | Done | Same-origin control-plane downloads, fallback proxy removal, parsed-snapshot-only routes, local-library namespace split, and worker-delegated storage scans are complete. |
| 18 Explicit browser object transport + dual S3 endpoints | Done | `S3_INTERNAL_ENDPOINT`/`S3_PUBLIC_ENDPOINT`/`S3_BROWSER_TRANSPORT` select one deterministic transport; `S3_ENDPOINT` remains a deprecated startup-warning alias. |
| 19 Pre-merge review cleanup | Done | Branch review fixes: batched cleanup/KV reads, shared SSE-proxy and artifact-download helpers, operation-kind reuse policy registry, shared opKey scope parsing, dead worker config removal. |
| 20 Export storage layout and retention | Done | Audiobook export artifacts are user/document-scoped, export retention runs as a worker-owned maintenance sweep with a scheduled Next trigger, and per-kind worker policy is a single registry. |
| 21 Worker-owned document derived-artifact deletion | Done | Parsed PDF, preview, and playback-plan cleanup is worker-owned and control-plane-triggered. |
| 22 EPUB plan-backed render handoff | Done | EPUB rendering now reconciles committed stable spine anchors against the applied worker plan; the client-text/setText branch and plan-clearing navigation paths are removed. |
| 23 Plan-canonical EPUB resume progress | Done (superseded) | The EPUB stable-locator progress shape was replaced by the reader-independent segment cursor (see the Step 23 supersession note). The single adapter-owned startup display command remains. |
| 24 Plan-selected surface commit | Done (superseded) | The rejected intermediate implementation remains historical context. The smaller unified bootstrap/readiness design in `READER_READINESS_STATE_MACHINE.md` superseded it and is complete across PDF, EPUB, and HTML. |

### v4.4 release-line reconciliation (2026-09-02)

The three product fixes released on `main` after this v5 branch diverged were
reviewed against the rewritten architecture rather than copied mechanically:

- PR #127's loopback-S3 fallback is superseded by the explicit
  `S3_INTERNAL_ENDPOINT` / `S3_PUBLIC_ENDPOINT` / `S3_BROWSER_TRANSPORT`
  contract. Embedded Compose selects `proxy`; public storage selects
  `presigned`, so v5 never hands a browser an internal endpoint and does not
  retain the old fallback or loopback-guessing code.
- PR #128's HTML/Markdown block-boundary behavior is preserved in the
  worker-owned planner. Shared parsing now yields one canonical source unit and
  stable `b-NNNN` locator per visible block, and HTML enables enforced source
  boundaries. Saved reading positions identify the exact segment by plan
  segment key and ordinal (see the Step 23 supersession note).
- PR #129's malformed-Xing repair is superseded by the stricter v5 stream
  invariant: every provider response, including MP3, is transcoded to the same
  headerless CBR/sample-rate/channel profile before it enters the progressive
  stream or cache. This repairs that provider output without retaining the old
  special-case detector.

The immutable v4.4 documentation snapshot and version history are retained from
`main`. The v4.4 package version is also the correct pre-v5 baseline until the
final `5.0.0` release bump.

---

## Completed Work

### 1. Require Worker-Plan Ordinal for Audio Start

Playback start is ordinal-only. The client sends `startIntent.selectedOrdinal`,
and the worker validates it against the canonical plan before storing it as
`generationStartOrdinal`. EPUB CFI, viewport locator, page-start anchor, text,
segment key, and array index are no longer playback-start inputs.

### 2. Reduce Client EPUB Planning to Highlight Mapping

The worker owns durable EPUB extraction, segmentation, locators, ordinals, and
ordinal validation. The client owns only rendered text maps, CFI/page navigation,
stable spine anchors, and visible highlight mapping. Plan/session payloads no
longer send reader coordinates or text/key hints.

### 3. Extract the Playback Controller

`useTtsPlayback` owns the media controller: phase, session and timeline refs,
playback time, stream creation, audio events, seek/resync, and the in-flight
driver. Browser audio-element lifecycle, foreground SSE/timeline synchronization,
cursor heartbeats, and playhead projection are delegated to focused hooks;
`TTSContext` remains the app-level state/actions facade.

### 4. Collapse Duplicate Client State

`useTtsPlaybackModel` is the single client holder for worker plan, canonical
segments, derived sentence strings, selected ordinal, and seek layout. Public
selection is `currentSentenceOrdinal`; playback entrypoints take ordinals.
`playbackAnchor` is only a reader viewport anchor and is not serialized into
playback session start requests.

### 5. Fix Clear Cache to be a Playback Reset Boundary

Clear cache now calls the worker `/v1/tts-playback/cache/clear` endpoint. The
worker bumps a durable cache epoch, cancels matching sessions, invalidates local
sidecar caches, and makes epoch-aware readers/writers reject stale sidecars and
late writes.

### 6. Consolidate IDs, Keys, and Schemas

Playback identity is ordinal-only across plan/grid/sidecar artifacts.
`segmentEntryId`, persisted/client-facing `segmentId`, and mirrored
`sourceSegmentIndex` are gone. Plan-operation and playback-session schemas are
separate and strict. `segmentKey` remains the canonical segmentation/content key;
`audioContentHash` is only the worker-local content-addressed audio key input.

### 7. Move Playback Audio to a Dedicated Playback-Owned Prefix

Playback generation now writes segment audio through
`buildTtsPlaybackSegmentAudioKey`:

`tts_playback_segments_audio_v1/[ns/<ns>/]users/<userId>/docs/<documentId>/<version>/<settingsHash>/<audioContentHash>.mp3`

The encoding is unchanged: generated audio still runs through `normalizeToMp3`
and `STREAM_AUDIO_PROFILE`. Existing `tts_segments_v2/` playback cache objects
were not copied; first playback after upgrade re-synthesizes into the new prefix.

### 8. Retire the Legacy Audiobook Pipeline; Download from the Worker Loop

The old audiobook implementation is retired. Export now creates a deterministic
document-extent playback session using `generationExtent: 'document'` and tracks
progress through the existing playback SSE snapshots (`completedCount` /
`plannedCount`). This was the interim bridge before Step 13. MP3 and M4B are now
served as worker-owned export artifacts; non-`1x` MP3 and M4B packaging no
longer run inside the Next audio response.

Removed runtime surface: `src/lib/client/audiobooks/`,
`src/lib/server/audiobooks/`, `src/app/api/audiobook/*`,
`src/lib/client/api/audiobooks.ts`, audiobook-specific hooks, live-schema
`audiobooks` / `audiobookChapters` tables, app/runtime reads and writes of those
tables, legacy audiobook tests, and the separate `audiobooks_v1/` runtime
storage prefix.

---

### 9. v5 Decommission: Drop Legacy TTS + Audiobook Storage

`0015_cleanup_pre_v5` drops legacy TTS/audiobook tables and deletes the retired
scheduled-task row. The recurring legacy cleanup task is gone. Bootstrap exports
idempotent `runV4Decommission(env)` for `tts_segments_v1/`, `tts_segments_v2/`,
and `audiobooks_v1/`; self-hosted startup runs it when S3 is configured, and
serverless/manual deploys can run `pnpm migrate-decommission`. The old FS->S3
migrator commands are removed.

Verified: `pnpm migrate`, `pnpm dev` startup smoke, and full unit suite.

---

### 10. Audiobook Export Hardening

The export modal exposes audiobook speed and output format. Progress is driven
by authoritative worker `completedCount` snapshots instead of seek-layout
polling. This originally used a same-origin audio bridge for download variants;
Step 13 superseded that bridge with durable worker-owned export artifacts and
download URLs.

Verified: `pnpm exec tsc --noEmit`, focused audiobook export/UI route tests, and
focused playback/worker route/storage/audio-layout tests.

---

### 11. Idempotent Playback Jobs and Shared Generation Cache

Live playback and audiobook export use separate deterministic sessions for the
same document/settings scope: `live` and `export-document`. Jobs are idempotent,
terminal jobs are replaceable, and both sessions share the per-ordinal segment
cache at `storageUserId + documentId + documentVersion + settingsHash + ordinal`.
Export starts output at ordinal `0`, runs document extent, and reports true
completed count across the plan. Sidecars carry short-lived generating leases;
fresh foreign leases are waited on and stale leases are stealable.

Verified: focused key/progress, route, and server-state tests; `pnpm exec tsc
--noEmit`; `pnpm test:unit`.

### 12. Compute Worker API Surface Hard Cut

Status: implemented. Hard cut only; do not add one-off compatibility routes,
alias routes, random-session lookups, or new legacy audiobook/PDF status APIs.

Implemented route structure:

- Keep health unchanged:
  - `GET /health/live`
  - `GET /health/ready`
- Keep generic operation observation unchanged:
  - `GET /v1/operations/:opId`
  - `GET /v1/operations/:opId/events`
- Use one resource namespace for PDF layout:
  - `POST /v1/pdf-layout/jobs` creates/reuses the deterministic layout job.
  - `POST /v1/pdf-layout/resolve` resolves current artifact + current job.
- Use one resource namespace for playback plans:
  - `POST /v1/tts-playback/plans/jobs` creates/reuses the deterministic plan
    job.
  - No playback plan resolver was added; current-plan resolution still stays in
    the Next proxy.
- Use one resource namespace for playback sessions:
  - `POST /v1/tts-playback/sessions/jobs` creates/reuses live or export
    playback generation for a deterministic session id.
  - `POST /v1/tts-playback/sessions/resolve` resolves deterministic session +
    operation + progress by canonical scope and purpose (`live` or
    `export-document`).
  - `GET /v1/tts-playback/sessions/:sessionId` reads session state.
  - `GET /v1/tts-playback/sessions/:sessionId/segments` lists completed segment
    sidecars.
  - `PUT /v1/tts-playback/sessions/:sessionId/cursor` updates live cursor.
  - `GET /v1/tts-playback/sessions/:sessionId/audio` streams MP3 bytes.

Implemented notes:

1. Renamed old worker routes to the target shape in one hard cut, updating
   OpenAPI, generated client types, Next proxy callers, docs, and tests
   together.
2. Deleted old route names in the same change. No aliases.
3. Added `POST /v1/tts-playback/sessions/resolve` only as a generic session
   resolver by canonical scope and purpose. Do not add an export-specific worker
   endpoint.
4. Kept generic operation event URLs as the single SSE primitive; domain routes
   should resolve the correct op id, not create separate event systems.
5. Added regression coverage for the complete route map so no new ad hoc worker
   endpoint lands without updating this section.

Verified: `pnpm compute:openapi:generate`, route/server-state tests, `pnpm exec
tsc --noEmit`, and `pnpm test:unit`.

---

### 13. Audiobook Export Reconnect and Worker-Owned Artifacts

Status: implemented. Reconnect and worker-owned export artifacts were implemented
together, so refresh/reopen resolves deterministic generation and artifact
preparation state instead of hardening the old same-origin ffmpeg bridge.

Hard cut only; do not add polling fallbacks, legacy audiobook status rows,
random export sessions, client-only progress reconstruction, `/api/audiobook/*`,
client Blob downloads, or Next-hosted ffmpeg packaging.

Target ownership:

- Worker owns audiobook export artifacts for a deterministic playback scope:
  canonical user/storage scope, document id/version, settings hash, output
  format, export speed, and plan object key.
- Worker builds MP3 speed variants and M4B/AAC-in-MP4 artifacts as background
  jobs, stores them as durable derived media, and emits progress through the
  existing operation event stream.
- Artifact preparation is a new worker job kind, not part of the existing
  `tts_playback` generation job. The existing `tts_playback` job with
  `generationExtent: 'document'` remains responsible for filling the canonical
  per-ordinal segment cache. The artifact-preparation job consumes that cache
  plus the plan/grid and produces one requested file variant.
- Document generation verifies cached source files in bounded batches and
  generates only missing audio. It does not queue word alignment for export;
  live playback fills missing alignment when that audio is played.
- Artifact preparation prefetches at most four source files, assembles them in
  order into a temporary file, runs FFmpeg against files, and streams the result
  to object storage. Each build owns its output key under the stable artifact
  identity, so cleanup of a superseded build cannot delete its replacement.
- A durable terminal error sidecar is a settled, intentionally omitted segment,
  not a reason to retry forever or reject an otherwise useful audiobook. Export
  substitutes one short frame-valid silence pause for each such ordinal and
  persists the skipped count in artifact metadata. Missing or still-generating
  sidecars remain hard failures, and a plan with no narratable audio does not
  produce a misleading all-silence download.
- NATS/JetStream owns export job queueing, operation state, progress snapshots,
  and reconnect state. S3 owns the final audio artifact and any small artifact
  metadata sidecar. SQL is not used for export job state.
- Next owns authentication, scope resolution, plan/job resolution, and signed
  download URL issuance. It should not pipe the full worker audio stream through
  Vercel for normal downloads.
- Live playback audio remains the worker's streaming MP3 route. Export/download
  artifacts are separate job outputs so range streaming, retries, browser
  refreshes, and large libraries do not depend on one Vercel request.
- There is no separate "download job". The background work is export artifact
  preparation: assembling or transforming bytes into a reusable artifact. The
  actual download is a short control-plane action that returns or redirects to a
  signed URL for an already-ready artifact.

Final flow:

1. Next resolves current export state for the current document/settings/plan
   before starting new work. The modal calls the read-only resolver on open so a
   browser refresh can rediscover a running or completed export without a
   second generate click.
   Initial lookup and Start/Stop acknowledgments omit the full chapter scan.
   Chapter details load separately with visible loading state; terminal SSE
   events prioritize a fresh artifact lookup over an older details request.
2. The playback generation phase uses the deterministic `export-document`
   session id derived from canonical playback scope.
3. If generation is `queued` or `running`, the modal subscribes to the
   generation operation SSE by operation id through the export events proxy and
   shows completed/planned sidecar progress. It does not depend on a transient
   Next-side session lookup after refresh.
4. If generation is complete but the requested `format + speed` artifact is not
   ready, Next creates or resolves a separate deterministic worker
   artifact-preparation job for that file variant.
5. If artifact preparation is `queued` or `running`, the modal subscribes to
   that artifact operation SSE by operation id.
6. If the artifact is ready, Next returns or redirects to a signed worker or
   object-storage download URL. This is not a queued job, and the modal marks
   segment progress as fully complete from the canonical plan count.
7. If either phase fails, the modal shows failed/retry state for the same
   deterministic generation or artifact-preparation job.

Implemented:

1. Added a Next export resolve endpoint, analogous to
   `GET /api/documents/:id/parsed`, that returns one snapshot for both phases:
   generation session/op state plus artifact-preparation state for the
   requested format and speed.
2. Uses the Step 12 generic playback session resolve route for generation state.
   Require a loaded canonical playback plan and `planObjectKey`; do not fall
   back to random sessions or client-reconstructed progress.
3. Added a new worker operation kind for export-artifact preparation under the
   finalized playback namespace. Store the op index/state in JetStream KV and
   keep the generic `/v1/operations/:opId/events` SSE primitive.
4. Derives a deterministic export artifact id from canonical playback scope plus
   `format` and export `speed`.
5. Moved MP3 `atempo`, M4B packaging, chapter ffmetadata generation, temp-file
   finalization, and object upload into the Railway worker.
6. Stores artifact metadata with content type, byte length,
   disposition filename, source plan key, source session id, and generation
   status.
7. Added modal/client resolve handling for the two-phase generation/artifact
   workflow, including read-only hydration on open, generation operation SSE
   reconnect, artifact operation SSE reconnect, and completed-artifact progress
   hydration.
8. Changed the ready download path to use a signed worker artifact URL. The old
   same-origin audio route rejects speed/M4B export requests instead of doing
   background work inside the download response.
9. Removed `ffmpeg` execution from
   `/api/tts/stream/[sessionId]/audio` once worker artifacts are live.
10. Updated regression coverage to pin the new worker route surface, export
    operation ownership, artifact SSE path, and the absence of Next-side ffmpeg
    packaging/transcoding.
11. Updated cache clearing so it bumps the worker playback cache epoch, cancels
    matching sessions, invalidates matching playback/plan/export operation
    records, deletes segment audio/sidecars/plans, and deletes matching durable
    export artifacts. Export operation invalidation is best-effort when an
    in-flight operation has no artifact metadata yet; once metadata exists,
    storage-user/document/version/settings matching gates artifact deletion.
    (Superseded by Step 20: export artifacts are user/document-scoped objects,
    artifact deletion is bounded by the scope prefix, and export operation
    keys carry the owner so invalidation needs no metadata reads.)

Verified: `pnpm compute:openapi:generate`, `pnpm exec tsc --noEmit`, focused
server-state architecture tests, cache-clear tests, worker route tests, and
worker-loop tests.

### 14. Worker-Owned Document Preview Jobs

Status: implemented. Preview image generation is worker-owned derived-media
compute, and thumbnail readiness now follows operation SSE instead of polling.

Target ownership:

- Next owns auth, document metadata/scope checks, preview job creation or
  resolution, operation SSE proxy authorization, and presigned URL issuance for
  completed preview images.
- Worker owns preview generation for PDF, EPUB, and future document-derived
  preview formats. It reads source blobs, renders/extracts images, normalizes
  output, and writes preview artifacts under the existing preview object prefix.
- NATS/JetStream owns preview job queueing, operation state, progress, and retry
  state. S3 owns source blobs, preview images, and preview metadata. SQL remains
  a Next-owned document metadata source only.
- Preview delivery must use presigned object URLs. Any remaining preview byte
  proxy fallback route is cleanup debt; it must not render previews and should
  be removed in the final route audit.

Implemented:

1. Added worker preview job resources:
   `POST /v1/document-previews/jobs` and
   `POST /v1/document-previews/resolve`.
2. Jobs are keyed by document id, namespace, source blob key, source modified
   time, preview kind, and renderer version.
3. Job payloads carry source object keys and bounded renderer options; the
   worker does not query SQL for document rows.
4. PDF first-page rendering and EPUB cover extraction live in the compute
   worker.
5. Next preview ensure/presign routes now resolve/create worker jobs and return
   pending/failed/ready snapshots with the current worker `opId`; they do not
   render previews.
6. Thumbnail readiness uses a bounded authenticated Next SSE proxy over the
   existing worker `/v1/operations/:opId/events` primitive. The proxy validates
   document ownership and `document_preview` subject scope before forwarding.
7. The `DocumentPreview` client removed the `retryAfterMs`/timer loop. It does
   one ensure call, subscribes to operation SSE when pending, and performs one
   final ensure/presign/cache-prime fetch after a succeeded snapshot.
8. Completed preview delivery uses presigned S3 URLs. Any fallback byte proxy
   that still exists is final cleanup debt, not part of the target architecture.
9. Regression coverage pins the no-polling component path, pending `opId`
   contract, preview SSE proxy authorization, worker route surface, worker-loop
   handling, and compute-worker SQL boundary.

Hard cuts and cleanups:

- No client polling for worker preview completion.
- No Next-side PDF/EPUB preview rendering fallback.
- No new worker event primitive; keep `/v1/operations/:opId/events`.
- No worker SQL access for preview jobs.
- No preview-specific status table beyond the existing short metadata row used
  for ready/queued/failed library state.

Verified: `pnpm compute:openapi:generate`, `pnpm exec tsc --noEmit`, focused
preview render tests, worker route tests, worker-loop tests, JetStream adapter
tests, worker-loop policy tests, server-state architecture tests,
`pnpm run check:compute-boundary`, and preview SSE proxy tests.

### 15. Worker-Owned DOCX Conversion

Status: implemented. Upload finalize stays a short metadata/control route.
DOCX conversion is long-running native-process compute and now runs on Railway.

Implemented:

1. Added worker conversion resources:
   `POST /v1/document-conversions/docx/jobs` and
   `POST /v1/document-conversions/docx/resolve`.
2. Jobs are keyed by namespace, temp source object key, source metadata, and
   converter version. Payloads carry object keys and source metadata only; the
   worker does not query SQL or upload rows.
3. Moved LibreOffice invocation and temp-file handling into the compute worker.
   The old Next-side `src/lib/server/documents/docx-convert.ts` helper is gone.
4. DOCX upload finalize returns `202` with conversion operation state when the
   worker artifact is not complete. The client follows that operation through
   the existing authenticated upload-events SSE proxy, then calls the same
   finalize route once to register the converted PDF. No polling or long wait
   loop runs in Next.
5. The worker writes converted PDF artifacts and metadata sidecars under
   `document_conversions_v1/docx/`; Next copies the ready artifact into the
   canonical document blob location and creates the SQL document row.
6. Regression coverage pins that DOCX finalize never reads/converts DOCX bytes
   in Next, completed conversion registers exactly one PDF document, the worker
   route surface includes conversion job/resolve resources, and compute-worker
   source remains independent from app server modules.

Verified: `pnpm compute:openapi:generate`, `pnpm exec tsc --noEmit`, focused
DOCX finalize tests, server-state architecture tests, compute worker client
contract tests, worker route tests, and worker-loop tests.

---

### 16. Worker-Owned Account Export Artifacts

Status: completed. This is worker-owned for artifact assembly, not
worker-owned for account metadata. Next remains the SQL/control plane and writes
a bounded manifest to object storage; the worker owns ZIP assembly, document
blob reads, durable artifact upload, progress, and reconnect state. Next owns
download authorization and short-lived storage presigning.

Target ownership:

- Next owns auth, account scope, export request validation, job
  creation/resolution, SQL reads, manifest creation, operation SSE proxy
  authorization, and signed URL issuance.
- Worker owns large export ZIP assembly, document blob reads from object
  storage, compression, progress, and durable artifact upload.
- The user-facing export route should return a snapshot or redirect to a
  completed artifact. It should not keep a Vercel response open while streaming
  every document blob into an archive.
- The Next app must not poll for worker-owned export completion. Pending export
  snapshots must include the worker `opId`, and the browser should subscribe
  through a narrow authenticated Next SSE proxy that forwards the existing
  worker `/v1/operations/:opId/events` stream after validating account/export
  scope.
- NATS/JetStream owns account export job queueing and operation state. S3 owns
  the export input manifest and output ZIP artifact. SQL account/document data
  remains Next-owned; Next materializes the export manifest from SQL before
  enqueueing the worker job.

Final flow:

1. Client asks Next to resolve/create an account export.
2. Next authenticates, checks account scope, applies policy, reads the required
   SQL metadata, and writes a bounded export manifest to object storage.
3. Next enqueues or resolves a deterministic worker export job keyed by user
   scope, export schema version, selected scopes/options, and manifest key.
4. Worker reads the manifest and referenced document blobs from object storage,
   builds the ZIP, writes the durable export artifact and metadata, and updates
   operation progress in NATS/JetStream.
5. Next returns short snapshots with the current `opId` while the job is
   pending/running, and exposes a same-origin export-events proxy to the generic
   worker operation event stream. The client does not use timers or
   `retryAfterMs` loops.
6. When complete, Next returns a short same-origin download URL. That route
   re-authenticates the app session, resolves the artifact through the worker,
   and redirects to a short-lived S3 presigned URL for the durable ZIP artifact.

Manifest/artifact reuse policy:

- Treat manifests as immutable export snapshots, not one permanent blob per user.
- Reuse an existing `queued` or `running` job when the same user, scope,
  options, schema version, and manifest content hash are already active.
- Reuse a completed artifact while it is still fresh and its manifest hash still
  represents the requested account snapshot.
- A "Generate new export" action or changed account/document data creates a new
  manifest content hash, a new manifest object, and a new ZIP artifact.
- Expire old manifests and ZIP artifacts through bounded cleanup.

Implemented:

1. Added worker account export routes:
   - `POST /v1/account-exports/jobs`
   - `POST /v1/account-exports/resolve`
2. Added a new `account_export` worker operation kind, JetStream subject,
   consumer, operation key, progress shape, orphan recovery handling, and
   OpenAPI/generated client surface.
3. Replaced Next-side ZIP streaming with `/api/user/export` manifest creation
   and worker job resolve/create. Object storage and compute worker
   configuration are required; there is no metadata-only or Vercel ZIP fallback.
4. Added `/api/user/export/events` as a narrow same-origin SSE proxy to the
   generic worker operation event stream. It validates the signed-in user and
   namespace before forwarding.
5. Added `/api/user/export/download` as the only browser-facing account export
   download route. It validates the signed-in user, resolves the account export
   metadata through the worker, and redirects to a short-lived S3 presigned URL.
   The worker does not expose a public account export byte-serving endpoint.
6. Updated the settings UI to start/resolve the worker export, subscribe to SSE
   while pending, and perform one final same-origin resolve to obtain the
   same-origin download URL.
7. Stored manifests, ZIPs, and metadata under
   `account_exports_v1/[ns/<ns>/]users/<userId>/<artifactId>/`, so account
   deletion and test teardown can delete user/namespaced export artifacts
   without scanning global artifact ids.
8. Added regression coverage for the hard-cut route map, manifest construction,
   worker loop plumbing, and account deletion cleanup.

Verified: `pnpm compute:openapi:generate`, `pnpm exec tsc --noEmit`, focused
worker route/loop, architecture, data-export, and cleanup unit tests; the focused
unit command exercised the full configured unit suite.

---

## Completed Work (continued)

### 17. Final Route Hard Cut and Dead-Code Removal

Status: complete. This is an implementation and cleanup step. The goal is to
leave a clean route surface with no compatibility shims, no old-path aliases, no
byte proxy fallbacks, and no dead code kept for "just in case" behavior. Storage
is required. The list below is a minimum scope, not a ceiling: remove any
additional obsolete routes, helpers, callers, tests, generated types, docs,
config, env flags, scripts, or storage cleanup paths discovered while doing the
work, as long as they are part of the same ownership hard cut.

Target route contract:

- Next owns bounded control-plane routes only: authenticate, authorize, validate
  scope, enqueue/resolve worker jobs, proxy authorized SSE, finalize SQL
  metadata, return short JSON snapshots, and redirect to short-lived
  object-storage presigned URLs.
- Worker owns long-running and heavy data-plane work: provider/model calls,
  parsing, rendering, conversion, audio generation, transcoding, archive
  assembly, broad object scans, and durable artifact writes.
- Browser downloads go through same-origin Next control-plane authorization and
  then redirect to object storage. Browser downloads must not hit worker
  byte-serving routes and must not stream large bodies through Next.
- Renames are hard cuts. When a route is renamed or re-shaped, update every
  caller and delete the old route, helper code, tests, generated types, and docs.

Implementation work:

1. Replace audiobook export worker downloads with a same-origin control-plane
   route:
   - Add `/api/tts/export/download`.
   - The route authenticates the user, resolves export artifact ownership, and
     redirects to a short-lived object-storage presigned URL.
   - Update `/api/tts/export/resolve` and the export modal to use the new
     download route.
   - Remove `GET /v1/tts-playback/exports/:artifactId/download` if no internal
     worker owner remains, plus its token/download helpers and OpenAPI/generated
     client surface.
2. Remove the live-session MP3 byte proxy:
   - Delete `/api/tts/stream/[sessionId]/audio`.
   - Stop returning `downloadUrl` from `/api/tts/stream/sessions`.
   - Keep live playback on the signed worker `audioUrl`.
   - Route downloadable audio through audiobook export artifacts instead.
3. Remove document blob byte fallback routes:
   - Delete `/api/documents/blob/get/fallback`.
   - Delete `/api/documents/blob/upload/fallback`.
   - Delete `/api/documents/blob/preview/fallback`.
   - Update presign/ensure clients so failure is explicit instead of redirecting
     into a proxy fallback.
4. Split parsed PDF delivery into control plane plus object delivery:
   - Keep `/api/documents/[id]/parsed` for short parse snapshots and job
     creation/resolution only.
   - Add a presigned object delivery path for completed parsed artifacts if the
     client still needs direct artifact reads.
   - Remove completed parsed JSON byte responses from the generic parsed route.
5. Keep preview ensure/presign routes as control plane, but remove all fallback
   fields from their response shapes once fallback routes are deleted.
6. Decide the local library content route explicitly:
   - If local library file serving is desktop/self-host only, move it under an
     explicit local-library namespace and keep it out of the cloud route surface.
   - Otherwise remove `/api/documents/library/content`.
7. Move or bound maintenance routes that can exceed a short control-plane
   request:
   - Review `/api/admin/tasks/[key]/run`, `/api/admin/tasks/tick`, account
     deletion, and TTS segment clear.
   - Queue worker/maintenance jobs for broad object scans or deletes instead of
     doing them inline in Next request handlers.
8. Remove stale runtime references to dropped state, routes, and helpers:
   `ttsPlaybackSessions`, `ttsSegmentEntries`, `ttsSegmentVariants`,
   `audiobookChapters`, `/api/audiobook`, `cleanup-legacy-tts-playback-cache`,
   `migrate-fs`, `openreader-migrate-storage`, Next-side `ffmpeg` execution in
   playback audio routes, request-path `convertDocxBufferToPdfBuffer`, and
   request-path preview rendering. Also remove any newly discovered stale
   runtime path that exists only to support removed routes or pre-hard-cut
   behavior. Migration history, frozen versioned docs, and decommission docs are
   allowed exceptions.
9. Tighten regression coverage:
   - Pin the final Next API route map.
   - Pin the final worker API route map.
   - Assert removed routes and old callers are absent.
   - Assert worker-owned operation clients expose `opId` and use authenticated
     same-origin SSE proxies instead of polling.
   - Assert new worker-owned preview, conversion, export, audiobook artifact,
     and TTS generation code does not import app SQL/database modules. Broker
     response credentials must remain absent from job, operation, event, plan,
     and artifact serialization.
10. Run final validation from a clean local state:
    `pnpm migrate`, `pnpm test:unit`, `pnpm exec tsc --noEmit`, and a
    `pnpm dev` startup smoke test. Optionally run the highest-value Playwright
    smoke path for upload/open/playback and audiobook MP3 export if the local
    worker/TTS provider is available.

Initial hard-cut implementation completed:

- Audiobook artifact downloads now use `/api/tts/export/download`, which
  authenticates and authorizes the document scope, resolves worker-owned
  artifact metadata, and redirects to a short-lived S3 URL. The public worker
  byte-serving export download route is replaced by a private metadata route.
- The live-session Next MP3 proxy and its `downloadUrl` response field are
  removed; live playback uses the signed worker `audioUrl` only.
- All document blob upload/get/preview fallback proxy routes and client fallback
  behavior are removed. Presign failures are explicit storage failures.
- `/api/documents/[id]/parsed` returns parse snapshots only. Completed parsed
  artifacts are delivered through the authorized
  `/api/documents/[id]/parsed/download` redirect route.
- Route-map and lifecycle coverage now assert the hard cut and the separate
  parsed-artifact delivery flow.
- Local filesystem library listing and content now live exclusively under
  `/api/local-library`; the former `/api/documents/library*` cloud-looking
  routes are removed.
- Playback cache deletion and account-deletion artifact cleanup delegate S3
  scans and deletions to authenticated compute-worker endpoints. Next retains
  authentication, scope/ownership resolution, bounded document-id batching, and
  SQL cleanup only.
- Scheduled task handlers now have explicit 30–45 second ceilings, while the
  manual-run and cron routes have a 60 second request ceiling.

Final validation completed: `pnpm migrate`, `pnpm compute:openapi:generate`,
`pnpm test:unit`, `pnpm exec tsc --noEmit`, and a `pnpm dev` readiness smoke
test. The development watcher emitted host `EMFILE` watch-limit warnings but
the Next app, embedded object storage, NATS, and compute worker all reached
ready state.

---

### 18. Hard Cut: Explicit Browser Object Transport and Dual S3 Endpoints

Status: complete. This is a configuration and route-contract hard cut for
self-hosted, Docker, and cloud deployments. It keeps same-origin object proxying
as a supported embedded/self-hosted transport, but never as a reactive fallback
after a browser presign attempt fails. The server selects one transport before a
transfer begins, making deployment behavior predictable and observable.

Browser object transport is selected deterministically with
`S3_BROWSER_TRANSPORT`:

| Setting | Behavior | Valid deployment |
|---|---|---|
| `proxy` | Browser transfers document/preview bytes through same-origin Next routes. | Self-hosted only; the normal embedded SeaweedFS choice. |
| `presigned` | Browser transfers directly to the configured public S3 endpoint. | External S3 or SeaweedFS exposed as a public S3 origin. |
| `auto` | `proxy` for embedded storage; `presigned` when a public S3 endpoint is configured; otherwise fail startup with an actionable configuration error. | Default. |

`proxy` is not permitted on Vercel/cloud request-duration hosting. `presigned`
is the required cloud transport. No client may attempt direct transfer and then
retry through a proxy after an arbitrary error: a CORS/network error can occur
after an object was accepted, and retrying masks deployment defects while
silently moving large traffic through the app.

Target configurations:

```
Embedded/self-hosted default
Browser -> https://reader.example -> OpenReader proxy routes -> http://127.0.0.1:8333 SeaweedFS

Public object storage
Browser -> https://s3.reader.example -> SeaweedFS/S3
App/worker -> http://seaweedfs:8333 (or another private S3 endpoint)
```

A presigned S3 API must use a dedicated host/subdomain (for example,
`s3.reader.example`), not a path mount such as `https://reader.example/s3`.
The presigned canonical path includes the S3 request path, so proxy path stripping
or rewriting invalidates the signature. A different port is also a different
browser origin and needs CORS.

Configuration contract:

- `S3_INTERNAL_ENDPOINT`: private endpoint used by all app and compute-worker
  S3 operations.
- `S3_PUBLIC_ENDPOINT`: browser-reachable HTTPS endpoint used only to generate
  presigned URLs.
- `S3_BROWSER_TRANSPORT`: `auto`, `proxy`, or `presigned`, default `auto`.
- `S3_ENDPOINT`: deprecated compatibility alias. When `S3_INTERNAL_ENDPOINT`
  is absent, it supplies the internal endpoint; when `presigned` is selected
  and `S3_PUBLIC_ENDPOINT` is absent, it also supplies the public endpoint.
  Emit a startup warning and document removal in OpenReader 5.0. New
  Compose files and docs must use the explicit settings only.

Implementation work:

1. Introduce the explicit settings and one validated storage-transport resolver
   shared by the Next app, bootstrap process, and compute worker. Remove the
   current public-host-to-loopback rewriting and any assumption that one endpoint
   is simultaneously private and browser-reachable.
2. Make embedded SeaweedFS bind independently of browser configuration:
   - Add explicit embedded bind host/port settings, defaulting to local HTTP
     port `8333`.
   - Start the embedded worker with `S3_INTERNAL_ENDPOINT`.
   - Do not derive a bind port or local protocol from a public URL.
3. Establish canonical proxy-mode routes for document upload, document read, and
   preview bytes. They are supported only in `proxy` mode; delete the old
   `/fallback` aliases rather than retaining two path contracts. Presign routes
   are supported only in `presigned` mode. Update every browser client to use
   the server-selected transport, never try both.
4. Generate every direct browser presign from the public client, while all
   server/worker storage operations use the internal client. Cover document PUT
   and GET, preview GET, parsed artifact GET, account/audiobook export GET, and
   future browser-direct artifact flows.
5. For `presigned` mode, document and validate the reverse-proxy/S3 contract:
   preserve signed paths, query strings, `Host`, and signed headers; do not
   rewrite S3 paths. Configure SeaweedFS CORS for the app origin with `GET`,
   `HEAD`, `PUT`, and `OPTIONS`, plus `Content-Type` and
   `x-amz-server-side-encryption` request headers.
6. Rewrite Docker Compose examples, self-hosting docs, `.env.example`, and
   current blob-storage docs around the two supported modes. Remove stale
   instructions that describe automatic fallback behavior. Show the embedded
   single-origin proxy mode as the default and a separate SeaweedFS container
   plus `s3.<domain>` as the presigned topology.
7. Add regression/integration coverage for deterministic transport resolution,
   `S3_ENDPOINT` deprecation warnings, proxy-mode byte delivery, public-vs-
   internal endpoint selection, path-style SeaweedFS signatures, CORS
   preflight, and an HTTPS reverse-proxy smoke path.

---

### 19. Pre-Merge Branch Review Cleanup

Status: complete. A full-branch review (dead code, leftover fallback/split
logic, duplication, and efficiency) ran before merge. The hard cut itself came
back clean — no compatibility shims, fallback byte proxies, stale callers, or
invariant violations were found. The verified findings were fixed as follows:

1. Shared `packages/compute-worker/src/storage/prefix-cleanup.ts` now owns
   `deletePrefix`, `storageUserHash`, and
   `findOwnedTtsPlaybackExportPrefixes`. Playback cache-clear and account
   storage cleanup both use it; export metadata sidecar reads are batched in
   groups of 32 instead of sequential per-object round-trips.
2. `listSessions` in the playback KV store batches session reads and cursor
   overlay reads in groups of 32 instead of two sequential KV reads per
   session on the cache-clear path.
3. The four Next operation-event SSE proxy routes (account export, audiobook
   export, document preview, playback stream) share
   `src/lib/server/compute-worker/operation-events-proxy.ts`. Routes keep
   their own auth/scope validation; the reconnectable stream plumbing
   (Last-Event-ID resume, SSE headers, upstream failure mapping) exists once.
4. The three artifact download routes (audiobook export, account export,
   parsed PDF) share `sendStorageArtifact` and `cleanDispositionFilename` in
   `src/lib/server/storage/artifact-download.ts`, so proxy-vs-presigned
   transport behavior, disposition sanitization, and the 5-minute presign
   expiry cannot drift per route.
5. Succeeded-operation reuse policy moved from a hardcoded kind list in
   `shouldReuseExistingOperation` to the exhaustive
   `WORKER_OPERATION_KIND_REUSES_SUCCEEDED` record in
   `operations/contracts.ts`; the compiler now forces every new operation
   kind to choose a reuse policy.
6. `operationMatchesTtsResetScope` no longer hand-parses opKey segments by
   array index. `ttsPlaybackResetScopeFromOperationKey` lives beside the key
   builders in `operations/keys.ts`, so a key-format change cannot silently
   desync cache-clear scope matching.
7. Removed dead worker config surface: `getWorkerClientWaitTimeoutMs` and the
   stale `ComputeOperationKind` type (it was missing `account_export` and had
   no callers), plus their orphaned wait-buffer constants.
8. Orphaned playback plans are reaped through the worker. Plans are keyed by
   document id only, so account deletion (SQL cascade + orphan reaper)
   previously left them behind as orphaned segmented document text. This was
   handled by `POST /v1/tts-playback/plans/clear`; Step 21 added sibling
   resource-owned cleanup routes for parsed layouts and previews.

Reviewed and intentionally unchanged: client hook fetches already run in
parallel, the scrubber gradient memo is stable between projection ticks, and
the sidecar scan constants are single-module implementation details. The
review also flagged that account deletion does not sweep pre-v5 prefixes;
that is by design — `runV4Decommission` is the sole owner of legacy purge,
and v5 runtime code does not reference pre-v5 prefixes.

---

### 20. Export Storage Layout and Retention

Status: complete. This closes the storage-layout and lifecycle debt the
Step 19 review surfaced, before the new export prefixes ship in a release.

1. Audiobook export artifacts are user/document-scoped. Artifact and metadata
   keys moved from the flat `tts_playback_exports_v1/<artifactId>/` namespace
   to `tts_playback_exports_v1/users/<userId>/docs/<documentId>/<artifactId>/`
   (no namespace segment, matching segment audio: the worker job request
   carries no namespace and isolation comes from the user id). This was a free
   hard cut because the prefix never shipped in a release. Consequences:
   - Playback cache-clear deletes the user/document scope prefix directly;
     only a version-bounded clear still reads metadata, and only within that
     bounded prefix.
   - Account deletion deletes `tts_playback_exports_v1/users/<userId>/` as a
     plain prefix; the global metadata ownership scan is gone.
   - The worker export metadata read routes (`GET
     /v1/tts-playback/exports/:artifactId` and `POST
     /v1/tts-playback/exports/resolve`) now require the user/document scope,
     and `/api/tts/export/download` authorizes the document scope before
     resolving the artifact instead of after.
   - Export operation keys carry the owning `storageUserId`, so cache-clear
     invalidation matches owner + document/version/settings from the opKey
     alone — no metadata reads, and another user's export operations are
     never invalidated. Plan operations remain owner-less by design: the plan
     is a shared derived artifact and its objects are deleted by the same
     reset.
2. Temporary account export retention is enforced by
   `POST /v1/account-exports/expire`, scanning `account_exports_v1/`.
   The hourly `cleanup-temp-uploads` task expires completed ZIPs/manifests
   after seven days. Audiobook retention was revised after iOS parity: finished
   MP3/M4B files stay with cached audio until explicit audio/document/account
   cleanup. The automatic audiobook expiry route and caller were removed.
3. Per-kind worker policy lives in one registry.
   `WORKER_OPERATION_KIND_POLICY` in `operations/contracts.ts` now carries
   both `reusesSucceeded` and `slowJobLogThresholdMs`; the state machine and
   worker loop read it, and the exhaustive `Record` forces every new operation
   kind to declare its policy in one place.

Verified: `pnpm compute:openapi:generate`, `pnpm exec tsc --noEmit`, and
`pnpm test:unit` (route-map, cache-clear, and architecture pins updated for
the new key layout, maintenance route, and policy registry).

---

### 21. Worker-Owned Document Derived-Artifact Deletion

Status: complete. Document-derived artifact deletion now uses worker-owned,
resource-scoped hard-cut paths.

1. `POST /v1/pdf-layout/clear`, `POST /v1/document-previews/clear`, and
   `POST /v1/tts-playback/plans/clear` keep cleanup in the same namespaces as
   each resource's resolve/create routes. The first two accept `documentId`
   and `namespace`; plans are document-keyed and accept `documentId` only.
   Shared worker storage helpers derive and delete the current prefixes, and
   the plan route also evicts matching entries from its local cache.
2. The orphaned-blob reaper calls all three routes with its task abort signal
   before deleting the source blob. A missing worker or any cleanup failure
   leaves the source in place for a later retry.
3. Next no longer deletes or constructs deletion paths for parsed PDF or
   preview artifacts. `deleteDocumentBlob` deletes only the source object; the
   obsolete parsed single-object and source-child cleanup paths and the
   preview deletion helper are gone.
4. Source blob reference counting, SQL ownership rows, preview SQL rows, and
   the bounded per-document trigger remain Next-owned. No global object scan
   was introduced.

Verified by the generated worker OpenAPI/client contract, the hard-cut route
map, worker cleanup unit coverage, orphan-reaper coverage, compute-boundary
checks, type checking, and the unit suite.

---

## Post-Cleanup Reconciliation

The cleanup roadmap was completed after the original playback architecture was
written. It established the worker plan as the sole source of canonical
segments and ordinals, moved PDF and HTML onto the shared document-anchor
interface, and added a blocking reader-preparation gate for source, structure,
plan, and first-placement readiness.

A subsequent EPUB startup review found that the final client handoff had not
been completed. At that point EPUB was the only production caller of the older
`setText` interface: it extracted rendered text and then cleared the canonical
playback segments. The reader gate also combined independent `viewerReady` and
`isPlaybackReady` booleans, neither of which proved that a rendered EPUB anchor
had mapped to a worker-plan ordinal.

Step 22 completed that partial client migration without relaxing the plan gate.
EPUB still owns browser rendering, pagination, CFI navigation, stable
rendered-anchor construction, and visible-range highlight maps. It does not
own, synthesize, replace, or clear playback segments. The canonical worker plan
remains a hard prerequisite for both revealing the reader and enabling
playback.

---

### 22. Complete the EPUB Plan-Backed Render Handoff

Status: complete. EPUB now uses one plan-backed placement lifecycle and has no
client-text playback branch.

1. Preserve the shared preparation contract. The EPUB source and renderer may
   be prepared underneath the blocking loader, but the reader, reader actions,
   and playback remain unavailable until the matching worker plan is complete,
   strictly validated, applied to the client playback model, and reconciled
   with the first committed rendered location.
2. Replace EPUB's legacy `setText` integration with an explicit rendered-anchor
   handoff. Text extraction may build stable spine coordinates, visible text
   maps, and highlight ranges, but applying the result must resolve a selection
   from the canonical segments already supplied by the worker plan. It must
   never call `clearPlaybackSegments`, create client-owned segments, or use CFI
   or extracted text as playback identity.
3. Make the handoff one observable lifecycle rather than combining unrelated
   booleans. For a non-empty plan, first-placement readiness means that the
   rendition committed a stable anchor and that anchor selected a canonical
   worker-plan ordinal. For a valid zero-segment plan, the authoritative empty
   result opens the reader with playback unavailable and does not wait for an
   ordinal that cannot exist.
4. Drive rendition completion from the EPUB.js rendered/relocated lifecycle,
   not solely from the wrapper's `locationChanged` callback. The wrapper may
   suppress that callback when the rendered location equals the supplied saved
   location, so reopening at an unchanged position must still complete the
   plan-backed handoff.
5. Make every terminal placement outcome explicit. Stale rendition work may be
   discarded only when a newer placement owns completion. Missing locations,
   anchor-construction failures, and plan-mapping failures must retry from a
   defined owner or enter the shared render-error state; they must not leave the
   reader indefinitely on `setting-your-place`.
6. Preserve the worker plan across EPUB page turns and cursor-follow
   navigation. Navigation updates only the rendered anchor, selected canonical
   ordinal, and highlight maps. It does not reset the applied plan or return the
   playback model to a client-owned/idle source.
7. Remove `setText` and its client-text playback branch after EPUB has migrated
   and repository search confirms that no production caller remains. Keep the
   shared document-anchor API only if its name and contract accurately describe
   both initial placement and subsequent EPUB navigation; otherwise introduce
   one dedicated plan-backed rendered-anchor boundary rather than another
   compatibility adapter.
8. Verify the contract in layers: pure anchor-to-plan selection and lifecycle
   tests first; focused EPUB integration coverage for saved-location,
   zero-segment, stale-placement, and mapping-error behavior next; then one
   representative browser opening before the EPUB domain spec and relevant
   browser matrix. Preserve existing test artifacts until the test-migration
   phase explicitly authorizes a new run.

Acceptance criteria:

- A non-empty EPUB is never revealed before its authoritative plan is ready and
  its first rendered anchor maps to a canonical worker-plan ordinal.
- A valid zero-segment EPUB is revealed after plan and rendition readiness with
  playback clearly unavailable.
- A failed, stale, malformed, or missing plan never falls back to extracted
  client text and never reveals the reader.
- Opening at the same saved CFI cannot deadlock on `setting-your-place`.
- Initial placement and every later navigation preserve the applied worker plan
  and use only its ordinals as playback-start identity.
- Placement failures produce an actionable retry or error instead of an
  unbounded loading state.

Implemented:

- `reconcileEpubRenderedAnchor` accepts only a stable rendered locator and maps
  it to an ordinal in the already-applied worker plan. It never creates or
  clears playback rows.
- `setText`, `SetTtsTextOptions`, `clearPlaybackSegments`, the client plan-source
  state, the now-inert `skipBlank` preference, and the page-turn paths that
  erased canonical segments are removed.
- The EPUB hook owns one placement lifecycle (`waiting-plan`, `placing`,
  `ready`, `empty-plan`, or `failed`). The page gate consumes that lifecycle
  directly instead of combining wrapper-ready and playback-ready booleans.
- EPUB.js `rendered` and `relocated` publish a committed location into the same
  gate. The current rendition is consumed synchronously after listener
  registration only when it already contains complete start/end CFIs. Reopening
  at an unchanged saved CFI therefore does not depend on the wrapper's
  `locationChanged` callback or on speculative retries.
- Async placement work has an explicit monotonically increasing owner. A stale
  range/anchor resolution hands completion to a new placement; stale owners
  cannot settle readiness or errors.
- Incomplete EPUB.js locations are not treated as committed lifecycle events;
  there is no polling or timeout. Renderer failures, missing DOM ranges,
  stable-anchor failures, and plan-mapping failures enter the shared render
  error state with a retry action. Authoritative zero-segment plans complete
  after rendition readiness without inventing an ordinal.
- Initial placement selects the saved worker ordinal. Later manual navigation
  and playback-follow placement update only the rendered anchor, preserving
  the canonical cursor and plan.

### Manual browsing and narration following

The visible page is independent of the audio cursor. PDF previous/next, page
jumps, continuous scrolling and internal page links, and EPUB page turns and
internal links browse without pausing, seeking, writing reading progress or
retargeting generation. Browsing disables Follow narration; flowing-text scroll
gestures do the same. Highlight projection continues from the audio clock, and
an offscreen passage is ordinary browsing rather than a renderer failure.

Follow narration is transient reader state, enabled when a book opens. Turning
it off suppresses renderer navigation, including highlight-driven PDF scrolling,
while preserving highlights wherever the narrated passage remains visible.
Return to narration enables following and places the view at the current
playhead, even while paused. Neither action changes the audio session, cache,
playback intent or readiness stream. The text reader maps the current passage
for following even when both visible highlight layers are disabled.

Explicit playback commands remain distinct: tapping a sentence, using sentence
skip/scrub, or choosing a chapter, search result or bookmark seeks through the
existing canonical playback path and enables following. Merely resuming audio
does not cancel a manual-browsing choice. There is no separately persisted page
position and no new polling or cursor writer. The old page-to-audio skip command
and its autoplay/cursor-swallow flags have been removed.

Verified: `pnpm exec tsc --noEmit`, the focused EPUB placement/selection and
architecture tests, `pnpm test:unit` (573 tests), `pnpm build`, and the Chromium
EPUB display test body. The browser command's existing global teardown still
exits nonzero after the passing test because it loads the database package as
CommonJS in an ES-module scope; the EPUB assertion itself completed successfully.

---

### 23. Make EPUB Resume Progress Plan-Canonical

Status: complete. Step 22 removed the client-text playback fallback, but its
startup boundary exposed an older ownership mismatch: EPUB progress was still
persisted as an opaque EPUB.js CFI while the authoritative worker plan identifies
positions with stable spine coordinates. Reconciliation should confirm a
rendered result, not recover canonical playback identity from a renderer-only
bookmark.

1. Replace the EPUB-only `{ readerType: 'epub', location: string }` progress
   shape with a versioned stable locator containing `spineHref`, `spineIndex`,
   and `charOffset`. Use the same normalization and ordering contract as worker
   plan locators. Do not persist a worker-plan ordinal as the durable identity:
   ordinals can move when segmentation inputs change, while the document spine
   coordinate remains stable.
2. Keep CFI ownership at the EPUB.js adapter boundary. A CFI may be calculated
   from the saved stable locator to call `rendition.display`, and may be retained
   only as an explicitly disposable rendering cache if measurement proves that
   useful. It is not canonical progress, plan identity, or a fallback source of
   playback rows.
3. Make initial placement plan-driven and single-command. After source,
   rendition, authoritative plan, and saved stable locator are available,
   resolve the locator against the applied plan, convert it to the one CFI
   EPUB.js needs, and issue one display operation. The subsequent committed
   `relocated` event confirms the visible anchor and completes the existing
   blocking preparation gate; it does not initiate another startup navigation.
4. Collapse the transitional startup orchestration after the canonical resume
   path exists. Remove viewer revision remounts, forced placement retries,
   timeout/polling branches, and any state that exists only to recover from
   CFI-first startup races. Retain only explicit source failure, plan failure,
   rendition failure, stale async ownership, and committed-location
   reconciliation.
5. Persist progress from the committed rendered anchor only after it has been
   normalized to a stable spine locator. Page turns, chapter navigation,
   cursor-follow navigation, and playback-follow navigation all write the same
   position shape and select from the already-applied worker plan; none writes
   a raw CFI or clears/rebuilds the plan.
6. Make the storage transition a hard cut. Update the shared progress codec,
   API types, bootstrap parser, EPUB location controller, tests, exports, and
   architecture pins together. Do not leave dual CFI/locator readers, silent
   fallback parsing, or a permanent legacy compatibility branch. If existing
   pre-release progress cannot be migrated without renderer context, invalidate
   that EPUB progress explicitly rather than embedding an indefinite runtime
   fallback.

Acceptance criteria:

- Server-backed EPUB progress has one authoritative identity:
  `spineHref + spineIndex + charOffset`.
- The current worker plan resolves the saved locator to the playback selection;
  a saved ordinal is never trusted across plan variants.
- EPUB.js receives one resolved display target for startup and does not remount
  or repeat navigation to make plan reconciliation succeed.
- A committed rendition location confirms readiness and updates progress, but
  its CFI never becomes canonical playback identity.
- Empty, malformed, stale, or unmappable progress has one explicit outcome and
  cannot enter a retry loop or fall back to client-extracted text.
- Repository search finds no production path that persists a raw CFI as EPUB
  progress and no compatibility branch that restores the CFI-only contract.

Verification:

- Add pure codec and locator-to-plan selection tests, including plan variants
  whose ordinals differ while the stable locator continues to resolve.
- Add EPUB integration coverage for first open, stable-locator resume, page
  turn persistence, cursor-follow navigation, invalid progress, empty plans,
  and one-shot display behavior.
- Run type checking, the unit suite, a production build, and the representative
  Chromium EPUB resume test before the step is marked complete.

Implemented:

- `DocumentProgressRecord` and `DocumentProgressPayload` are strict unions. EPUB
  uses `{ schemaVersion: 1, spineHref, spineIndex, charOffset }`; only PDF and
  HTML retain the generic `location` string.
- The shared EPUB progress codec normalizes the stable locator and version-encodes
  it only for the existing database column. The progress API accepts and returns
  the typed locator. Pre-cut CFI rows fail strict decoding and return an explicit
  invalidated/null result; there is no dual reader.
- Codec callers import the shared owner directly; the client progress parser and
  EPUB navigation hook do not re-export adjacent helpers. The document loader
  requires an explicit stable locator or `null`, and the old PDF-shaped HTML
  progress-token fallback was removed from the same parser.
- Bootstrap passes the saved stable locator to the EPUB controller. The applied
  plan resolves the selection for the current plan variant, so a stored ordinal
  is neither accepted nor persisted.
- The generic `react-reader` wrapper was removed because it always issued its own
  default/CFI display during mount. The EPUB adapter now constructs the book and
  rendition without displaying. Once rendition, metadata, and plan are ready,
  the controller resolves the plan-backed stable locator to one disposable CFI
  and owns the single startup `rendition.display` command.
- Committed `rendered`/`relocated` events remain the readiness confirmation.
  Progress is written only after their stable rendered anchor successfully maps
  to the applied plan. Page turns, chapter jumps, and playback/cursor-follow
  navigation therefore converge on the same persistence path.
- The EPUB page no longer carries a viewer revision or remounts the viewer to
  recover startup. Async display/reconciliation work has explicit stale owners;
  rendition, mapping, and source failures enter the shared error state. A user
  retry restarts only the failed adapter/display boundary.
- Locator-to-CFI resolution no longer falls back to a CFI cached on the locator,
  and the unused `react-reader`/`react-swipeable` dependency chain was removed.

Verified: `pnpm exec tsc --noEmit`; focused progress codec, plan-variant
selection, placement, and architecture coverage; `pnpm test:unit` (574 tests);
`pnpm build`; and the representative Chromium EPUB display test.
The Chromium assertion passed. Its existing global teardown still exits nonzero
afterward because the database package is loaded as CommonJS in an ES-module
scope (`exports is not defined`), the same unrelated teardown defect recorded
for Step 22.

Superseded (iOS parity): saved reading progress and bookmarks no longer carry a
reader type or reader-specific location. Every reader saves one position shape,
`{ segmentKey, segmentOrdinal }` plus a `progress` fraction (ordinal index over
plan length), written by `ReaderShell` from the single TTS cursor owner through
the debounced bootstrap progress gate. `src/lib/shared/reading-position.ts` is
the one resolver for progress and bookmarks: keep the saved ordinal while its
segment key still matches, otherwise take the first segment with that key,
otherwise clamp the ordinal into the plan. The reader opens at the page or
section containing the resolved segment: PDF from the segment's page locator,
HTML at its single anchor, EPUB by displaying the segment's stable spine
locator once and then selecting the exact ordinal. The EPUB progress codec,
the PDF/HTML location-token parser, and per-reader progress writers were
deleted. Migration `0021_ios_parity` converts stored v5.0 rows in SQL: PDF
`page:ordinal` and HTML `html:<location>:<ordinal>` tokens keep their ordinal
with a null key (resolved by ordinal alone); EPUB locators and unrecognized
values have no ordinal and resume at the start of the document while keeping
their reading status and progress fraction.

---

### 24. Commit Startup Selection and Highlight as One Surface Boundary

Status: superseded and complete. The blocking reader gate added in `c00a7ab`
made the worker plan mandatory, but the attempted follow-up left preparation,
selection, renderer readiness, and highlighting in independent effects. That
intermediate PDF repair was rejected. `READER_READINESS_STATE_MACHINE.md` is the
normative replacement, and its smaller unified bootstrap/readiness hard cut is
complete across PDF, EPUB, and HTML. The numbered record below is retained as
historical design context, not remaining implementation work.

1. A loaded plan is not an implicit selection. When no worker ordinal is
   selected, `currentSegment` is null; segment zero cannot render or highlight
   speculatively.
2. Plan lifecycle state is owned by the serialized request for the current
   document. Request identity is published during render rather than in a later
   passive effect, stale terminal lifecycle state is cleared on an owner
   change, and a completed request cannot apply after its document key changes.
3. EPUB resolves the startup display locator without selecting it. Selection
   is committed only by rendered-anchor reconciliation after visible text maps
   exist. Replacing those maps publishes a render revision, so the selected
   segment is highlighted against that exact committed rendition before paint.
4. PDF readiness requires the current canvas, current text layer, exact selected
   segment projection, and initial highlight paint to share one surface owner.
   The rejected geometry-only implementation did not prove that mapping. PDF is
   reset to its pre-`c00a7ab` functional baseline until the identity-based hard
   cut in `READER_READINESS_STATE_MACHINE.md` replaces it.
5. HTML readiness is emitted by one layout commit that maps the selected worker
   segment into the rendered blocks and applies its highlight. The mount-only
   ready callback and sentence/word retry timers were removed.
6. A selected segment that cannot map to a rendered PDF, EPUB, or HTML surface
   enters the shared render error state. It does not silently reveal an
   unhighlighted reader or wait on speculative retries.
7. Queued playback-plan operations participate in stale-operation
   reconciliation. A lost queue delivery therefore becomes an explicit failed
   operation instead of an indefinitely polled plan.
8. EPUB highlighting has one implementation: visible DOM ranges painted through
   the shared Highlight API boundary. The EPUB.js CFI annotation fallback and
   its cached CFI state were removed.
9. EPUB page placement converts the committed CFI range start directly into the
   worker plan's normalized spine-character space. Rendered page text is never
   searched inside chapter text, so pagination, spreads, repeated prose, markup
   boundaries, and non-text pages cannot fabricate or erase the stable anchor.
   A committed non-text surface is a first-class ready state with no selected
   segment; it pauses and clears highlighting rather than failing text mapping.
10. PDF completion remains outstanding. The replacement must use a single
    session actor and stable worker-to-PDF.js text-item identity; it must not use
    geometry-only readiness, page-wide text-search readiness, retry timers, or
    parallel legacy/new reader paths.

The previous verification record applies only to the rejected implementation
and is not acceptance evidence for Step 24. EPUB and HTML retain their focused
coverage. PDF must pass the reset smoke test and the automated and signed-in
acceptance matrix in `READER_READINESS_STATE_MACHINE.md` before this step can be
marked complete.

---

### 25. Restore Document-Wide Cache Visibility and Explicit Live Generation Intent

Status: complete. Long-document metadata bounding introduced in `10515f8f`
incorrectly made the visible cache relative to the current cursor/session
window. The underlying per-ordinal MP3 objects and sidecars remained durable,
but timeline and seek-layout callers omitted cached sidecars outside that
window. Live pause was also only a browser-media action: it stopped the audio
element and cursor heartbeat without revoking worker generation intent.

- Timeline and seek layout again use the worker read model's bounded
  whole-document scan from ordinal zero through
  `max(highestCachedCompletedOrdinal, cursorOrdinal) + 64`. Completed sidecars
  remain in the scoped immutable cache, so a chapter change cannot turn exact
  cached durations back into estimates or remove their generated coloring.
- Live activity is explicit client-owned KV state, separate from both the
  worker-owned session record and last-write-wins cursor. Pause, teardown,
  natural end, and playback failure publish inactive intent; resume publishes
  active intent. Generation observes inactive intent at every segment boundary.
- Each canonical session records its current deterministic generation run id.
  A superseded run exits at the next segment boundary and cannot mark the newer
  run terminal or failed.
- Bounded runs publish the ordinal window they satisfied. Cursor heartbeats do
  not enqueue while the remaining generated-ahead window is above its low-water
  mark, and cursor/seek races collapse onto the same deterministic operation key.
- Audio HTTP delivery no longer advances the generation cursor for every byte
  range segment. Browser prefetch can run far ahead of audible playback, so only
  the projected client heartbeat and the start ordinal of an explicit range seek
  may drive generation. A response blocked at the generation frontier waits for
  the real playhead instead of generating at network-download speed.

Verified with the complete 590-test Vitest suite, application and worker
TypeScript checks, the production build, and a preserved-volume
`compose.local-slim.yml` smoke stack. Browser acceptance reopened the signed-in
long EPUB at Chapter Twenty-Three, retained the document-wide cached timeline,
started playback at its canonical document time, and paused cleanly. Final
worker logs showed one initial playback job, no prefetch-driven
`tts.playback.resume_enqueued` cascade, and a clean audio client close on pause.

---

### 26. Harden Live Playback for Production Latency and Cold Model Load

Status: implementation complete; deployed cold-model validation pending. The
first deployed v5 stack exposed latency assumptions
that the local same-host acceptance runs did not exercise:

- The live generation window was only eight segments and waited until half of
  that window remained before asking for a continuation. The active window is
  now forty-eight segments and refills while roughly three quarters remain, giving
  the provider, NATS, object storage, and browser heartbeat more recovery time
  without returning to per-segment enqueueing.
- A bounded playback job kept its operation nonterminal while its ordered
  best-effort Whisper lane drained. The job now publishes its satisfied audio
  boundary as soon as synthesis settles. Once playback crosses the low-water
  mark, the controller may supersede that alignment-draining run with the next
  deterministic audio continuation. The process still admits only one Whisper
  inference at a time, preventing superseded runs from multiplying CPU and
  memory pressure.
- Cold Whisper download progress previously produced a durable operation update
  about once per MiB. For the 268 MB model this could create hundreds of NATS
  writes and, through foreground SSE handling, two browser read-model requests
  per update. Model downloads now publish at bounded eight-MiB/one-second
  checkpoints, and download-only snapshots update only the word-timing toast.
  Timeline and seek-layout reads remain driven by segment/audio or exact-timing
  changes.
- The playback toast now calls this the `word-timing model`. Audio continues
  without word highlighting while the cold model downloads. Whisper artifact
  acquisition remains single-flight per model and worker process.
- Cursor and play/pause sidecars now belong to a stable session incarnation,
  rather than the session's rolling expiry. The previous expiry equality check
  invalidated each cursor as soon as its heartbeat extended the TTL, so refill
  and cancellation could keep observing the original cursor and active state.
- Live jobs watch the canonical generation and activity KV keys. Pause and an
  explicit range seek now abort the in-flight provider request through the
  existing `AbortSignal`; they no longer wait for a long segment to finish.
  A successor from the same canonical session may immediately reclaim the old
  generation lease, while unrelated sessions continue to deduplicate work.
- Startup readiness is based on contiguous playable wall time, not an arbitrary
  minimum segment count. One long paragraph that already supplies the ten-second
  runway can start immediately instead of waiting for another full provider
  request; a short heading still waits for more real audio.
- The existing normalized-audio log now separates provider time from MP3
  normalization time and records text length. Deployed validation can therefore
  distinguish slow synthesis from local transcoding before changing provider
  concurrency or canonical segment sizing.

Local verification passed the worker unit suite, root Vitest suite, application
and worker type checks, changed-source lint, production build, compute boundary,
route-error, and server-bundle guards, plus the complete 24-case Chromium/WebKit
Playwright matrix with both real playback journeys. A subsequent deployed cold-model
walkthrough should confirm bounded model progress, uninterrupted audio refill,
prompt pause/seek cancellation, and exact timing replacement after the model
becomes ready.

### Step 27 — Production progress and cleanup latency

The production follow-up found delivery-path work that grows with network latency
and accumulated data, independently of inference CPU load:

- A fresh operation SSE subscription replays the latest event for its exact
  subject before following new events. This closes the initial-state-read /
  subscription race that could permanently miss completion. Cursor-based
  reconnects retain sequence replay. Older snapshots cannot regress the initial
  state, and immediate terminal replay also tears down its consumer correctly.
- Reader bootstrap now projects running PDF/download progress from the authorized
  worker SSE snapshot. Full readiness resolution happens only at operation
  boundaries; upstream keepalives are forwarded instead of discarded.
- Exact word timing is persisted in segment sidecars. SSE signals a change, then
  the browser fetches the timeline; it does not receive a separate event per word.
  Foreground refresh bursts share active reads and retain a trailing refresh.
  Timeline reads are scoped to their playback run/session, and reset aborts old
  requests so late responses cannot restore stale timing.
- Whole-document timeline/duration reads list existing sidecars for the exact
  user/document/version/settings scope, rather than probing every ordinal from
  zero to a deep cursor. Concurrent reads share an in-flight collection. Exact
  sidecars stay cached across chapters; audio-only sidecars are re-read until
  exact timing is available. This preserves the complete generated-cache view.
- Playback job startup uses the same scoped catalogue to discover completed
  segments. It no longer probes every ungenerated segment in the entire book
  before starting or resuming synthesis. Epoch and plan-membership checks still
  exclude cleared or unrelated entries.
- Cache cleanup batches remote operation reads and invalidations, filters by
  document/version/settings before session ownership reads, and shares repeated
  ownership lookups. Clearing one document must not invalidate another document's
  live jobs merely because they belong to the same user.
- Cache reset still waits for physical cleanup before reporting success. The
  interactive app-to-worker request has a 45-second confirmation deadline and
  the browser a 60-second deadline. A timeout reports uncertain completion, not
  success, and does not automatically retry destructive cleanup. Worker phase
  timings distinguish session cancellation, operation invalidation, and object
  deletion on the next production run.

Regression coverage includes a blocked readiness resolver, slow/coalesced reads,
late old-run responses, a 10,000-segment book with sparse cached audio, scoped
cleanup, bounded NATS concurrency, and an uncertain cleanup confirmation.
Production validation remains required for actual Vercel/Railway latency.

Local verification: 132 Vitest files / 662 tests passed, application and worker
type checks passed, production build and boundary/route-error/bundle guards
passed, and the final full Chromium/WebKit matrix passed all 24 cases with both
real-audio journeys. The EPUB test now waits for its asynchronously loaded
positive duration rather than sampling it once when the rendition first appears.
No playback assertions, browser projects, or worker-concurrency settings were
removed. Temporary stdout-only diagnostic configuration was removed afterward.

Follow-up investigation: rapid cancellation before the session-creation response
arrives produced aborted HTTP requests alongside queued synthesis in local logs.
Verify cancellation ownership across that boundary separately; this patch does
not change session-creation cancellation semantics.

### Step 28 — Playback cancellation and stalled-stream recovery

The production playback follow-up exposed three independent failure modes:

- Live sessions are now prepared inactive and enqueue no synthesis. The browser
  activates the exact session incarnation only after receiving and accepting the
  preparation response. Abandoned requests therefore remain inert, and a delayed
  pause/start from a replaced incarnation is rejected.
- Refill identity includes the predecessor generation run. Concurrent cursor and
  audio signals still collapse onto one idempotent job, while a later visit to the
  same cursor cannot reuse a partial job that stopped successfully on pause.
- The cursor heartbeat returns the current worker operation and retargets the
  operation-scoped SSE subscription when refill begins. This preserves exact-word
  timing and readiness delivery without adding another polling loop.
- A five-second local media-clock watchdog reconnects only when the existing SSE
  read model already proves enough contiguous cached audio is ready. It reopens
  the same canonical session at the current ordinal, preserving the cache and
  projected document time. Two unsuccessful reconnects pause with an actionable
  error instead of spinning or creating replacement sessions.
- The worker audio response uses byte-mode backpressure with a 64 KiB high-water
  mark; it no longer permits Node to queue sixteen whole segment buffers merely
  because an async generator yields Buffer objects.

Focused coverage locks cancellation before activation, incarnation ordering,
same-cursor refill identity, SSE operation replacement, and bounded same-session
media recovery. Local verification passed 133 Vitest files / 669 tests, application
and worker type checks, the production build and bundle/boundary guards, and the
complete 24-case Chromium/WebKit matrix with both true-audio journeys. Production
network validation remains the final deployment check for this step.

### Step 29 — Slow-provider runway and terminal stream recovery

Status: implemented and locally validated; production latency validation pending.

- Expected pause and supersession aborts no longer mark the canonical playback
  session failed. The worker re-reads generation ownership in its error path and
  treats an inactive, replaced, or removed live run as successful cancellation;
  genuine errors from the current active run still fail normally.
- A seek into uncached audio no longer moves the media element into that range.
  It updates worker intent and waits for the existing SSE seek layout to prove a
  contiguous start buffer, then reopens the same canonical stream directly at
  the target ordinal. This prevents WebKit from aggressively retrying a `409`
  URL while generation is still catching up.
- Terminal generation state is refreshed into the same SSE-owned read model.
  Media recovery detaches a failed source immediately rather than reconnecting
  it, and ordinary stalled-stream recovery now waits for twenty seconds of
  listening-time runway before its bounded same-session retry.
- Segment synthesis uses a bounded three-deep ordered pipeline. The existing
  provider `maxConcurrent` policy is still the only effective upstream limit and
  is coordinated across workers; the pipeline simply lets a provider configured
  above one build useful audio runway. Alignment remains one ordered lane, with
  the listener's earliest segment retaining timing priority.
- Self-host operation admission and generated-character thresholds remain off
  by default. Worker/resource scheduling and provider capacity remain enabled;
  the provider concurrency default is three and can be reduced for a strictly
  serial local TTS server.

Regression coverage pins cancellation classification, terminal recovery,
three-request bounded synthesis with ordered alignment, provider capacity, and
the complete maintained runtime seed. Local validation passed 145 Vitest files /
735 tests, application and worker type checks, the production and documentation
builds, route-error and compute-boundary guards, and the complete 24-case
Chromium/WebKit Playwright matrix including the true-audio journeys. Production
latency validation remains required.

---

### 27. Audiobook Export Reliability, Control, and Chapter Output

Status: implemented. Issue #148 reported exports that stalled, could not be
stopped or resumed, silenced the rest of a book after a local Kokoro crash, and
could not produce partial output. Reproduction against CPU Kokoro found these
causes, now fixed:

- Whole-document runs stopped silently when the 30-minute session TTL passed,
  leaving the session `running` behind a terminal operation. Only `failed`
  sessions restarted, so the export was stuck. Document runs now ignore the
  live-playback expiry and end only when finished, stopped, or superseded.
- Every start used one `document` operation key, so a start while a stopped run
  drained reused that run. Each start/resume now carries a fresh
  `generationRunId`; a superseded document run stops at its next segment.
- Export generation shared the interactive `tts_playback` execution slot
  (one per worker by default). One long export expired live playback and other
  exports behind it. Whole-document runs publish to their own
  `jobs.tts_playback_document` subject and consumer under the separate
  `tts_playback_document` compute action. A worker pulls only as many as that
  action may execute, leaving the rest in JetStream for any replica, and each
  run leaves one provider request free for interactive playback.
- Queued playback work cancelled by worker shutdown was NAKed on a
  `max_deliver: 1` consumer and stayed `queued` forever. It is now failed with
  `COMPUTE_WORK_NOT_STARTED`. An embedded worker that boots before the app now
  retries its policy fetch with a short backoff instead of running every action
  one at a time for a full refresh interval.
- A usage-limited run was marked `succeeded`, then artifact assembly failed on
  unsettled segments. The resolve route classifies it as `usage_limited` and
  resumable, and never builds a whole book from it.
- Provider-capacity waits (for example during a 429 cooldown) no longer consume
  segment attempts; timeouts are retryable, transient failures back off, and
  whole-document runs use at least a 120-second per-segment timeout. A stopped
  run releases its generating leases so a resume can claim them immediately.
- A worker killed mid-export (a redeploy) cannot release anything, and its
  resume is a new session incarnation. The resumed run waited out every lease
  the dead run held (segment timeout plus grace, 150 seconds or more) and its
  provider slots (five minutes), showing `generating` with no progress. A run
  now takes over any lease held by a different generation run of the same
  session, since only the session's current run may settle a segment, and
  provider slots use a short renewed lease. The audiobook routes report an
  unreachable worker as a retryable `503`, and a failed background refresh
  backs off and retries instead of opening an error dialog.
- Terminal error sidecars still become one-second silence, but an explicit
  `retry-skipped` start regenerates them; artifacts are reused only while their
  generated/skipped counts match the current sidecars.

Audiobooks are served from `/api/v1/documents/{id}/audiobooks`. `POST` starts one
(`retrySkipped` for a retry, `chapter` for one chapter), `POST .../lookup` reads the
state of given settings without creating anything, and `GET` and `DELETE` on
`.../{audiobookId}` read and stop a requested one. Each returns a server-classified
snapshot: generation state (`idle`, `preparing`, `queued`, `generating`, `complete`,
`stopped`, `usage_limited`, `interrupted`, `failed`) with its cause, per-chapter
progress from `POST /v1/tts-playback/exports/progress`, and artifact state (`none`,
`building`, `waiting`, `ready`, `stale`, `failed`). Progress is keyed by the cache
scope and plan rather than a session: export sessions expire, and without one a book
whose planned segments are all settled is reported `complete` instead of offering to
generate it again. Stop cancels the export session through
`POST /v1/tts-playback/sessions/:sessionId/cancel`, conditional on the generation run
the request observed so a stop racing a resume never cancels the replacement run;
cached audio is kept. A chapter artifact needs only that chapter's segments settled,
so it downloads while the rest of the book generates. Chapters are plan locator
groups shared with M4B markers; EPUB rows use TOC labels.

An export needs no browser open. `audiobook_requests` records what was asked for, and
`advanceAudiobook` (`src/lib/server/audiobooks/audiobooks.ts`) starts whichever step
is due, on a request and on the worker's `POST /api/internal/compute/limits/complete`
callback for a plan, generation or export operation. Status stays in worker
operations. It does not restart a stopped, failed or usage-limited run. A compute
limit at the final compile reports artifact state `waiting` and retries on the next
read or finished operation. The callback has no client IP or guest device ID, so a
guest's export compiles when they next have it open.

Plan discovery uses the worker's read-only `POST /v1/tts-playback/plans/resolve`;
reading an existing plan does not reserve admission again or re-enqueue a failed
plan. Audiobook commands serialize per owner/document, including formats sharing
generation, using a process queue with SQLite and an advisory transaction lock
with Postgres. Intent stores the generation operation reference, so session expiry
does not erase a failure or usage limit and silently resume synthesis. Operation
status remains worker-owned. A failed stale-artifact rebuild needs explicit retry.
Chapter Stop is rejected because a chapter must not cancel whole-book generation.

PDF layout's native ONNX session creation and inference run on one warm dedicated
thread, with the existing CPU budget and bounded PDF job scheduling. ONNX Runtime's
Node promise API calls the native implementation synchronously; running it on the
main worker event loop delayed unrelated plans, HTTP responses and event delivery.
Tensor input buffers transfer to the inference thread rather than retaining a
second full input copy. PDF parsing, artifacts and compute policy remain worker-owned.

The export sidebar is presentation over `useAudiobookExport`, which owns audiobook
requests and the operation SSE subscriptions (SSE only updates counters and triggers
a throttled snapshot refresh while open), one automatic file build per settled state
for settings not yet requested, and per-chapter downloads.

### Playback startup priority and audiobook artifact retention

Audiobook and interactive playback changes share a branch while retaining
separate lifecycle owners. Document generation verifies all cached sources and
does not await optional word alignment. Interactive generation starts with the
ordered generator's per-segment checks instead of scanning cached chapters.

The existing foreground SSE owner requests a bounded cursor window for audio
readiness and exact alignment. A complete cache overview begins only after the
media element reports `playing`; overview reads have a separate slower cadence
within that same owner's lifetime. Both read profiles feed one canonical grid.
Completed audio and exact timing are monotonic within a run/cache epoch, so a
late overview cannot erase newer cursor data. The stream anchor is an ordinal;
earlier duration discovery rebases document time without moving the media clock.
An accepted readiness snapshot starts or seeks audio without a redundant full
timeline request. Changed cursors supersede pending window reads while retaining
the independent overview. Cached seeks reuse the current media source only when
the browser has downloaded the target and it lies inside the contiguous generated
extent recorded when that source opened. Later readiness cannot validate old
silence padding. Other seeks reopen the same session stream at their ordinal.
Cached stream bytes do not await refill coordination; the cursor command starts
immediately and is awaited before waiting for missing audio and during stream
cleanup.

The read model retains completed audio sidecars even without alignment. Full
overviews discover newly cached ordinals but do not repeatedly fetch all
audio-only sidecars. Explicit cursor windows refresh missing word timing, and
cache epochs and explicit invalidation still bound reuse.

Audio response Content-Length remains deterministic: the plan estimate at a
slower worst-case speaking rate, so real audio that outruns the text estimate is
never cut off. The client ends playback at the last generated segment's exact
end instead of playing the trailing length padding. Direct
starts and `fromOrdinal` suffix starts perform no duration catalogue scan.
Nonzero byte ranges read the required prefix in batches of 32 to preserve exact
byte mapping; streaming still checks each source, emits frame-valid scaffolding
silence, and honors byte-mode backpressure. No durable aggregate index is needed.
The existing ten-second startup, twenty-second recovery, and refill targets are
unchanged. Browser startup phase timings and worker layout/first-byte logs support
bounded deployed comparisons without exposing text, credentials, or tokens.

Final MP3/M4B artifacts persist until explicit cleanup. Account export ZIPs keep
their seven-day expiry, and signed download links keep their independent
five-minute lifetime. Lookup/command acknowledgments can omit chapter scans,
while chapter details and artifact phases load visibly through the export owner.

Artifact assembly also works when reading filled the cache without an export
generation session, or that session expired. The worker validates the immutable
plan's document/version/reader scope and requires every requested sidecar to be
durably settled. Cache-epoch and generation-replacement checks remain active
through publication. Added pauses are stored in the same source audio and exact
durations; see `VOICE_CUSTOMIZATION.md` for their settings and timing contract.

Combined local verification passed 190 Vitest files / 1,053 tests, all 43
Chromium/WebKit cases including real playback with delayed metadata and a held
overview, application/worker type checks, the production build, and route,
compute-boundary, and server-bundle guards. Deployed latency measurements remain
the final production check.

### Seeks supersede stale in-flight synthesis

A cursor update does not supersede a running window that has not yet published
its satisfied boundary, so ordinary heartbeats never spawn one operation per
spoken segment. A seek was treated the same way: the old run stopped at its next
segment boundary, but only after its in-flight provider requests finished. On a
serial provider (two single-slot KittenTTS pods in production), the new run's
first request queued behind that unwanted audio, about 21 seconds of a measured
51-second seek.

A run generates in plan order, so the segment after its progress
`completedThroughOrdinal` (the highest ordinal it has completed or skipped) is
the one in flight. When that segment falls outside the moved cursor's window,
the cursor update supersedes the run (`playbackRunServesCursor`): a forward seek
past the run's frontier, or a backward jump of more than one ahead window. A
watermark already at `cursor + aheadWindow` is a run finishing its window and is
kept. The run-id change aborts its provider requests
through the existing generation-invalidation watch. A short skip within the
window, and a run that has completed nothing yet, keep the current run. A model
call that has already started still finishes on the provider. A queued one is
dropped only by a provider that stops on client disconnect, as KittenTTS-FastAPI
does from v0.2.2.

### Readiness without polling, and failed sentences

Readiness reads follow the operation's SSE snapshots only. A cursor heartbeat
used to request a timeline read after every response, and the projection loop
re-read the cursor window once a second while the playhead sat on a slot it
held as pending. Together these made a steady read loop during every generation
wait. The heartbeat now only retargets the operation subscription. The snapshot
dedupe key includes the operation id, so a refill run's first snapshot always
reads, even when its progress counters match the previous run's. Completed audio
changes `completedThroughOrdinal`, and new word timing changes `alignedCount`,
so the timing heal was redundant and is gone.

A client that holds the session's grid sends `rows=window` with its cursor
window. The route then returns only the window rows, marked
`readWindow.rowsOnly`, and `mergePlaybackGrid` overlays them onto the held grid
and recomputes positions. A whole-grid answer to a window read marked every
cached row outside the window pending, which the client then had to keep from
regressing. Requests without the flag, from a tab loaded before this change,
still receive the whole grid. The web route keeps a few parsed plan artifacts in
memory per instance, since a plan object key is immutable. The whole-document
overview is no longer read after every window read during playback. It runs when
media reports `playing`, when an operation succeeds, and when a snapshot
completes audio outside `[cursor, cursor + 64)`, such as backward padding or
document-extent generation.

A stream opened at a new position still supersedes a run that has not shown it
serves that position. But a continuation keeps the session's original
`generationStartOrdinal`, so the stream a seek opens at the run's own cursor also
looked like a reposition. In production that superseded the run the seek's
cursor update had just started, and the provider resynthesized its in-flight
segments. A stream reposition now keeps a run whose known watermark serves the
cursor (`playbackRunServesCursor`) and that will either reach the cursor next or
has already settled the cursor segment. A run that has completed nothing yet, or
that is past an unsettled cursor it will never return to, is still superseded.

A sentence the provider fails to synthesize has a terminal error sidecar, and
the audio stream pads its estimated slot with silence. The worker's segments
listing reports these as `erroredOrdinals`, and the grid marks them
`audioState: 'error'` with their estimated duration, matching the stream bytes.
`isPlaybackSlotPlayable` counts an error slot as playable silence for start
buffers, readiness deadlines, stalled-stream recovery, pending seeks, and
end-of-document detection. Seeking onto a failed sentence therefore proceeds
instead of expiring. A playback run no longer fails because its requested
segment failed. It fails only when that segment failed and nothing at or after
it completed, the case where a provider produces no audio at all (#148).

