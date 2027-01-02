# Misaki TypeScript port: provenance and modifications

`../misaki/` is a TypeScript port of the Misaki Swift sources vendored by the
OpenReader iOS app (`OpenReaderKit/Sources/Misaki`), which came from
kokoro-swift commit `20bf04c506e913ff129d7d2229398180ba24c690`, itself a port
of hexgrad/misaki. Apache-2.0; see `LICENSE.txt`. This file records the
changes, per section 4(b).

## Inherited from the iOS port

These were already in the Swift sources and are kept unchanged. The iOS
`PROVENANCE.md` gives the full reasoning.

- `tokenize` glues an apostrophe onto the word it touches ("Richard's").
- An intra-word hyphen is tagged `HYPH`, so compounds are not read with a pause.
- Symbols the lexicon can name (`&`, `%`, `+`, `@`) get past the punctuation
  branch.
- A failed lookup is retried with diacritics folded ("café"), and with the
  few Latin letters that have none spelled out ("ß" as "ss").
- A unit abbreviation after a number is expanded ("5 km").
- A known word with a contracted auxiliary ("should've", "that'll") is read
  as the word plus the ending, where spaCy would have split it upstream.
- A word that no dictionary holds goes to `LetterToSound` instead of espeak,
  spelled the same folded way, with rules for the voice's own dialect.

## Made in this port

- **Hindi.** The shared learned frontend also reads Hindi, with spelling rules
  applied to Unicode code points so vowel signs and conjuncts match the offline
  trainer. The original text, including Devanagari digits and danda, remains in
  tokens for highlighting. Numbers use lakh/crore grouping. The Hindi table is
  learned from the Tatoeba Hindi export, excluding the held-out parity corpus,
  with Kokoro 0.9.4's reference readings. Like the Spanish, Italian and Portuguese
  tables, it is downloaded separately and attributed to Tatoeba under CC BY 2.0 FR.
  The trainer preserves `r.` sound notation when removing punctuation; the
  revised Hindi table improves held-out parity to 86.9% exact / 0.98% PER
  without changing the training corpus or runtime frontend.

- **Tagging.** Node has no `NLTagger`. `tagger.ts` splits words the way the
  Swift code expects and asks `compromise` (MIT) for each word's part of speech,
  mapped to Penn tags by character offset. compromise's own tokens are not
  used. A compromise participle maps to `VBN`; the mapping is specific to compromise. Tagging
  can therefore differ from iOS on heteronyms ("read", "live") in some
  sentences.
- **Dotted abbreviations.** A dictionary entry ending in a full stop ("Mr.",
  "Dr.", "etc.") keeps its full stop when whitespace follows, as spaCy's
  tokenizer exceptions do upstream. The phonemes match iOS.
- **Initialisms.** `getNNP` promotes the last secondary stress (upstream's
  `rsplit`). The Swift port promotes the first.
- **Unknown marker.** The engine builds `G2P` with `unk: ''`, as Kokoro's
  `KPipeline` does. An unresolvable token ("St.", "Ft.") is silent rather than
  marked.
- **Numbers.** `NumberToWords` uses `BigInt` for the large scales. The output
  is unchanged.
- **Medial apostrophes.** English speech normalizes grave/acute accents between
  letters and removes medial apostrophes only in the spelling fallback for
  unknown names with at least two letters on each side. The original token
  text remains available for word timings and highlighting; matched source
  spelling is carried through retokenization and merges so an earlier skipped
  character cannot shift a later word's timing text.
