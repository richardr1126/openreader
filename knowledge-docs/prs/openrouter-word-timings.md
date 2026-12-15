# OpenRouter Fish Audio word timings

- Build on #298's provider timing pipeline. Request word timings for documented
  Fish models on OpenRouter only for new document audio; leave audio-only
  calls and saved document audio keys unchanged.
- Keep provider routing/privacy settings and use Whisper when timing data is
  absent or incomplete, a timed route is rejected but audio-only works, or the
  input requires multiple upstream requests.
- Verify the final patch on main after #298 and #299, including worker storage,
  focused provider tests, Vitest, and Playwright. Check real OpenRouter playback
  with S2.1 Pro Free and S3 Pro Free if a test account is available. Local
  CodeRabbit before opening; recheck CI and review findings on the PR.
