# What's new in capshelf 0.16

## Summary

- `capshelf update` fetches the data repo first and keeps your local edits.
  `--yes` no longer replaces an edit. Use `--discard-local` for that.
- The bundled `capshelf` skill is now a stub of about 1.6 KB. The full agent
  guide moved into the binary. `capshelf agent-guide` prints it.
- A write command replaces an older bundled skill in the project before it
  runs. It then tells you to commit the change.
- `capshelf validate` lints skills. It reads files and writes nothing.
- `capshelf add <url> --plugin` installs a plugin whose root is the
  repository root.
- `status` estimates the always-loaded context of each runtime. It also counts
  how often Claude Code invoked each skill.
- `capshelf ui` has a new three-pane layout. It loads much faster.

Capshelf 0.16 has no lock change, no manifest change, and no data repo
change. The lock stays at version 5. The release has breaking changes for
scripts that run `update --yes`, `data sync`, or `status --strict`. See
[Breaking changes](#breaking-changes).

## Do I need to do anything?

| If you | Then |
|---|---|
| upgrade from 0.15 | Upgrade the binary. No project needs a migration |
| share a project with teammates | Upgrade every teammate before you commit the new `skills/capshelf` stub |
| track `skills/capshelf` | Commit `.agents/skills/capshelf` and the lock after the first write command, or run `capshelf update skills/capshelf` |
| run `capshelf update --yes` in a script to replace edits | Use `capshelf update --discard-local` |
| run `capshelf data sync` before `capshelf update` | Nothing is necessary. `update` now fetches first |
| bind a data repo with a relative path | Pass `--data <absolute-path>` to `data sync` and `update` to fetch |
| run `status --strict` in CI | Expect exit 4 when an item folder holds extra files that Git can see |
| work offline | Pass `--offline` to `update` |

## `update` keeps local edits and fetches the data repo first

In 0.15, a plain `update` offered to overwrite an installed item that had
local edits. It also read the local clone of the data repo, so you had to run
`data sync` by hand.

In 0.16, `update` fetches `origin` first, with a 15-second limit and no
credential prompt. A failed fetch prints a warning, and the run continues
from the local clone. After a teammate pushes to the data repo, one command
installs the change:

```bash
capshelf update
```

```text
✓ project/data/skills/deploy updated
  locked: 5b92be66a5d9
  planned: 2ec324a1bd81
  source commit: 8957de50a75501e5c95af9d27008558c828fc40c
```

A plain `update` never replaces a local edit. When the data repo has a newer
version of an edited item, `update` asks in a terminal before it merges. With
no terminal or with `--json`, it holds the item:

```bash
capshelf update
```

```text
! project/data/skills/deploy not updated, a merge needs your answer
    your files did not change
    merge your edits: capshelf update skills/deploy --merge
    use the new version and lose your edits: capshelf update skills/deploy --discard-local
```

When your edit and the new version change the same lines, `update` holds the
item and names the files:

```text
! project/data/skills/deploy not updated, your edits and the new version change the same lines
    conflict: SKILL.md
    your files did not change
    use the new version and lose your edits: capshelf update skills/deploy --discard-local
```

A held item does not stop the other items. They install, and the run then
exits 3. In `--json`, a held row has `action: "held"` and a `heldReason`. The
report has a `dataSync` object when `update` tried a fetch.

`--yes` still answers consent questions. It never discards an edit. To
replace your edits with the data repo version, use `--discard-local`. A dry
run shows the loss first:

```bash
capshelf update skills/deploy --discard-local --dry-run
```

```text
• project/data/skills/deploy would update
  current: 74ac95dc808f
  locked: d568a0aee708
  planned: 5b92be66a5d9
  source commit: 86c2222e38d1cf9eb05ab75e0f8e56b5bfd9e497
Update would destroy local state:
  project/data/skills/deploy — .agents/skills/deploy/SKILL.md — overwrite managed content
      content edit
```

`git fetch` can run a program that the repository's config names. A cloned
project can select a crafted data repo through its own files. Thus `update`
does not fetch, and `data sync` refuses with exit 3, in these cases:

- The binding is a relative path.
- The project's Git tracks the binding.
- The data repo is inside the project.

```bash
capshelf data sync
```

```text
✗ did not fetch the data repo because its binding is a relative path. A Git config in that repository can run a program during a fetch.
If you trust this repository, run: capshelf data sync --data /home/me/code/agent-config
```

`--offline` and `--dry-run` do not fetch.

## The agent guide moves into the binary

In 0.15, the bundled `capshelf` skill held the full agent guide, 44,912
bytes. Each project commits that skill. Thus each guide change was a change
in every project.

In 0.16, the skill is a stub of 1,592 bytes. It names no version, and it
tells the agent to run `capshelf agent-guide`. The guide is in the binary, so
it always matches the installed capshelf:

```bash
capshelf agent-guide
capshelf agent-guide workflow
capshelf agent-guide remote-skills --json
```

With no topic, the command prints the safety rules and a list of 14 topics:

```text
## Topics

Run `capshelf agent-guide <topic>` before you do work that a topic covers.
Read `workflow` first.

- `workflow`: find, evaluate, install, verify, edit, and promote an item
- `concepts`: the data repo, pins, install paths, and the kinds of items
- `commands`: what each command is for, and which ones use the network
...
- `troubleshooting`: error messages and how to fix them
```

`agent-guide` needs no project and no data repo. It writes nothing.

## Capshelf refreshes an older bundled skill

A project can keep an old bundled skill after you upgrade capshelf. Its agent
then follows a guide for another version. Capshelf 0.16 compares the project's
skill with the bundled skill by content hash, not by version.

These commands replace an older skill before they run: `add`, `rm`, `apply`,
`update`, `revert`, `keep-local`, `share`, `move`, and `promote`. In a project
that capshelf 0.15 set up, the first `add` prints:

```bash
capshelf add skills/deploy
```

```text
✓ updated skills/capshelf to match this capshelf
  commit the changed files: .agents/skills/capshelf and .capshelf/capshelf.lock.json
✓ added project/data/skills/deploy @ 2ec324a1bd81
  source commit: 8957de50a75501e5c95af9d27008558c828fc40c
  /home/me/code/my-app/.agents/skills/deploy
```

The other commands and `--dry-run` print a warning to stderr and change
nothing. `status` shows the old skill as `update available`, and
`status --strict` exits 4:

```text
project/
  ⚠   system/skills/capshelf                  053fda34f4d2  update available → daf3e70160c4 (cli upgraded)
```

Two cases keep the project's skill:

- A skill with local edits. The notice names the review command and
  `update --discard-local`.
- A skill from a newer capshelf. `update` refuses it with exit 3. `apply`,
  `status`, and `show` tell you to upgrade capshelf.

## Lint skills with `capshelf validate`

`capshelf validate` checks the structure of a skill. It reads files and
writes nothing. With no item, it checks each skill in the bound data repo:

```bash
capshelf validate
```

```text
skills/deploy (data repo)  warn
  ✓ skill-md        SKILL.md is present
  ✓ frontmatter     frontmatter parses
  ✓ name            "name" is "deploy"
  ✓ description     description is about 17 tokens
  ✓ body-lines      body has 5 lines
  ✓ links           0 relative links checked, all resolve
  ✓ file-refs       0 referenced files checked, all in the item
  ✓ steps           4 numbered steps
  ⚠ error-recovery  no error-recovery section; add a heading such as Troubleshooting with a table of failures and fixes
1 skill: 0 pass, 1 warn, 0 fail
```

| Command | Skills it checks |
|---|---|
| `capshelf validate` | each skill in the data repo |
| `capshelf validate skills/<name>` | one skill in the data repo, or the bundled skill of that name |
| `capshelf validate --here` | each installed skill in the project locks |

A failed check exits 4. A warning exits 0, or 4 with `--strict`. `--json`
prints the same facts.

## Install a plugin at the repository root

Many vendors publish a plugin whose root is the repository root. In 0.15,
`capshelf add <url>` found the skills of such a plugin, but not its MCP
server. In 0.16, `--plugin` installs the root as a whole plugin:

```bash
capshelf add https://github.com/acme/root-plugin --plugin
capshelf add https://github.com/acme/root-plugin --list --plugin
```

The root must hold `.claude-plugin/plugin.json`. A plain `add <url>` offers
the same skills as before. `--path .` never installs a plugin.

A remote skill or plugin can now hold a link such as
`CLAUDE.md -> AGENTS.md`. Capshelf installs a copy of the target file from
the same commit. A link that leaves the item still refuses. A shelf item
still cannot hold a link.

Plugin consent also became stricter. Capshelf now reads the MCP files that a
manifest names. It asks again when any setting of a hook or a server
changes, for example only `headersHelper`.

## See the always-loaded context of each runtime

An agent lists each skill by name and description before the first prompt.
It also starts each MCP server that it uses. `capshelf status` now ends with
a `context/` section that estimates this cost for each runtime:

```bash
capshelf status
```

```text
context/  (always loaded, estimated at 4 characters per token)
  Claude  2 skills ~63 tokens (2 capshelf)   MCP servers: 0
  Codex   2 skills ~63 tokens (2 capshelf)   MCP servers: 0
  Pi      2 skills ~87 tokens (2 capshelf)   MCP servers: 0
```

The value is an estimate: characters divided by 4. Capshelf reads the files
that each runtime reads, not the lock. It does not measure MCP tool
definitions. `status --json` always has a `contextCost` key. `capshelf ui`
shows one tile for each runtime.

## See how often Claude Code invokes a skill

`status` now adds an invocation line to each skill row. The facts come from
the transcripts that Claude Code already keeps on this machine. Capshelf adds
no hook and no logger:

```text
project/
  ✓   system/skills/capshelf                  daf3e70160c4  up-to-date
      not invoked since 2026-12-01
  ✓   data/skills/deploy                      2ec324a1bd81  up-to-date
      invoked 4 times since 2026-12-01, last 2026-12-09 (agent 3, user 1)
```

`agent` counts the calls where the agent chose the skill. `user` counts the
slash commands that you typed. A row gets the line only when transcripts
exist for the project, so a CI runner sees no change. `status --strict`
ignores the line. Codex, Pi, and plugin skills are not counted.

`status` saves a cache in `$XDG_CACHE_HOME/capshelf/skill-invocations/`. The
cache holds names, times, and folders. It holds no prompt text. In
`status --json`, the skill row has an `invocations` field.

## A faster, clearer web UI

`capshelf ui` now has three panes in each view: a rail, a list, and the
selected entry. The top bar has three views: Projects, Shelf, and This
machine.

- Projects: the rail starts with All findings. It shows each item that
  needs attention on this machine, grouped by project.
- An item detail shows the state, the recommended command, other ways to
  resolve the state, and a diff preview. The `c` key copies the command.
- Shelf: Items, Rollouts, and Coverage. Rollouts lists the shelf items that
  some projects have not taken. Coverage shows which project uses which item.
- Jump opens on `/`. It searches findings, projects, items, shelf items,
  and user-level skills.

The dashboard batches its Git reads. With 8 projects of 44 items each, a
first load went from 1,233 to 21 Git processes. A refresh in a browser went
from about 1.5 s to between 210 and 280 ms. `status` on one such project went
from 147 to 18 Git processes.

## Where the details are

| Question | Page |
|---|---|
| How `update` treats local edits | [How `update` treats local edits](cli.md#how-update-treats-local-edits) |
| When `update` and `data sync` fetch | [Syncing the data repo](cli.md#syncing-the-data-repo) |
| The agent guide and its topics | [The agent guide](cli.md#the-agent-guide) |
| The checks of `validate` | [validate](cli.md#validate) |
| A plugin at the repository root | [Whole plugins](cli.md#whole-plugins) |
| Links in a remote item | [Links in a remote item](cli.md#links-in-a-remote-item) |
| The `context/` estimate | [Always-loaded context](cli.md#always-loaded-context) |
| The invocation counts | [Skill invocations in status](cli.md#skill-invocations-in-status) |
| The dashboard views | [What the dashboard shows](cli.md#what-the-dashboard-shows) |

## Smaller improvements

- `update` keeps a mount point or a read-only folder in an item folder. In
  0.15, `update` and `rm` emptied a volume that a container mounted
  there.
- `status` lists extra files in an item folder that Git can see. `update`
  and `apply` delete them under consent. To keep them, add them to a
  `.gitignore` file.
- A consent list with more than ten rows prints one line for each folder.
- `get-path` finds an item in local scope. `--json` adds `scope`.
- A remote `update --dry-run` shows the planned pin, not the locked pin.
- `share` refuses `--from` and `--target` for a skill, a plugin, or a Pi
  extension with exit 3. In 0.15, `share` ignored both flags.
- `promote` refuses a file that the data repo ignores before the commit. The
  error names the ignore rule.
- Named `promote` refuses a path with `--assume-unchanged` or
  `--skip-worktree`, as the picker already did.
- `data bind` verifies the pins in the local lock before it writes the new
  binding.
- `apply` and `revert` refuse a fragment whose committed tree does not match
  its lock entry. `update` repairs it.
- A second `apply` with an unchanged lock writes nothing. In 0.15, it reordered
  an array in a settings output in some cases.
- Each write stays inside the project or the data repo. A path that leaves
  them refuses with exit 3 before the write.
- Read-only commands no longer run a `core.fsmonitor` program from the data
  repo config.
- The cleanliness checks see untracked files under each
  `status.showUntrackedFiles` setting.
- `init` prints the absolute path of a cloned data repo.
- The no-data-repo error names the rejected path and its source.
- When `status` cannot read the data repo, an item that it cannot find there
  says `data repo not available`. In 0.15, it said that the item was gone
  from the data repo.
- An empty Claude settings file counts as missing. A TOML parse error names
  the file.
- `marketplace plugin pack --target codex` rebuilds an existing output.
- `update` and `init` no longer write the lock when only the CLI version
  changed.
- The README, the diagrams, and `docs/getting-started.md` were rewritten for
  first-time users.

## Breaking changes

- `update --yes` no longer replaces local edits. Use `--discard-local`.
- A plain `update` exits 3 when it holds an edited item.
- `update` uses the network. It fetches `origin` of the data repo before it
  installs. Pass `--offline` to skip the fetch.
- `data sync` exits 3 when the project's own files can select the data repo.
  Pass `--data <path>` to fetch.
- `status --strict` exits 4 when an item folder holds extra files that Git
  can see.
- Each command refuses extra positional arguments with exit 1. In 0.15,
  `rm a b` removed only `a` and exited 0.
- `lock migrate` refuses `--repin` and `--remove-item` on a version 4 or 5
  lock with exit 3. In 0.15, the flags had no effect. A version 2 or 3
  migration refuses a ref that matches no entry.
- `update` and `apply` keep the hint and the exit code of a per-item refusal.
  A run where each failed row has the same code now exits with that code, not
  1. In `--json`, the row has a `hint` field.
- `share --from` and `share --target` exit 3 for a skill, a plugin, or a Pi
  extension.

## Upgrading

Upgrade the binary:

```bash
capshelf self-update
```

Source installs can use the usual build path:

```bash
git pull
make install
```

Upgrade every teammate before you commit the new stub. Capshelf 0.15 has no
check for a newer bundled skill. Its `update` puts the full 44,912-byte skill
back over the stub.

The bundled `capshelf` skill changed. The first write command in each project
replaces it. You can also update it on its own:

```bash
capshelf status skills/capshelf
capshelf update skills/capshelf
git add .agents/skills/capshelf .capshelf/capshelf.lock.json
git commit -m "update the capshelf skill stub"
```

If you want each agent session to know about capshelf, add one line to the
project's `AGENTS.md` or `CLAUDE.md`. Capshelf does not add it for you:

```markdown
This project uses capshelf for shared agent config. Before you change that
config, run `capshelf agent-guide` and follow it.
```

There are no manifest, lock, or data repo migrations. The lock stays at
version 5.
