# Lock version migration

The current lock version is 5, for every project. Version 5 is version 4
plus the `plugins` kind. Locks written before version 4 identified an item
by a hash of the data repo working tree. Version 4 identifies it by the
item's committed Git tree. One lock file carries one version, so the
conversion is an explicit command instead of a side effect of the next
write.

On a project whose lock is version 2, 3, or 4, **every command that writes a
lock refuses with exit 3**. These are `add`, `rm`, `update`, `revert`,
`promote`, `share`, `move`, `keep-local`, bundle installs, and `init`. The
refusal reads:

```text
✗ this project's lock is version 4; capshelf add writes lock version 5
  Convert the project and local locks first: capshelf lock migrate (preview it with --dry-run).
```

From version 4 the conversion changes only the version number. It copies
every entry, needs no data repo, changes no installed file, and asks
nothing. Run it, then commit the project lock. The rest of this section is
about a version 2 or 3 lock.

`status`, `ls`, `show`, `search`, `get-path`, and `apply` keep working against
the old lock. Because `status` does not print the lock version, read the
`version` field of `.capshelf/capshelf.lock.json` when you must know it before
a write. Read it only; do not hand-edit it.

Convert in two steps:

```bash
capshelf lock migrate --dry-run   # plan the complete migration, write nothing
capshelf lock migrate             # convert both lock files in one transaction
```

The default conversion **selects no new content**. For each entry it re-derives
the pin from the commit that entry already names and keeps `appliedAt`,
`needs`, `label`, and the keep-local marker unchanged. A recorded hash that
disagrees with its own commit is reported as `repaired legacy identity`. The
project lock and the clone-local lock convert together or neither does. On a
project that is already current the command prints `✓ already version 5` and
exits 0, so it is safe to run when unsure.

An entry whose source commit is unreachable, or whose committed content is
missing or filter-refused, blocks the run. Every blocker is reported in one
pass, the command exits 3, and no lock or installed file changes. Prefer the
non-destructive fix: restore the commit (`capshelf update` fetches, or push the
clone that holds it), then retry. The repair flags are the user's decision, not
yours:

- `--repin <ref>` re-pins a copy item or subagent to its **current** committed
  source and re-materializes it. That is an update, not a conversion — the
  installed content changes.
- `--remove-item <ref>` drops the entry. It is the only choice for a fragment
  (`settings/`, `mcp/`, `codex-config/`): a fragment's former contribution
  cannot be told apart from a project-local value in the merged output. Add the
  item again after the migration.
- `--yes` authorizes the installed-state loss a repair causes. Show
  `capshelf status <item> --diff-view installed` and get permission before you pass it.

Refs accept a bare kind ref (`skills/hello`) or a scope-qualified one
(`local/skills/hello`, `project/skills/hello`).

The upgrade is one-way: an older binary refuses a version 5 lock outright.
Upgrade capshelf on every machine and in CI first, then commit the migrated
project lock as a lock-only change.
