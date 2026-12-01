# Outdated code sweep

Planned on a branch named `outdated-code-sweep`.

The owner is open to a sweep for outdated code (2026-11-30). Nothing is
off-limits for review, the v4 surface included. For each candidate, recommend
remove, keep or replace, and give the reason. Only change something when:

- released v4 data and the documented v4-to-v5 upgrade still work, or the
  change updates that guide, the bootstrap notice and the env reference
  together;
- released v5 stored data keeps working without a migration the owner hasn't
  approved;
- a self-hoster relying on the old path gets a clear startup or admin message
  (preflight, **Settings → Admin → Maintenance**), never a silent break or a
  confusing UI.

Start with the entries in `CLEANUP_FINDINGS.md` and the **Keep** rows of the
compatibility register in `CODEBASE_CONVENTIONS.md`, checking each removal
condition against the code. Then look for code nothing reaches: unused exports, settings or env
variables nothing reads, and comments or docs describing mechanisms that are
gone. Delete what you remove.

Before merging, fold the decisions into `CLEANUP_FINDINGS.md` and the register,
and delete this file.
