# Plugin marketplaces

Use `capshelf marketplace` when the user wants to group canonical data-repo
skills into a Claude/Cowork or Codex plugin. Claude and Codex are independent
targets: always pass `--target` for mutations and do not mirror membership
unless the user asks.

Marketplace/plugin identities are kebab-case and `plugin create` requires at
least one canonical skill. Codex installation policy values are
`NOT_AVAILABLE`, `AVAILABLE`, and `INSTALLED_BY_DEFAULT`; authentication
policy values are `ON_INSTALL` and `ON_USE`. Target-inapplicable options are
errors. Validation JSON contains target-labeled configuration, projection,
source-path and file/byte accounting, known Cowork limits, and structured issue
objects. An explicit `--cowork-url` is a user assertion and produces a warning;
strict validation therefore refuses it unless the support can be classified
from the repository origin.

Run `marketplace validate` before publication. After direct Codex definition
or selected-skill edits, run `marketplace sync --target codex --dry-run
--json`, review source and generated diffs together, then sync and commit them
together. Sync never stages or commits. If it refuses because an affected
projection path is dirty, surface every path and get permission before using
`--yes`. With the capshelf-owned clone, a marketplace mutation commits in a
worktree and pushes after consent, like `promote`. Ask the user before you
pass `--yes`. With a data repo path the user chose, it makes one local commit
and never pushes.

For local handoff, `marketplace plugin pack <name> --target claude --output
<outside-path>.plugin` builds a Cowork upload, while the data repo itself is
the primary local Codex marketplace. Stop after printing the runtime handoff:
do not register a marketplace, upload/install/refresh a plugin, restart an
app, or edit a runtime cache unless the user separately asks for that runtime
action.

Canonical skills have no Capshelf data-repo rename/delete command. If the user
renames one directly, update every Claude and Codex membership in the same Git
change, sync Codex, and validate both targets. Remove every membership before
deleting a skill; dangling refs intentionally block validation, sync,
packaging, and further marketplace mutations.
