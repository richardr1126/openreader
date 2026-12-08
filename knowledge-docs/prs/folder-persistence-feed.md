# Keep folder persistence independent of release banners

Remove the unrelated iOS beta banner assertions from the folder journey and mock extension availability so a public release cannot affect it. Keep the separate extension rollout test unchanged.

Before merging: verify Chromium and WebKit in CI, review the PR checks and comments, and remove this temporary plan.
