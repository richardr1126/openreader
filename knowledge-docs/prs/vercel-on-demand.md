# On-demand Vercel deployments

- [x] Disable native Git-triggered builds for both projects.
- [x] Deploy web production for published stable releases; deploy docs on docs changes to main.
- [x] Provide explicit manual preview and production deployment targets, with production restricted to main ancestry.
- [x] Validate workflow syntax, project dry runs, and release-event delivery; complete local deep review.
- [ ] Configure and verify independent project-scoped deployment credentials.
- [ ] Verify hosted PR checks, no automatic Vercel previews, and the post-merge docs deployment. Validate the manual workflow without spending on unnecessary test builds.

Do not merge before the deployment credentials are configured. Fold durable details into CODEBASE_CONVENTIONS.md and remove this plan before merge.
