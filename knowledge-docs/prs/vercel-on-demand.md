# On-demand Vercel deployments

- [x] Disable native Git-triggered builds for both projects.
- [x] Deploy web production for published stable releases; deploy docs on docs changes to main.
- [x] Provide explicit manual preview and production deployment targets, with production restricted to main ancestry.
- [x] Configure independent project-scoped OIDC deployment-only policies and repository identifiers.
- [ ] Validate workflow syntax, project dry runs, and release-event delivery; complete local deep review.
- [ ] Verify both OIDC token exchanges and dry runs after the reviewed reusable runner reaches main.
- [ ] Verify hosted PR checks, no automatic Vercel previews, and the post-merge docs deployment. Validate the manual workflow without spending on unnecessary test builds.

Do not merge before the deployment policies are configured and verified. The OIDC runner identity is pinned to main, so run the authenticated validation-only checks after merge. The docs configuration change will also trigger the first docs deployment. Fold durable details into CODEBASE_CONVENTIONS.md and remove this plan before merge.
