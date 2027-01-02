# TTS Providers and Personal Voices

How OpenReader talks to each external speech provider, and how personal
(cloned) voices are stored and used. Playback, caching and alignment are owned
by `PLAYBACK_ARCHITECTURE.md`; this document covers only what differs per
provider. The Swift app has its own provider document; behavior shared with it
is noted where it constrains the web app.

## Rules for every provider

- Credentials stay encrypted with the app-owned key. The worker obtains them
  from the authenticated credential broker at execution. Jobs, events, browser
  settings responses, logs and artifacts never contain a key.
- Model, voice, effective Instructions and synthesis options are part of the
  audio identity, so different output settings never reuse the wrong audio.
  Empty Instructions leave the identity unchanged.
- For incoming storage/cache and audiobook requests with a blank model, the
  app resolves the provider's effective model before building the audio key.
  Explicit model keys remain unchanged. A legacy request using the old blank
  key may generate audio again rather than reuse audio of unknown model origin.
- Unsupported model IDs fail locally. A failed or free request never
  substitutes a paid model.
- Requests refuse redirects, bound response size, respect `Retry-After`, keep
  the selected model across retries, and stop on cancellation or deadline.
  Errors expose the HTTP status, never the upstream body.
- Provider audio goes through the shared normalization, alignment, pause,
  cache and export paths.

## Fish Audio

- `POST https://api.fish.audio/v1/tts/stream/with-timestamp` with bearer auth
  and an explicit `model` header; MP3 output, bounded to 32 MiB per request.
  Fish's word timings align the passage; Whisper runs only when a response
  arrives without timings for every text chunk.
- Models: `s3-pro-free` (default for new setups), S3 Pro, S2.1 Pro, S2 Pro and
  Drama 3. `s2.1-pro-free` stays selectable, and setups that relied on it as the
  default keep it (migration 0032). S1 is retired: saved S1 selections fail locally
  without changing saved audio identity.
- Voices: five curated public references, Sarah (default), Energetic Male,
  Adrian, Delia and Sheila. Names are presentation only; selections, previews,
  synthesis and cache keys use the reference ID. Custom reference IDs remain
  available. A saved `default` selection omits `reference_id`, and Automatic
  stays at the bottom of each model's list. Browsing Fish's public library is
  out of scope.
- Native speed uses `prosody.speed`, 0.5 to 2.0.
- Instructions (S3, S2.1, S2, Drama 3): each outbound piece gets one normalized
  square-bracket direction prefix after speech-text filtering. The original
  passage stays the source for rendering and alignment.
- Fish never speaks square-bracketed text, so document playback sends brackets
  in the passage as spaces, also for Fish models through OpenRouter. `/speech` sends text as written, so callers keep
  Fish's own inline tags. Parentheses are spoken and stay.
- Provider checks use Fish's voice metadata endpoint. Metadata access does not
  prove generation credit or model entitlement.
- API: [Fish Audio text-to-speech](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech).

## Google AI Studio

Google AI Studio replaced DeepInfra (migration 0025 removed DeepInfra rows and
any installation default pointing to them; old keys, models and voices are
never converted, and cached audio is kept).

- Provider ID `google-ai-studio`. Models `gemini-3.8-flash-tts` (default) and
  `gemini-3.8-flash-lite-tts`, both with the 30 Gemini presets (default
  `Zephyr`), custom voice IDs and Instructions, and no numeric native speed.
- `POST https://generativelanguage.googleapis.com/v1beta/interactions` with
  `x-goog-api-key`. Transcript text goes in the text content; Instructions in
  `speech_metadata.style`. Request WAV at 24 kHz with `store: false`.
- REST audio is the final audio content in `steps` of type `model_output`
  (`output_audio` is only an SDK convenience). Require a completed status and
  valid WAV, bound JSON, base64 and decoded audio, and split long input at the
  provider boundary.
- API: [Gemini speech generation](https://ai.google.dev/gemini-api/docs/speech-generation).

## OpenRouter

- Discover models with
  `GET https://openrouter.ai/api/v1/models?output_modalities=speech` and
  synthesize with `POST https://openrouter.ai/api/v1/audio/speech`. Model IDs
  are used verbatim, including variant suffixes such as `:free`. Default:
  `fish-audio/s2.1-pro-free:free`. A catalog refresh never silently changes
  saved selections, favorites or cached audio when entries disappear.
- Capabilities resolve per provider, model and endpoint. One resolved contract
  drives both visible controls and request validation. The catalog's
  `supported_parameters` is empty for every speech model and there is no
  Instructions flag, so documented model rules fill the gaps; unknown values
  never masquerade as confirmed support or hide a usable model.
- A free variant's `links.details` points at the unqualified model, which
  lists no endpoints. Look up `/api/v1/models/<id>:free/endpoints` instead;
  never read the empty list as the free model being unavailable.
- Provider options nest under `provider.options` by provider slug. Changing
  models never forwards settings the new model does not accept.
- Instructions are shown only for models confirmed to support them and are
  sent in the top-level `instructions` field (OpenRouter applies Fish's
  prefix itself, so the native Fish prefix is not added).
- Voices come from `supported_voices`. A null list (all OpenRouter Fish models
  and `bytedance-seed/seed-audio-1-0`) means no presets: Fish models reuse the
  native Fish references. Both families also offer Automatic, because they
  accept a request with no voice. Custom voice IDs are kept where accepted.
- Unsupported synthesis speed is omitted; the player speed still applies.
- Document playback requests word timings for Fish S2 Pro, S2.1 Pro (paid and
  free), and S3 Pro Free on OpenRouter. Usable timings are saved with new audio; missing or
  incomplete timings and passages split across upstream requests still use
  Whisper. Existing saved audio, voice previews, and `/speech` are unchanged.
- Guide: [OpenRouter TTS](https://openrouter.ai/docs/guides/overview/multimodal/tts).

## Official OpenAI Speech retirement

The official Speech API models (`tts-1`, `tts-1-hd`, `gpt-4o-mini-tts` and its
dated snapshots) retire January 6, 2027. The existing direct provider ID and
catalogue remain readable for saved provider/model/voice identity. Do not
offer or seed a new official configuration, change existing provider rows,
select another provider automatically, or change narration cache keys.

The shared retirement policy checks the resolved endpoint (including an
omitted URL previously falling through to the SDK default), not the model ID,
slug or display name. OpenAI-compatible servers with their own base URL
continue to work. The worker rejects the official endpoint on missing-audio
synthesis and preview/speech before quota/lease use; existing cached segments,
metadata, and exports are untouched. Public provider discovery marks retired
records, and the app retains the current retired selection but does not offer
it as a new choice. Add a replacement as a separate provider to avoid mixing
new audio into the old narration identity.

## Personal voices (cloning)

Available for native Fish Audio and for OpenRouter endpoints that advertise
`supports_voice_cloning`. It is a free OpenReader feature on web (the Swift
app keeps its Pro gate); provider usage charges are separate.

**Picker and editor.** The shared voice picker shows Your voices, with a
dashed Create your own voice / Add another voice card, above Built-in voices.
The editor records or imports a clip, reviews and trims it to 1 to 15.9
seconds (recording tips suggest 10 to 15; some engines need at least ten),
then takes a name, a transcript and a permission confirmation. A recording
prefills the transcript with the read-aloud passage; an import leaves it
empty. Fish requires the transcript; OpenRouter makes it optional. Row options
offer Rename and a confirmed Delete. Deleting the selected voice removes the
row and selects a preset immediately, without waiting for a catalog refresh.
The settings picker checks capabilities against its resolved displayed model,
not a stale saved model ID.

**Storage.** One private JSON object per voice at
`cloned_voices_v1/users/<encoded user ID>/<UUID>.json`, with the same S3
encryption policy as other private artifacts. The CRUD API takes the user from
the session, never from the caller, returns metadata only, and bounds bodies,
WAV format, duration, transcript, name, provider responses and library size.
User-storage cleanup removes these objects, and a guest-to-account claim moves
them before preferences. No SQL table is involved.

**Execution.** Neither provider gets a saved voice model: both clone from the
private sample on each synthesis. Fish sends `references` with binary WAV in
its documented MessagePack request; OpenRouter sends inline
`input_references` and omits the preset `voice`. (Fish's saved-model API
rejects free-tier accounts, while the stateless reference path works on the
same key.) The worker loads the sample only at execution, so audio bytes never
enter preferences, jobs, SSE or logs.

**Identity.** A clone is `clone:<UUID>`, bound to provider configuration and
model. Renaming does not regenerate narration; the reference digest also keys
the process-local synthesis cache. Reference resolution is lazy, so cache hits
never need the sample, and deleting a voice leaves its generated narration
intact.

Sources: [Fish reference audio](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech),
[Fish MessagePack transport](https://github.com/fishaudio/fish-audio-python/blob/main/src/fishaudio/resources/tts.py),
[OpenRouter voice cloning](https://openrouter.ai/docs/guides/overview/multimodal/tts#voice-cloning).
