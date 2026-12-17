# VibeVoice via an existing provider

- OpenReader #305 asks for local GPU VibeVoice Realtime 0.5B. Use the existing custom OpenAI-compatible provider over HTTP; don't bundle a runtime or introduce a new provider type.
- MLX Audio 0.6.11 reported HTTP 400 for a bare /audio/voices request and returned real preset IDs when given the model. Retain the existing probe for other servers and retry only model-aware validation errors.
- Verify model-aware discovery with a real local MLX Audio process and test playback using a known voice; preserve catalog behavior for other servers. The documented path is Apple silicon, not Windows, Linux, or built-in inference.
