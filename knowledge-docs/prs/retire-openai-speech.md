# Retire direct OpenAI Speech generation

- The official Speech API model family retires January 6, 2027. Do not add Realtime or contact the retired API.
- Keep provider rows, settings, model/voice IDs and saved cache identities unchanged. Guard direct generation by actual official endpoint, not by slug, brand or model ID; a genuine compatible server remains supported.
- Do not seed or create a direct official provider. Retain legacy rows for cached playback and expose retired status to settings and API clients. Add replacement as a new provider; no silent switching.
- Test generation refusal before quota or metadata mutation, cached audio adoption and compatible-host behavior, including fake authoritatively local endpoints, plus provider picker/seed/API behavior. Rebuild published API schema snapshots and the compute worker contract.
