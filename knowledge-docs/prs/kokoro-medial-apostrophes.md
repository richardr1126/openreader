# Kokoro medial apostrophes

- Problem: English Kokoro silently drops unknown words or prefixes such as
  "Gand'alf" and "Zorva'nel"; an acute accent or backtick substituted for
  an apostrophe in a contraction also changes the spoken output.
- Normalize the two malformed medial apostrophe characters only for
  English phonemization; restore the original token spelling for timings.
  In the unknown-word letter-to-sound fallback, join name components with
  two or more letters on each side of the apostrophe. Preserve dictionary
  lookup, normal contractions, possessives, quotes, and short name prefixes.
- Verify with targeted Misaki tests in both dialects, regenerated data
  from the pinned production dictionaries, and the compute-worker suite.
  This changes future synthesis only; no cache invalidation or schema change.
- Before merge, verify hosted CI and remove this plan. Durable details are
  recorded in the Misaki provenance document.
