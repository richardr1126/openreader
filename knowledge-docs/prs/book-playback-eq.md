# Book playback EQ

- Keep the existing account EQ as independently inherited defaults. Store optional overrides in document settings, explicitly distinguishing false and 0 from absence.
- Reuse the reader-only settings PATCH path; no speech save or playback identity changes. Preserve EQ across unrelated document writes and delayed bootstrap snapshots.
- Preview edits on the current reader only, coalesce slider saves, and offer clear field and group resets. Verify two books, global changes, reset, reload and real playback in both browsers.
- Keep write ordering across remounts and scope bootstrap commit reconciliation to the account/document query lifetime. A save from a departed reader must not be overwritten by an older bootstrap response that arrives later; later fresh reads may replace the value normally.
- Serialize all reader settings acknowledgements (speech PUT, presentation and listening EQ PATCH) by account/document before publishing their authoritative settings. EQ coalescing stays in the control preview; the one settings writer releases idle queue entries.
- Bound each settings attempt to 30 seconds. If its acknowledgement is lost, replay once with the same client revision; a later write uses a strictly newer revision so a delayed older request cannot overwrite it. Surface uncertain outcomes and release the queue.
