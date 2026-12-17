# One stored audio format and accurate audiobook chapters (#304)

## Agreed boundaries

- Accept supported audio from TTS independently of the storage choice. MP3
  stays the default with the same cache identity and object address. Keep
  **one** stored copy of each newly generated audio segment in the format the
  user chooses. No second stored playback rendition or background rewrite of
  old caches. The PR scope includes WAV and Ogg/Opus alongside FLAC; they
  must not be silently dropped just because the FLAC path is ready first.
  Ogg/Vorbis is separate from Ogg/Opus and remains an input compatibility
  case, not an additional storage choice assumed by this plan.
- For the final audiobook, copy compatible packets and add chapter markers
  when the export target and speed allow. Otherwise encode once to the
  requested target. No unconditional AAC encode.
- Test the reader's real progressive playback, seeks, speed changes, and word
  timing in Safari and Chromium for each selectable format. Verify matching
  provider output is not re-encoded unnecessarily, and test skipped/failed
  segments and chapter accuracy in a downloaded export. If a test invalidates
  this design, bring back the evidence before changing the design.

## First checks (2026-12-15)

- The current export counted skipped segments as 1,000 ms while it wrote
  40 MP3 frames (1,044.898 ms). A three-chapter book with 16 skips drifted up
  to 738 ms at 1x and 479 ms at 1.5x. Counting emitted frames and retaining
  fractional segment times until chapter boundaries reduced observed error to
  20 ms or less on the same fixture. Test markers against decoded cues, not
  merely against values written to FFmetadata.
- Real Safari 27.2 and Chromium played and sought in complete files served
  with HTTP byte ranges for FLAC, WAV, and existing CBR MP3. The tested
  Chromium build did not open ALAC in M4B. A completed-file seek is not a live
  stream test; no codec is selected based on that result alone.
- A separate progressive prototype packet-copied FLAC into fragmented MP4.
  Safari and Chromium both played the first two fragments, then jumped to
  about 16 seconds using only three target fragments, without downloading
  the intervening audio or requiring another encoding. This is a browser API
  proof of concept, not a test of the existing OpenReader reader.
- A second prototype used independently generated FLAC segments and the
  actual OpenReader playback-grid projection. In Safari and Chromium,
  playback started on segment one, a seek landed on the second word of
  segment three, and playback at 1.5x advanced to the third word. Neither
  browser fetched segment two. The full reader UI, session/worker path,
  and alignment generation were not exercised.
- The local reader hook now opens packet-copied FLAC through the worker’s
  existing signed session route and checks the codec in the segment
  metadata. With the real hook and worker route running against generated
  fixtures, Chromium and foreground Safari both played, sought to the right
  highlighted word, resumed at 1.5x, and sought back. The earlier hidden-tab
  Safari run throttled the highlight updates. No settings UI or provider
  generation path has been enabled.
- In the format comparison, both browsers streamed and sought independently
  buffered FLAC and Opus fragments. Safari alone did so with PCM packaged
  from WAV, and neither supported the tested Vorbis fragmented path. All
  three complete source files (WAV, Ogg Opus, Ogg Vorbis) played in both.
  The first Opus experiment also showed that naive concatenation
  of independently encoded Opus segments introduced about 6.5 ms of extra
  samples in a short fixture. That is a transport problem, not a reason to
  rule out Opus storage.
- As a second transport check, Chromium and Playwright WebKit each decoded
  two standalone WAV or Ogg/Opus clips, scheduled them consecutively, and
  rendered exactly 576,000 samples at 48 kHz. The rendered samples exactly
  matched the two decoded inputs, including at the join. This is an offline
  browser fixture, not yet the reader's live transport. The next test must
  preserve the existing playback clock and word timings across actual
  independently encoded sentences, including after a seek.

## WAV and Ogg/Opus implementation order

1. Use one bounded queue for standalone fragments. Decode complete segments
   individually so the Ogg pre-skip and end trim apply to each segment. Keep
   format-specific code at the worker byte/metadata boundary, not in the
   reader's seek or highlight logic. A skipped slot should schedule silence
   for its canonical duration; an unready slot should buffer, not skip.
2. Measure actual decoded duration against worker metadata. Verify late seeks,
   highlight clocks, rate changes, and backward seeks without decoding the
   whole book. Exercise Safari's user-gesture and background playback paths.
3. Preserve matching provider payloads when valid. Encode only to the selected
   stored format for mismatches or when multiple responses require joining.
   Keep one object per generated segment and cover mixed-format export using
   decoded chapter cues, not just container metadata.
4. Expose formats only after the serving worker's actual encoder/muxer and
   browser decoding are verified. MP3 defaults and existing caches do not
   change. Packaging or browser limits must be visible rather than silently
   converting a chosen format.

### Native handoff check

- The worker now serves signed WAV and Ogg/Opus bytes without transcoding or
  writing another object, and keeps the format in the seek timeline. A
  format-specific FFmpeg probe reports WAV/Opus separately from FLAC.
- Reusing one audio element for a pre-fetched Blob still took 64 ms (WAV)
  and 8 ms (Opus) to resolve play in Chromium, and 186/100 ms in Playwright
  WebKit. In the same fixture, preloading a second native audio element
  reduced the measured handoff to under 3 ms for both formats and browsers
  at 1.5× with native pitch preservation. This measures play promise timing,
  not the audible seam; verify output and the same gesture's ability to
  start both elements in installed Safari before enabling this path.
- For Opus, the native element initially reported 720 ms for a 700 ms
  sample and settled near 714 ms in WebKit. Use the worker's trimmed sample
  count as the canonical segment duration, not the element's reported
  duration; the live playhead must re-anchor per segment rather than adding
  these discrepancies at each handoff.
- Three independently written 44.1 kHz mono FLAC clips were packet-copied into
  MP4 and Matroska containers with chapters. Decoded PCM hashes matched the
  concatenated inputs exactly. Chapters were at 0.0, 1.5, and 3.0 seconds.
  That proves lossless packaging, not audiobook-player compatibility.
- A longer packet-copy fixture was tested in VLC, using chapter-navigation
  commands rather than direct time seeks. Both containers landed at 0, 8,
  16, and then back to 0 seconds. Other audiobook players remain untested.
- The installed macOS Desktop FFmpeg could packet-copy FLAC into fragmented
  MP4 without encoding, but could not encode or store native FLAC. The local
  packaging recipe and smoke tests enable and verify those operations for
  new builds. The currently published manifest is unchanged. A new packaged
  binary is still needed to generate the stored FLAC copy on Desktop.
- The local TTS compatibility patch remembers unsupported explicit format
  requests independently. An MP3 rejection does not suppress later WAV
  requests, and unusable payloads do not seed that fallback preference.
- A loopback OpenAI-compatible TTS server returned WAV and native FLAC.
  The opt-in custom endpoint spike wrote one FLAC file per segment. WAV
  decoded to identical PCM after storage; source FLAC was reused byte for
  byte. The same text's original MP3 generation cache still hit without
  another provider call. The actual signed read route and reader hook played
  these files in Chromium and Playwright WebKit, with seek, speed, and word
  checks passing and no requests for the intervening segment. The files were
  written by the harness, not by the production playback worker. No app
  setting is wired. Google/OpenRouter multi-piece requests still use the
  legacy MP3 assembly internally and are not part of this lossless test.
- A follow-up harness marked the middle of three eight-second slots as a
  terminal error. At 1.5× the FLAC prototype stopped at 7.85 s in Chromium
  and 8.00 s in Playwright WebKit, even though the third slot was ready.
  Only the first file was fetched. The fragment pump waits on the error
  row instead of crossing it. Verify contiguous playback with no second
  stored rendition, no highlight on an error slot, and correct audio and
  word timing after it. Also cover a deep start, a blank filtered passage,
  and Kokoro's own timings without MP3 encoder delay. If connected apps
  inherit the new setting, test the installed extension separately: its
  audio element uses the existing worker stream directly.
- The local gap fix generates a temporary, codec-compatible silence fragment
  for a terminal error using the existing timeline's duration estimate.
  This does not save another object and does not affect pending/generating
  slots or the MP3 path. The same three-slot test now reaches the third
  sentence without a seek in Chromium and WebKit at 1.5×. Word highlighting
  stays clear during the gap and resumes on the third sentence. This test
  uses the real playback hook and signed worker route with fixture states;
  it is not a full-reader or installed Safari test.
- Normal worker and full-reader QA passed for one short text document
  per format in Chromium and Playwright WebKit. Both paths used the same
  local speech WAV. Each document had one audio object; FLAC decoded to
  exactly the source PCM and the earlier MP3 object did not change.
  The browser needed CORS on the signed fragment endpoint; it sends no
  cookies. The temporary test-only format toggle was removed. This
  confirms basic app playback, not continuous playback through a real
  provider failure, live Kokoro highlighting, or audiobook export.

## Next proof before wiring a setting

1. Integrate a time-indexed fragment prototype without the current fixed
   bitrate-byte assumption. Verify the existing reader behavior: start
   before the whole book is ready, seek forward/back, keep gaps and
   highlighting aligned, and change rate without fetching unrelated audio.
   Reuse the current MP3 fast path for unchanged MP3 caches.
2. Test actual chapter jumps in the intended audiobook players, including
   mixed legacy cached inputs, skipped segments, chapter-only downloads,
   and non-1x speed. A compatible stream-copy target must preserve PCM;
   an incompatible target must be encoded only once from decoded inputs.
3. Then select supported storage choices. Address cache identity and scope,
   actual codec/sample counts in metadata, quota, cleanup, and upgrade paths
   before changing persistence. Packaged Desktop/Docker FFmpeg capability
   must be verified; the stripped build currently lacks FLAC encoding and
   muxing even though local system FFmpeg supports them. A schema change,
   default change, or fallback design isn't authorized by the spike.

## Full reader gap and local checkpoints

- Full OpenReader on its disposable Playwright stack, not a playback harness:
  the fixture speech server rejected the middle of three segments. Chromium
  and Playwright WebKit both got a transient FLAC silence fragment and
  continued to the third sentence with word highlighting, without a seek.
  This was a controlled provider failure, not an installed Safari or live
  third-party provider run. The test-only opt-in was removed afterward.
- MP3 chapter frame counting and FLAC playback groundwork are separate local
  commits. The new LGPL FFmpeg build recipe now requires a lossless encode,
  packet-copy playback remux, and a correctly sized silence fragment. The
  expanded operations passed against local FFmpeg; the current packaged macOS
  binary still passes the legacy checks only. No new binary was published.
- Provider storage now keeps split Google/OpenRouter pieces separate until
  they are decoded and joined for one final FLAC encode. It also preserves
  complete provider word timings without MP3 priming. OpenRouter PCM and
  timed Fish-over-OpenRouter are covered with synthetic upstream responses,
  not live credentials or full-reader tests on each provider.
- The worker exported a mixed FLAC/MP3 fixture with a skipped segment to
  real M4B files and verified the chapter boundaries at 1× and 1.5×. Mixed
  inputs are decoded in bounded batches to a temporary PCM stream before
  one final encode. The MP3-only copy path is unchanged. Full export UI
  and actual audiobook-player chapter navigation still need verification.
- Rebuilt Linux ARM64 LGPL FFmpeg locally with the additional assembly
  filters and PCM support; the packaged smoke passed. All 2,279 Vitest tests
  passed. No published binaries, pins, or releases changed.

## Format setting and end-to-end checks

- The reader's stored-format setting is now backed by the same saved request
  when preparing and starting playback. MP3 remains default with unchanged
  cache identity. FLAC becomes selectable only when the browser reports
  FLAC fragment support and the actual worker FFmpeg can assemble, remux
  and decode it. The currently shipped macOS FFmpeg correctly reports no
  support; package recipes have changed, not the published pins.
- Both Chromium and Playwright WebKit passed the UI format selection check:
  one stored file, sample-identical FLAC and unchanged MP3. Both downloaded
  and decoded a real M4B with FLAC storage, without a second narration copy.
- Standard Chromium/WebKit matrix: 151 passed, two skipped at the
  format-setting commit. An additional full-reader check passed after the
  intentional-silence change: 24 kHz mono, skipped citation, then 48 kHz
  stereo. The citation never reached the provider, and both browsers
  resumed word highlighting and returned to Play.
- Installed Safari cannot open an automated session with its current
  settings. No browser settings were changed. Installed Safari full-reader
  verification is distinct from the Playwright WebKit checks.

## Worker rollout and fragment rendering

- Standalone FLAC remuxes, FLAC gaps and Opus gaps share a two-slot,
  per-worker render budget. Stored WAV/Opus bytes and WAV gap streaming are
  not rendered. A render times out and aborts after 20 seconds; its slot is
  not released until the process exits. Saturation returns a retryable 503.
- Use a coordinated cutover for an external worker pool. The old worker
  serves only progressive MP3, and its 1× MP3 exporter copies bytes without
  inspecting the stored codec. On a shared queue, updating the API host
  alone does not retire old consumers. Drain and replace the old pool before
  enabling the new app, and drain or cancel new-format jobs before rollback.
  This is a deployment constraint, not runtime support for mixed versions.
