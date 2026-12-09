# Resolve effective models before caching audio

Follow up #294 without changing saved provider settings. A request with a blank
model should use the active provider's model in its playback/cache identity.
Keep explicitly selected model keys and existing audiobook requests unchanged.

- Verify a non-Fish default change with red/green cache and audiobook coverage.
- Check built-in defaults, missing providers, and provider-ref normalization.
- Run the full test suites and build before opening the PR. Fold durable
  behavior into TTS provider docs; remove this plan before merge.
