# capshelf — command reference

`capshelf` keeps reusable coding-agent configuration in a Git-backed **data
repo**: skills, Claude Code plugins, subagents, Pi extensions, and settings/MCP
fragments. It materializes selected items into individual projects. The data repo is a
separate repository from the projects that read it, and usually serves many of
them. Each project pins what it installed, so an edit in one project never
disturbs another until that project asks for it.

```bash
brew install genged/tap/capshelf         # install the binary
capshelf init --data ../capshelf-data    # bind a project to a data repo
capshelf add skills/security-review      # install a shared item
capshelf status --diff                   # installed and upstream changes
capshelf promote security-review -m "…"  # send an edit back to the data repo
```

This document is the command reference. `docs/architecture.md` explains why the
design is shaped this way, `docs/team-workflow.md` covers the review loop a team
runs on top of it, and `docs/marketplaces.md` covers plugin catalogs.

## Install

```
brew trust --formula genged/tap/capshelf
brew install genged/tap/capshelf
```

Homebrew requires trust for formulae from third-party taps. The trust command
runs once per machine. Without that entry, `brew upgrade` skips Capshelf and
says nothing about it.

The install script, the source install, and `self-update` are in
[Getting started](getting-started.md). Dev loop:
`bun run src/cli.ts <verb> [args]` runs the CLI from source, no build.

## Concepts

1. **Agent-first.** The primary user is a coding agent, not a human. Commands expose `--json` where structured output is useful. Stable exit codes.
2. **Verbs over flags.** `add`, `rm`, `share`, `move`, and `promote` are first-class. You rarely type a path.
3. **Kind inference.** Bare names work when they resolve to one item. Disambiguate with `skills/security-review` if needed.
4. **Read-only by default for foreign projects.** `update` in project A cannot affect project B. `share` and `promote` write only the bound data repo and the calling project; B only changes when it runs `update` or `add`.
5. **No silent writes.** Mutating commands show what they touched; use `--json` where scripts need structured output.

Claude custom commands are modeled as skills. capshelf does not manage `.claude/commands/`; create `skills/<name>/SKILL.md` for a reusable `/<name>` entry. Project-local Pi extensions are modeled as `pi-extensions/<name>` copy items. Claude and Codex custom agents are one project-scoped `subagents/<name>` item. A whole Claude Code plugin directory is one `plugins/<name>` copy item. See Plugins below.

Capshelf metadata lives under `.capshelf/` at the project root. `.capshelf/capshelf.json` and `.capshelf/capshelf.lock.json` are committed; `.capshelf/local.json` and `.capshelf/local.lock.json` are gitignored by `.capshelf/.gitignore` and store the per-machine data repo path plus local-only item intent and pins. By default, skills are installed as real directories under `.agents/skills/<name>` and exposed to Claude through per-skill symlinks at `.claude/skills/<name>`. Use `capshelf init --claude-only` only when a project should install directly under `.claude/` without `.agents` symlinks.

Project commands can be run from the project root — the directory containing
`.capshelf/capshelf.json` — or any subdirectory of it: capshelf walks upward to
find the nearest project root, like git/npm/cargo. It does not fall back to Git
roots. `init` acts on the current directory (no upward discovery), so it creates
`.capshelf/` exactly where it is run.

The read-only browse commands — `ls`, `search`, `show` — are the exception:
they also run outside any project when a data repo is given via `--data` or
`$CAPSHELF_HOME`, so a shelf can be evaluated before it is adopted. Inside a
project they use its binding and show install/tracking status as usual.

Personal Claude skills, skills.sh-managed skills, and Claude marketplace
plugins are external state. Capshelf reports them and does not take ownership.
See Coexisting with other tools below. A plugin that capshelf installs as a
`plugins/<name>` item is not external state. Its record is a capshelf lock.

Most item arguments accept either a bare unique name (`hello`) or an explicit kind/name ref (`skills/hello`). Lock keys such as `data/skills/hello` are internal and are not accepted as normal item refs.

Mutating commands only touch item files that are tracked in `.capshelf/capshelf.lock.json` or `.capshelf/local.lock.json`. `add` refuses to overwrite an existing untracked target, `init` refuses to overwrite an existing untracked system target, and `rm` deletes only locked data items. Copy-directory items (skills, plugins, and Pi extensions) can use either committed project scope or clone-local scope. Use `share <item> --to local|project` to choose when adopting an unmanaged copy.

Two commands can run in one project at the same time. Each command reads the
lock files, the manifest, and `local.json`, changes some keys, and saves them.
A save reads the file again and keeps the keys that the other command
changed. Example: two `add` commands for two items keep both items. If both
commands changed the same key in different ways, the second save stops with
exit 3, and the message names the key. The item files of that command can
already be written, so run `status` before you run the command again. A
command can read a file twice and save what it read first. That command can
still drop a change that another command made between the two reads.

A save holds a project lock for a few milliseconds. No command holds it
while it asks a question, fetches, or pushes. The lock file is
`$XDG_DATA_HOME/capshelf/locks/<hash>.lock`, or
`~/.local/share/capshelf/locks/<hash>.lock`. The hash is of the real path of
the project. A lock from a process that no longer runs is removed.

Every command that writes a managed path first checks that the path stays inside the project. The check resolves symlinks. A path whose real location is outside the project is refused with exit 3 before any write, move, or delete. The message names the path and the real path. This covers installed items, the `.claude/skills` alias, fragment outputs, subagent files, `.capshelf` metadata, and the project side of `share` and `promote`. A symlink that stays inside the project is allowed. A symlinked `.agents`, `.claude`, `.codex`, `.pi`, or `.capshelf` that leaves the project is refused. See [security](security.md#managed-writes-stay-inside-the-project).

Item names of every kind reject control characters (C0, DEL, and C1),
backslashes, a leading `/` or `-`, and `.` or `..` path segments. Copy-item
trees accept regular files only. Symlinks, Git links, and special filesystem objects are refused at
both working-tree and committed-object boundaries. An item from a repository
URL has one exception. See Links in a remote item. A symlink refusal adds a
hint. The usual cause is a dependency install, for example `node_modules` from
pnpm. The fix is to delete the path or to ignore it with a `.gitignore` inside
the item. In an installed item, a symlink that Git can see is an extra path:
`update` and `apply` list it for consent and do not refuse. Any ignore rule that
Git applies counts, also one in the project root `.gitignore`. Executable intent is
normalized to Git modes `100644` and `100755`; status, promote, apply, and
update preserve and compare that mode without changing the existing content
hash format.

## Getting started

```
 TEAM DATA REPO (a host, or a bare repo on disk)
        ▲ pull request or push      │ fetch
        │                           ▼
 CAPSHELF'S CLONE   $XDG_DATA_HOME/capshelf/data/<host>/<path>
        ▲ promote, share            │ apply, update, add
        │                           ▼
 THE PROJECT        you edit here, and only here
```

Capshelf keeps its own clone of the data repo. The path comes from
`dataRepoUpstream` in the committed manifest, so every project and every
command on one machine find the same clone. You never edit files in that
clone. You edit in the project, and `promote` sends the change back.

### A new data repo

```bash
capshelf init --new local     # a bare repo on this machine
capshelf init --new github    # a private GitHub repository, made with gh
capshelf init --new           # asks where, in a terminal
```

`init --new local` creates a bare repo at
`$XDG_DATA_HOME/capshelf/repos/<name>.git` (falling back to
`~/.local/share`). In a terminal, it shows that path and you can type another
one. `--repo-dir <path>` sets the path without a question. `--name <name>`
sets the name, which defaults to `agent-config`. A repo on this machine is the
only copy of its history, so add the printed path to your backup.

`init --new github` runs `gh repo create` after a question. `--owner
<owner>` selects the account or organization, and `--public` makes the
repository public. Without `gh`, create an empty repository on the website
and use `init --data <url>`.

Capshelf makes the first commit in the new repo and pushes it. Then `init`
continues as for an existing data repo.

### A data repo that exists

```bash
capshelf init --data https://github.com/acme/agent-shared
capshelf init --data git@github.com:acme/agent-shared.git
capshelf init --data file:///home/ana/agent-config.git
capshelf init --data https://github.com/acme/agent-shared --data-dir <path>
```

`init` clones the URL into the owned path, records the normalized URL as
`dataRepoUpstream`, and installs the bundled system items.

- The owned path is `$XDG_DATA_HOME/capshelf/data/<host>/<owner-path>/<repo>`,
  derived from the normalized remote identity with credentials and one
  trailing `.git` stripped. A `file://` URL keeps its `.git`.
- `--data-dir <path>` overrides the clone destination.
- `init` prints the absolute clone path. It does not shorten `$HOME` to `~`,
  because in a container `~` is often a folder that the user cannot see.
- An empty remote has no commit to pin. `init` asks before it makes the first
  commit and pushes it. Without a terminal, `--yes` gives that consent.
- If the clone path already exists, it must be a Git working tree whose
  `origin` matches the URL. Otherwise `init` fails and names the path.
- Passing `--upstream` with a remote `--data` URL requires both to normalize
  to the same identity. A mismatch fails with exit 4 before anything is
  cloned or written.

Supported forms are full remote URLs: `https://host/owner/repo[.git]`,
`git@host:owner/repo[.git]`, `ssh://git@host/path/repo[.git]`, and
`file:///path/to/repo.git`. Shorthand such as `owner/repo` or
`github:owner/repo` is rejected.

The selected layout is stored in `.capshelf/capshelf.json` as `installMode`.
`--claude-only` installs directly under `.claude/` without `.agents` symlinks.
`--mode pr|direct` sets the promote mode on this machine. See Publishing
changes.

When `init` finishes, it offers the shelf in the interactive picker described
under The picker. The offer runs after every file is written, so cancelling it
leaves a fully initialized project and installs nothing. `--no-pick` skips it,
and so does any run without a terminal, which then names the reason and
continues. `init --json` never prompts.

`init` closes with a `next:` block that points at `capshelf add`,
`capshelf search <task>`, `capshelf ls`, `capshelf add bundles/<name>`, and
`capshelf share`. When the picker installed something, the first line offers
to pick more items instead.

A project is initialized on the current machine once `.capshelf/local.json`
exists. Re-running `init` in that state is refused with exit 3 before capshelf
clones anything, reinstalls system items, or rewrites metadata. Changing the
install mode of an existing project is not an `init` operation and has no
automatic migration command.

### A cloned project

A project cloned from Git already carries `.capshelf/capshelf.json` with
`dataRepoUpstream`. It needs no `init`:

```bash
git clone git@github.com:acme/billing-api.git && cd billing-api
capshelf apply
```

Every command that needs the data repo clones the upstream into the owned
path when no clone is there. When the project commits its installed files,
`git clone` already brought them, and `apply` only checks them. Plain `init`
still works on a cloned project: it clones or reuses the owned clone, writes
`.capshelf/local.json`, and installs the bundled system items.

A clone that fails leaves the project with no usable data repo. The command
exits 6, names the upstream, prints Git's error, and ends with `retry with:
capshelf apply`.

If the manifest has no `dataRepoUpstream`, capshelf cannot know which data
repo to clone. Ask a maintainer for the URL, then record it with
`capshelf data upstream <url>`.

### The capshelf-owned clone

The clone at the owned path belongs to capshelf. Its main worktree moves only
by fast-forward. Every write happens in a separate worktree. A change in the
main worktree that no command made stops `promote`, `share`, and
`marketplace` with exit 3. The error names the changed paths.

| Command | Network use |
|---|---|
| `update`, `add` | Fetch and fast-forward first. A failure is a warning, and the command uses the local copy |
| `apply`, `status` | Clone when the clone is missing. Fetch only when the lock pins a commit the clone does not have. The lock never changes |
| `promote`, `share`, `marketplace` | Fetch first, then push. A failed fetch stops the command |

`apply --offline` and `status --offline` turn off the clone and the fetch.
`update --offline` skips its fetch. `capshelf ui` never fetches.

One file lock, `.git/capshelf.lock` in the clone, serializes fetch,
fast-forward, worktree, and push. Two projects can share the clone at the
same time. A command waits up to 60 seconds, and a lock from a process that no
longer runs is removed. Only a command that holds `.git/capshelf.lock.break`
removes such a lock, and it reads the owner again first. If a command stops
while it holds the break lock, a stale lock stays. The message after the wait
names both files to remove.

A clone that `init --data <url>` made before this release is at the owned
path already. It joins this model without a migration.

### Moving a data repo

```bash
capshelf data upstream https://github.com/ana/agent-config
```

`data upstream <url>` records a new `dataRepoUpstream`. When the old upstream
is a `file://` repo on this machine, it also pushes every branch and every tag
to the new URL after a question, clones the new URL into its owned path, and
keeps the promote mode. `--yes` gives the consent without a terminal. A hosted
upstream does not move: the command only records the new URL.

### Migrating from a data repo path

```bash
capshelf data migrate [--yes] [--json]
```

`data migrate` moves a project from a clone that you chose, through
`.capshelf/local.json` or `$CAPSHELF_HOME`, to the owned clone.

1. The upstream comes from the manifest, or from the old clone's `origin`. An
   old clone with no remote is copied to a bare repo under
   `$XDG_DATA_HOME/capshelf/repos/`, after a question.
2. A lock entry can pin a commit that no remote branch contains: the old
   `promote` committed without a push. The command pushes the old clone's
   `HEAD` to `propose/migrate-<date>`, after a question. Open a pull request
   from that branch, and run `capshelf update` after the merge.
3. The command clones the upstream into the owned path and binds the project
   to it.

The old clone stays where it is. The project no longer uses it.

### Deprecated: a data repo path that you choose

These ways to bind a clone still work in this release. Each prints a warning
without `--json`. The next release removes them.

| Deprecated | Replacement |
|---|---|
| `data bind <path>`, `set-data <path>` | The owned clone, or `data migrate` |
| `--data <path>` on any command | The owned clone. Tests and scripts may still pass it |
| `$CAPSHELF_HOME` | The owned clone |
| `init --no-upstream` | `init --new local` |
| `data sync`, `sync-data` | `update`, which fetches first |

A recorded binding keeps the old behavior: `promote` commits on the clone's
current branch and never pushes, and `get-path` returns the source file in
the data repo for fragments and subagents.

`data bind` checks that the path is the root of a Git worktree. It checks
the clone's `origin` against `dataRepoUpstream` when that field is present.
It verifies that the clone contains the data lock entries in the project
lock and in the local lock. A missing entry stops the command before it
writes anything. Then the command writes `.capshelf/local.json` and ensures
that `.capshelf/.gitignore` contains that file. Nested directories inside a
worktree are not valid bindings. `data bind` accepts only local paths.

A recorded binding whose clone is gone falls back to the owned clone of the
declared upstream.

`data upstream --json` prints `{ project, dataRepoUpstream }`, plus `moved`
when the history moved. `data bind --json` prints `{ project, dataRepo }`.

### Legacy manifests

Legacy projects with `dataRepo` in `.capshelf/capshelf.json` or root
`capshelf.json` fail normal commands with:

```text
<manifest-path> uses the legacy dataRepo field.
  fix it manually, or migrate it directly with set-data:
    capshelf set-data <path-from-dataRepo>
  manual steps:
    1. remove dataRepo from <manifest-path>.
    2. point capshelf at that path:
         capshelf set-data <path-from-dataRepo>
    3. optionally declare the upstream (commits to .capshelf/capshelf.json):
         capshelf set-upstream <origin-url>
```

`capshelf set-data <path>` is the supported direct recovery command in this
state. It writes the portable manifest at `.capshelf/capshelf.json`, preserves
the remaining manifest fields, writes the local binding, and removes an
obsolete root `capshelf.json` only after validation succeeds.

`capshelf migrate` and `capshelf migrate-data-repo-config` are no longer
registered.

## Command reference

| verb | purpose | availability |
|---|---|---|
| `init` | scaffold a new project or onboard a fresh clone (manifest + lock, bundled system items, data repo), then offer the shelf in the interactive picker; `--new local\|github` creates the data repo; `--data <url>` clones an existing one into the capshelf-owned path; `--mode pr\|direct` sets the promote mode on this machine; registers the project for `capshelf ui`; refuses an already initialized machine; `--no-pick` skips the offer | implemented |
| `data bind <path>` | deprecated: bind this machine to a data repo clone that you chose, via `.capshelf/local.json` (alias: `set-data`) | deprecated |
| `data upstream <url>` | write the committed `dataRepoUpstream` URL in `.capshelf/capshelf.json`; a `file://` data repo on this machine moves to the new URL with its history after consent (alias: `set-upstream`) | implemented |
| `data migrate` | move this project from a data repo path that you chose to the capshelf-owned clone; pushes promotes that were never pushed to `propose/migrate-<date>` after consent | implemented |
| `config promote-mode [pr\|direct]` | show or set how `promote`, `share`, and `marketplace` publish for this project's data repo, for this user on this machine | implemented |
| `data path` | print the resolved local data repo path; `--json` includes the path and the normalized upstream (`null` when absent) (alias: `data-path`) | implemented |
| `data sync` | deprecated: fetch the data repo's `origin` and fast-forward the current branch when provably safe; `update` fetches first instead (alias: `sync-data`) | deprecated |
| `ls` | list items in master plus user-level runtime skills by default, in this project (`--here`), or user-level runtime skills only (`--user`); master/project listings show descriptions and `#tags` from item metadata; `--tag` filters master/project listings; appends a `bundles/` section for data-repo bundles | implemented |
| `show <item>` | print metadata + content for one item, including relations and current/locked declared needs, plus runtime target coverage for MCP and subagents; `--target` narrows to one runtime | implemented |
| `search <query...>` | search available items (data repo + system) and bundles by name, tags, description, and content; supports `--kind` and `--json`; zero matches exit 0 | implemented |
| `status [<item>]` | drift / update report plus orthogonal `needsState` freshness and locked needs; subagent JSON includes deterministic per-target state; a sub-line names any runtime target an MCP or subagent item does not cover; a plugin row counts the hooks and MCP servers the plugin runs; a `context/` section estimates the skill listing and counts the MCP servers that each runtime loads (see Always-loaded context); a skill row counts the times Claude Code invoked it, from the local transcripts (see Skill invocations in status); `--project` and `--local` filter scopes; `--user` shows only user-level runtime skills; `--diff` shows locked-to-installed and locked-to-upstream comparisons; `--diff-view installed\|upstream\|all` selects a comparison; `--check-upstream` fetches the owned data repo clone and every tracked remote repository, reports which remote items moved, and reports the state of each pull request that this project sent (see A proposal); a ref that names no tracked or reported item exits 2 (`not tracked in this project`), also with `--json` and `--strict` | implemented |
| `add [item]` | install a new item from the bound data repo, materializing exactly what the pin contains; with no item, opens the interactive picker (see The picker); MCP and subagent installs report per-runtime target coverage; an already-installed standalone item is a byte- and lock-stable no-op; `--local` installs a clone-local copy item; `--yes` authorizes collateral fragment-output loss for a new fragment, standalone or expanded from a bundle; a ref whose first segment is not an item kind is refused with exit 3 and the supported kinds, because `owner/repo` shorthand is shaped exactly like `kind/name`; a repository URL instead of a ref installs a skill or a whole plugin from outside the shelf, with `--as`, `--ref`, `--path`, `--plugin`, and `--list`. A plugin that runs a hook or an MCP server, or has an `unknown` entry, asks for consent, and `--yes` gives it | implemented |
| `rm <item>` | remove a locked data item and report every output it reconciled; clean reproducible content is prompt-free, while local edits, modes, extra paths, subagent drift, and fragment comment loss require consent or `--yes` | implemented |
| `get-path <item>` | print the editable path. It finds the item in project or local scope. It refuses an item that both locks hold. With the capshelf-owned clone, a fragment or subagent prints its runtime output file, and `--source` prints the source file in the data repo. Subagents and MCP support `--target`, while `--output` returns the corresponding runtime output. `--json` adds `scope` (`project` or `local`) | implemented |
| `apply [<item>]` | reconcile project and local files with lockfiles after a full-set destructive preflight; a failing fragment target aborts every write, while an unresolvable copy or subagent item is reported and the rest still converge (exit 1); supports `--local`, `--dry-run`, and `--yes` | implemented |
| `update [<item>...]` | fetch the data repo, install newer content, and keep local edits. An edited item with a newer version asks to merge in a terminal. Otherwise it is held. Needs-only changes do not reinstall unchanged content. `--merge` reconciles one explicit skill, plugin, or Pi extension. `--discard-local` replaces local edits. `--offline` skips the fetch. An edit that equals this machine's proposal branch is replaced without a question when the default branch changed the item. `--local` selects clone-local scope. Supports `--dry-run` | implemented |
| `share [item]` | adopt a not-yet-shared on-disk item into the data repo and report the new item's runtime target coverage; subagents scan both runtime outputs by default and require `--target` with `--from`; with no item, opens the interactive picker over unmanaged config values and untracked skills, Pi extensions, and subagents (see The picker); pick-based fragment shares print and report the equivalent non-interactive command; `--adopt` takes ownership of a skill installed from a repository URL or by skills.sh, or of a plugin installed from a repository URL. `--yes` gives consent for a plugin that `--to project` commits, and for the push from the capshelf-owned clone. With the owned clone, `share` publishes like `promote`; in pr mode the project tracks the item only after the merge and `add` | implemented |
| `move <item> --to <scope>` | move an already-tracked data item between local and project scope without changing data-repo content. `--yes` gives consent for a plugin that `--to project` commits | implemented |
| `promote [item]` | Send the edits of a tracked data item to the data repo. With the capshelf-owned clone, it pushes a proposal branch and opens a pull request, or pushes the default branch in direct mode, after consent (`--yes`). A fragment's edits come from the project's output file; `--pick <path>` adds a project-only value. `--local` selects clone-local copy items. `--stale-ok` permits an intentional overwrite. `--include-theirs` and `--send-mine` answer the question about another person's change on the proposal branch. See A proposal. With no item, the command opens the tracked-item picker. See Publishing changes and The picker. | implemented |
| `keep-local <item>` | mark drifted copy-item content as intentional divergence; supports project and clone-local skills/Pi extensions, and rejects fragments; `--unset` is the only thing that clears the marker, and `promote` refuses a marked item | implemented |
| `revert <item>` | restore one locked version; the lock is never rewritten, so a keep-local marker survives; discarding local state requires consent or `--yes`; supports `--local` | implemented |
| `lock migrate` | convert this project's lock files to version 5 in one transaction; supports `--dry-run`, `--repin`, `--remove-item`, `--yes`, and `--json` | implemented |
| `self-update` | check for and install a Homebrew update for the capshelf binary; supports `--check` and `--yes` | implemented |
| `ui` | serve a read-only status dashboard for every registered project on localhost; `--port`, `--no-open`, and `--json` | implemented |
| `marketplace ...` | author, validate, sync, rename/retire, and package independent Claude/Cowork and Codex plugin catalogs in the data repo | implemented |
| `validate [<item>]` | lint skills, read-only: frontmatter, `name`, description size, body length, relative links, and two style heuristics. With no item, it checks every skill in the bound data repo. `--here` checks the installed copies. `--strict` makes a warning exit 4. Supports `--json` (see validate) | implemented |
| `agent-guide [topic]` | print the guide for coding agents: the safety rules and the topic list, or one topic; supports `--json` | implemented |
| `diff <name> [<ref>]` | show what would change on apply/update/promote | roadmap |
| `doctor` | audit integrity (requires/conflicts, lockfile drift, uniqueness, system/data namespace collisions) | roadmap |
| `journal` | recent activity (who/when/what) | roadmap |

Bundles ride the existing `add`/`show` verbs with a `bundles/<name>` ref —
there is no separate `bundle` verb family. See Bundles below.

## Common flags

- `--data <path>`: deprecated global override for the data repo. Resolution order: `--data`, `.capshelf/local.json`, `$CAPSHELF_HOME`, then the capshelf-owned clone of `dataRepoUpstream`
- `--json` — per-command structured output where supported
- `--dry-run` — supported by `apply`, `update`, and `marketplace sync`; previews planned writes and destructive-change records without changing state
- `--yes`: supported by `add`, `apply`, `update`, `rm`, `revert`, `move`,
  `share`, `promote`, `init`, `data migrate`, `data upstream`, the
  `marketplace` mutations, and `self-update`. It authorizes only the
  destructive changes that preflight lists, the plugin consent points, and
  the pushes and copies that a question names. It never bypasses path safety,
  source cleanliness, fragment collisions, stale promotion, or transaction
  checks.
- `--offline`: supported by `apply`, `status`, and `update`. The command does
  not clone or fetch the data repo.
- `--as`, `--ref`, `--path`, `--plugin`, `--list` — supported by `add`, and only when its
  argument is a repository URL. Each one is refused with exit 3 on a shelf item
  ref, because it would otherwise read as accepted and be ignored.
- `--check-upstream`: supported by `status`. It is a network operation. The
  full list is in [`docs/security.md`](security.md).
- `--adopt`: supported by `share`. It takes ownership of one installed skill
  or plugin from its previous owner.
- `--user` — supported by `ls` and `status`; narrows output to user-level
  runtime skills only, without requiring a capshelf project or data repo
- `--diff` — supported by `status`; shows local drift against the locked
  content without changing files. For copy items, extra current files are
  filtered through `.gitignore` files inside the installed item. Both sides are
  read as bytes and compared in isolation, so nothing the data repo configures
  can decide what the diff says.
- `--target claude|codex` — used by multi-target MCP and subagent commands such as `show`, `get-path`, and `share`
- `--tag <tag>` — supported by `ls` (including `--here`); repeatable, and
  repeated tags narrow with AND. Comparison is case-insensitive; combine with
  `--kind` to narrow further. Use `search` or two invocations for OR.

## The edit loop

The core agent-driven flow. Works on data items only — system items are read-only from the project's perspective.

```
 agent: capshelf get-path security-review
   ← .agents/skills/security-review

 agent: Edit tool on .agents/skills/security-review/SKILL.md

 agent: capshelf status security-review --json
   ← { "items": [ { "kind": "skills", "name": "security-review",
       "state": "drifted_local", "lockedSha": "9f2c1e",
       "currentSha": "fa17b2", "upstreamSha": "9f2c1e", … } ] }

 agent (or user) chooses:
   capshelf promote security-review -m "add SQLi check"
   capshelf keep-local security-review --reason "proj-A uses stricter rules"
   capshelf revert security-review     # uses sourceCommit + git show to restore
```

With the capshelf-owned clone, `promote` pushes after a question. See
Publishing changes. With a recorded binding (deprecated), `promote` commits
in that clone and prints where the commit landed:

```text
committed to local data repo:
  ~/.local/share/capshelf/data/github.com/genged/agent-shared
```

and, when the data repo has an `origin` remote, how to share it:

```text
to share upstream:
  cd /Users/mg/.local/share/capshelf/data/github.com/genged/agent-shared
  git push
```

The `committed to local data repo:` line abbreviates `$HOME` to `~`. The
`cd` line is a command to paste, so it prints the absolute path and
single-quotes it when the path holds a character the shell would interpret.
With a recorded binding, capshelf never pushes. `promote --json` includes
the resolved `dataRepo` path and a `dataRepoHasOrigin` boolean.

Copy-item promotion fails before changing the data repo when the installed
snapshot omits its required regular entrypoint (`SKILL.md` for a skill or
`index.ts` for a Pi extension). Project-scope snapshots contain only
Git-visible files, so an ignore rule covering the item must be removed or the
item must use local scope before it can be promoted. The error names the
ignore rule, its file, and its line. Capshelf also rechecks the
installed snapshot and copied content before committing; a concurrent edit
aborts and restores the canonical data-repo path and Git index.
Executable-mode-only edits count as local drift and are promotable changes.

## Publishing changes

With the capshelf-owned clone, `promote`, `share`, and the `marketplace`
commands publish a change in the same way:

1. Lock the clone, fetch, and fast-forward the default branch.
2. Make the commit in a separate worktree at the tip of the default branch.
3. Print `git diff --stat` of the change and ask before the push.
4. Push, as the promote mode says.

Nothing is pushed without consent. A terminal answers the question.
Without a terminal, or with `--json`, only `--yes` gives consent, and the
command otherwise exits 3 and pushes nothing.

### Promote modes

| Mode | What a promote does | Lock |
|---|---|---|
| `pr` | Pushes `propose/<kind>-<name>` and opens a pull request with `gh` | Stays on the default branch |
| `direct` | Pushes the default branch | Moves to the new commit |

The mode is a setting of one user on one machine, keyed by the upstream URL.
It is stored in `$XDG_CONFIG_HOME/capshelf/config.json` (falling back to
`~/.config`), outside every project. A `file://` upstream defaults to
`direct`, because nobody reviews a repo on disk. Every other upstream defaults
to `pr`.

```bash
capshelf config promote-mode          # show the mode for this project's data repo
capshelf config promote-mode direct   # change it
```

Branch protection on the remote, not capshelf, is what enforces review for a
team. A push that the remote refuses in direct mode stops with exit 3 and
names `capshelf config promote-mode pr`. Nothing is committed on the default
branch of the clone.

### A proposal

```
 edit in the project
        │
 capshelf promote x  ──►  propose/<kind>-<name> pushed, pull request opened
        │                  the project keeps the edit, the lock stays on main
        │                  status: "sent for review"
        │
        ├── merged    capshelf update x   takes the default branch and says so
        │
        └── rejected  capshelf revert x   restores the pinned version
                      or keep-local x     keeps the edit in this project
                                          (skills, plugins, Pi extensions)
```

- One branch per item. Each promote adds a commit on top of it with a plain
  push. Capshelf never force-pushes a proposal branch, and never deletes
  one. To cancel a proposal, close its pull request with `gh pr close`.
- A new commit keeps every change outside the item that the branch or the
  default branch made. On an open branch, the tree merges the default branch
  into the branch tip and replaces the item with the project's copy. On a
  merged branch, the tree is the default branch with the item replaced. A
  merge conflict outside the item stops the promote with exit 3.
- Capshelf records which commits this project sent, in refs under
  `refs/capshelf/proposals/` in the owned clone. Each commit that it pushes
  also carries a `Capshelf-Project:` trailer. A refused push records
  nothing.
- When another person changed the item on the branch, and the project has
  not taken that version yet, `promote` lists their commits and stops with
  exit 3. Run it again with one answer:
  - `--include-theirs`: merge their version into the project's copy, then
    send. Skills, plugins, and Pi extensions only. A conflict changes
    nothing and exits 3.
  - `--send-mine`: send the project's copy. Their commits stay in the branch
    history, and the commit message names them.

  `--yes` does not answer this question. `share` offers `--send-mine` only.
- `update` replaces a project edit without a question in two cases: the
  default branch holds exactly the edit, or the edit is what this project
  sent and that version was merged. A merge commit proves the merge. For a
  squash or rebase merge, `gh` must report the merged pull request. Every
  other edit is held, as any edit is. Then `update <item> --merge` or
  `--discard-local` decides.
- `status` shows "sent for review" while the project's copy equals what it
  sent, and "changed again since you sent it" after a later edit. When what
  the project sent is in the default branch of the clone, `status` shows
  "merged — run: capshelf update <item>". The project's copy must still
  equal what it sent.
  `status` does not fetch, so these facts are only as new as the clone.
- `status --check-upstream` fetches and fast-forwards the owned clone first.
  With `gh` and a `github.com` upstream, it also reads the pull request
  whose head holds what the project sent. It shows "waiting for review
  (#42)", "merged (#42)", or "closed without a merge (#42)". A squash merge
  shows as merged only through `gh`. Without `gh`, the number is not shown.
  Another person can change the item on the branch. Until the project takes
  that version, the row adds "the review branch has another person's
  version". `--json` gives each such row a `review` object:
  `merged`, `otherVersion`, and `pullRequest` with `number`, `state`, and
  `url`.
- `capshelf ui` offers commands for a sent change by its review state. For
  a merged change, it offers only `update`. For a change that waits for
  review, it offers `status <item> --check-upstream`, then `keep-local` and
  `revert` for a declined review, and never `promote`. For a change made
  after the send, `promote` adds it to the same pull request. The dashboard
  does not fetch, so it knows only what the clone knows.
- `gh` opens the pull request for a `github.com` upstream. When `gh` is
  missing or fails, the output prints the `pull/new/<branch>` URL. For other
  hosts, open the pull request from the printed branch name. Forks are not
  supported: you need push access to the data repo.

### share in pr mode

A new item has no lock entry until its pull request is merged. In pr mode,
`share` pushes the item to `propose/<kind>-<name>` and then restores the
project's `.capshelf` files, so the lock never pins an unmerged commit. The
installed files stay. After the merge, run `capshelf add <kind>/<name>`. It
fetches first, and it adopts the installed files when they equal this
machine's proposal branch, also when the review changed the item. A refused or
failed push also restores the `.capshelf` files.

### Settings, MCP, and Codex config in the project file

With the owned clone, you edit a fragment in the file that the agent reads:
`.claude/settings.json`, `.mcp.json`, or `.codex/config.toml`. `get-path
<fragment>` prints that file. `--source` prints the source file in the data
repo instead.

`promote <fragment>` finds what you changed. It builds each fragment's values
at its locked commit and compares them with the file:

| You changed | Owner | promote |
|---|---|---|
| A value that one fragment gives | That fragment | Sends the change |
| A value that one fragment gives, removed | That fragment | Removes it from the fragment |
| A value that no fragment gives | The project | Keeps it in the project. `--pick <path>` adds it to the fragment |
| A value that several fragments give | Not clear | Exits 3 and names every fragment |

List order is not a change: lists compare as sets. `--pick` takes a dotted
path, such as `permissions.deny`, and is repeatable. For a list, it adds the
entries that no other fragment gives.

`status` names the changed values of a fragment, for example `changed in the
project: model changed — promote to share, apply to drop`. `apply` rewrites
the file from the pins, which drops the change.

An edit in the fragment's source file in the data repo still works while it
exists, and it wins over the project file.

## Item kinds

### Skills and copy items

```
mkdir -p .agents/skills/write-migration .claude/skills
ln -s ../../.agents/skills/write-migration .claude/skills/write-migration
$EDITOR .agents/skills/write-migration/SKILL.md

capshelf share skills/write-migration --to project -m "initial write-migration skill"
  → creates <data-repo>/skills/write-migration/
  → commits it in the data repo
  → tracks it in this project's manifest + lock
```

Without `--to project`, `share` tracks the skill in local scope after committing
it to the data repo, so other clones can add it later without making this
project's committed policy require it. One exception applies. If project Git
already tracks the skill's install path, teammates already have the files.
Then the default is project scope, and the output names the tracked path.
`--to local` still refuses that skill, because `.git/info/exclude` cannot hide
a tracked file. For existing Claude projects in the
default layout, `share` can also adopt a real `.claude/skills/<name>/` directory
when `.agents/skills/<name>/` does not already exist. After the data-repo commit
succeeds, capshelf normalizes the project to the default layout: real files under
`.agents/skills/<name>/` and a `.claude/skills/<name>` symlink.
Local-scope skill adoption and promotion copy only files visible after applying
the skill directory's own `.gitignore` files. In Git projects, local-scope
skills also add their install paths to `.git/info/exclude`; non-Git projects
skip Git excludes and rely on `.capshelf/local.json` plus `.capshelf/local.lock.json`.

If `share` commits the source but local metadata persistence is interrupted,
rerun the documented `add` command in the intended scope. With no existing
lock, `add` adopts the canonical installed target only when its bytes and
executable modes exactly match the commit it would pin; a mismatch remains an
unmanaged-target conflict and writes no metadata.

#### Skill invocations in status

`status` tells you how often Claude Code invoked each managed skill in this
project. It gets the facts from the transcripts that Claude Code already keeps
on this machine. capshelf adds no hook and starts no logger. It reads the
transcripts only.

```text
project/
  ✓   data/skills/review                      b34846678391  up-to-date
      invoked 12 times since 2026-10-29, last 2026-11-25 (agent 9, user 3)
  ✓   data/skills/idle                        5c0a1e9f2d47  up-to-date
      not invoked since 2026-10-29
```

- `agent` counts the calls where the agent chose the skill. `user` counts the
  calls where you typed the slash command, such as `/review`.
- The date after `since` is the oldest transcript that Claude Code still keeps
  for the project. Claude Code deletes transcripts after 30 days by default.
  Set `cleanupPeriodDays` in the Claude Code settings to keep a longer history.
- A session counts when it ran in the project folder or in a folder below it.
  This includes a worktree inside the project.
- A skill row gets the line only when Claude Code has transcripts for the
  project. On a machine without them, such as a CI runner, `status` prints the
  same report as before.
- Usage is information, not drift. `status --strict` does not fail on it.
- Codex, Pi, and plugin skills are not counted. Codex has no skill event that
  capshelf can read without a guess.

capshelf finds the transcripts under `$CLAUDE_CONFIG_DIR/projects`, or
`~/.claude/projects` when that variable is not set. Claude Code names each
folder after the session's working folder. To make the next run fast, `status`
saves what it found in `$XDG_CACHE_HOME/capshelf/skill-invocations/`, or
`~/.cache/capshelf/skill-invocations/`. The next run reads only the transcript
lines that were added since. You can delete that folder at any time. See
[Security](security.md) for what the cache holds.

In `status --json`, a skill row has one more field when the line shows:

- `invocations`: `{ "count": <n>, "byAgent": <n>, "byUser": <n>,
  "last": "<time>" | null, "since": "<time>" }`. The times are the ISO 8601
  timestamps from the transcripts.

### Config fragments

Fragments are data repo source files merged into project-owned config outputs:

| Item ref | Source path | Output |
|---|---|---|
| `settings/<name>` | `settings/<name>/settings.json` | `.claude/settings.json` |
| `mcp/<name> --target claude` | `mcp/<name>/claude.json` | `.mcp.json` |
| `mcp/<name> --target codex` | `mcp/<name>/codex.toml` | `.codex/config.toml` |
| `codex-config/<name>` | `codex/config/<name>/config.toml` | `.codex/config.toml` |

`mcp/<name>` is one logical item. It can have a Claude target, a Codex target,
or both. If both source files exist, `get-path mcp/<name>` requires
`--target claude|codex`; `get-path --output` returns the generated output path.

Because an item can carry one target or two, `add`, `show`, and `status` report
its **target coverage** — see below.

Examples:

```bash
capshelf add settings/security-base
capshelf add mcp/github
capshelf add codex-config/defaults

capshelf get-path mcp/github --target codex
capshelf get-path mcp/github --target codex --output
capshelf status mcp/github --diff
```

Generated outputs preserve unmanaged project-local values. On reconciliation,
capshelf removes the old managed contribution, keeps local values, detects
unmanaged scalar or shape collisions, and then merges the newly locked fragments.
Arrays concatenate with deterministic dedupe; objects and TOML tables merge
recursively. In an output array, local elements come first and managed
elements follow, so a second `apply` writes nothing. A local value that is
equal to a managed value cannot be told apart from it. `rm` of that fragment
removes the local copy too. Two fragments that set the same scalar to *different* values are
refused (naming both fragments) rather than resolved silently by manifest
order; identical values and mergeable arrays/objects are fine. JSON outputs
(`settings.json`, `.mcp.json`) are read as JSONC (comments and trailing commas
tolerated), but a managed rewrite serializes plain JSON.

That JSONC tolerance is capshelf's alone. **Claude Code requires strict JSON
for both files** (verified against 2.1.220): a `//` comment stops either
file from loading, so removing the comments repairs the file, and capshelf
warns and proceeds without a consent prompt. `#` comments in
`.codex/config.toml` are standard TOML that Codex reads, so their loss is a
`config_comments` destructive change that requires consent, and dry-run and
refusal output name the affected config path. TOML date/time, `inf`,
`-inf`, and `nan` values are rejected in fragment sources: the merge and
hash pipeline round-trips values through JSON, which cannot preserve them.

`add` materializes exactly what the pin contains: the destructive-change
preflight and the install both derive the target set from the commit `add`
pins, never from the data repo's working tree. A canonical source deleted
in the working tree but present at that commit is still written, behind the
usual consent.

Commands that reconcile multiple fragment outputs preflight every target
before writing any of them; if a later output swap fails, earlier swaps are
rolled back and lock changes are not persisted. Fragment targets share
output files, so the rule is all-or-nothing there. Independent
copy-directory and subagent items share nothing, so a failing one is
reported, every healthy item still converges, and the command exits 1.

`share` for fragments always lands in project scope (`--to project` is the
default; `--to local` is rejected). For mcp items the common case needs no
flags at all:

```bash
capshelf share mcp/github
```

This defaults the pick to the item name (`github`), scans both generated
outputs (`.mcp.json` and `.codex/config.toml`) for an unmanaged server with
that name, and adopts every output where it is found — both source files in a
single data-repo commit when the server exists in both. If neither output has
the server, the share fails and lists the unmanaged server names that are
available to pick.

Explicit forms remain for the other cases — an explicit source file
(`--from`, which for mcp requires `--target`), an item name that differs from
the server name (`--pick`), or restricting an mcp share to one output
(`--target`):

```bash
capshelf share settings/security --from ./settings.json
capshelf share mcp/github --target claude --from ./claude-mcp.json
capshelf share mcp/github --target codex --from ./codex-mcp.toml
capshelf share codex-config/defaults --from ./config.toml
```

`--pick <path>` (repeatable) extracts values that already live in the
generated output instead of requiring a separate source file. Only the
*unmanaged remainder* is eligible — the current output minus every locked
fragment's contribution — so picking a value that another fragment manages
fails and names the owning fragment. Extraction is deterministic because
unmanaged values have exactly one owner: the project. The output file is
unchanged by the share; the picked values simply become managed by the new
fragment. Settings and codex-config picks are dot-separated paths into the
output (and have no default, so they always require `--from` or `--pick`);
for mcp fragments a bare pick is sugar for a server name
(`mcpServers.<name>` for claude, `mcp_servers.<name>` for codex):

```bash
capshelf share settings/permissions --pick permissions.allow
capshelf share settings/security --pick permissions.deny --pick sandbox
capshelf share mcp/posthog-item --pick posthog            # item name ≠ server name
capshelf share mcp/github --pick github --target claude   # claude output only
capshelf share codex-config/defaults --pick model
```

`--pick` and `--from` are mutually exclusive, and `--pick` is rejected for
non-fragment items.

For skills, plugins, and Pi extensions, `share` refuses `--from` and
`--target` with exit 3. It writes nothing.

`promote` commits canonical source files, not generated outputs. With the
capshelf-owned clone, `promote` derives the source from your edit to the
output file. See Settings, MCP, and Codex config in the project file. With a
recorded binding, edit the path from `capshelf get-path mcp/github --target
codex`, then run `capshelf promote mcp/github -m "update github mcp"`. `keep-local` and local
scope are rejected for fragments; put project-only values directly in
`.claude/settings.json`, `.mcp.json`, or `.codex/config.toml`.

`status <fragment> --diff` compares the data repo's committed source with its
working tree. A change that exists only in the data repo's index — one you
staged there and then reverted in the working tree — is reported as dirty and
rendered as nothing.

Codex only loads `.codex/config.toml` from trusted projects. When `codex` is on
`PATH` and the current project does not appear trusted in Codex user config,
`status` reports a warning without changing `status --strict` exit behavior.

Old MCP copy-dir behavior is gone: capshelf does not write
`.agents/mcp/<name>` and does not install `mcp/<name>/fragment.json`.

### Subagents

One `subagents/<name>` item can carry a Claude definition, a Codex definition,
or both:

| Target | Canonical source | Project runtime output |
|---|---|---|
| Claude | `subagents/<name>/claude.md` | `.claude/agents/<name>.md` |
| Codex | `subagents/<name>/codex.toml` | `.codex/agents/<name>.toml` |

`add` always installs every available target under one manifest selection and
one `data/subagents/<name>` lock. `apply`, `update`, `revert`, `status`, and
`rm` reconcile that combined identity; when an update removes a canonical
target, its formerly managed runtime file is removed too.

Use `show --target` and `get-path --target` to select a runtime. If only one
canonical target exists, `get-path` can infer it; when both exist, it requires
`--target`. `get-path --output` returns the runtime file instead of the data
repo source. `show --target <t>` on an item with no `<t>` source still refuses
with exit 3; the message names the canonical path a `<t>` source belongs at.

`add`, `show`, and `status` report which of the two runtimes a subagent covers
— see Target coverage above.

`share subagents/<name> --to project` adopts every matching unmanaged runtime
output it finds. The explicit `--from <file>` form requires `--target`.
`promote` compares every managed output and commits only changed canonical
siblings. It preserves untouched target sources and applies the normal stale
guard; `--stale-ok` is the explicit overwrite escape hatch. A missing,
symlinked, or non-regular managed output refuses promotion with recovery
guidance. The complete projected canonical target set is validated before any
source is written.

Subagents do not support local scope, partial `add --target`, `keep-local`,
user-global installation, or format translation.

Claude sources require YAML frontmatter with non-empty `name` and
`description`, plus a non-empty Markdown prompt body. Codex sources require
non-empty TOML `name`, `description`, and `developer_instructions`. A runtime
name that differs from the Capshelf item name warns but does not fail.

### Target coverage

`mcp/<name>` and `subagents/<name>` each have two candidate runtime targets,
and an item may carry one source or both, so `add`, `show`, and `status`
state which runtime targets an item covers, which it does not, and where
the missing source belongs.

`add` and `show` print a block in place of a single output path:

```text
✓ added project/data/mcp/deepwiki @ c2130d02a163
  source commit: 59d6b1bdc5e1cd2975e81f95e8ed9d594a0f55be
  targets:
    Claude  written  /Users/mg/code/infraloop/.mcp.json
    Codex   absent   no codex source in this item
  Codex reads mcp/deepwiki/codex.toml in your data repo.
  Once it is committed there: capshelf update mcp/deepwiki
```

The block prints whether or not there is a gap. `status` is a whole-project
overview, so it stays quiet on full coverage and prints one sub-line per item
that has a gap:

```text
  ✓   data/mcp/deepwiki                       7d4e24e177c5  up-to-date
      targets: Claude ✓  Codex ✗ — no codex source at the locked commit
        Codex reads mcp/deepwiki/codex.toml; once it is committed there: capshelf update mcp/deepwiki
```

Rules:

- **A gap is a fact, not a fault.** capshelf has no project-level declaration
  of which harnesses you use, so a one-target item is a valid install: exit
  stays 0, there is no `⚠` glyph, and `--strict` is unaffected.
- **The gap line names a canonical path, never a computed repair command.**
  `capshelf share <ref> --target <t> --from <file>` remains the convenient
  route when the file is already on disk.
- **Coverage is read at a commit, never at the worktree.** `add` reads the
  commit it just pinned; `show` and `status` read an installed item's locked
  `sourceCommit`, and `HEAD` for an item nothing has pinned.
- **Coverage can be unknown.** With the data repo unbound or the locked commit
  unreachable, capshelf cannot say which sources existed, so it prints
  `targets: unknown (<reason>)`, reports no gap, and emits `"present": null`
  with `"coverageState": "unknown"` in `--json`.
- **The Codex project-trust warning follows locked coverage.** An `mcp` item
  warns about Codex only when its locked commit has a Codex source.
  `codex-config` items keep the unconditional warning. When coverage is
  unknown the warning still prints — the gate removes a warning only on
  evidence.
- `settings/<name>` and `codex-config/<name>` have one candidate target each
  and are unchanged: no block, and no `targetCoverage` key in `--json`.
- `add bundles/<name>` reports no per-member coverage; its members' gaps show
  up in `status`.

`share` prints the same block for the item it just committed, so a one-target
share names the target it did not create a source for. `rm` reports every
output it reconciled, not the first.

In `--json`, `add`, `show`, `share`, and each `status` row gain
`targetCoverage`:

```json
"targetCoverage": [
  { "target": "claude", "present": true,  "sourcePath": "mcp/deepwiki/claude.json", "outputPath": ".mcp.json" },
  { "target": "codex",  "present": false, "sourcePath": "mcp/deepwiki/codex.toml",  "outputPath": ".codex/config.toml" }
]
```

The key is additive. `sources` keeps its present-only shape, `dst` keeps its
value, and the subagent `targets` array in `status --json` is untouched —
consumers filter `targetCoverage` on `present` instead.

### Pi extensions

A data repo extension is a directory with a required entry point:

```text
pi/extensions/<name>/
  index.ts
  package.json       # optional metadata/dependencies
  src/…
  .capshelf.yml      # optional catalog metadata, never materialized
```

`capshelf add pi-extensions/<name>` copies the pinned Git-visible content to
`.pi/extensions/<name>/`, where Pi auto-discovers `index.ts` after project
trust. The committed manifest uses `piExtensions`, the clone-local manifest
uses the same field, and the lock key is `data/pi-extensions/<name>` in the
selected lock. Extensions support the same project/local lifecycle as skills:
`add`, `share`, `move`, `apply`, `update`, `promote`, `keep-local`, `revert`, and
`rm`. Both Capshelf scopes materialize to Pi's project-local extension path;
Capshelf never writes user-global `~/.pi/agent/extensions`.

Pi extensions execute arbitrary TypeScript with the user's permissions after
Pi trusts the project. Capshelf emits `pi_extension_executes_code` runtime
warnings on `add`, `share`, `promote`, `show`, and installed-item `status`, but
does not sandbox code or claim that it has been reviewed. Inspect all extension
source before materializing or promoting it.

Capshelf does not edit `.pi/settings.json`, manage Pi packages, write global
`~/.pi/agent/extensions`, install dependencies, or invoke a package manager.
A non-empty `package.json.dependencies` produces the advisory
`pi_extension_dependencies_not_installed` warning. Neither Pi warning makes
`status --strict` fail. After materialization, run `/reload` in Pi or restart
Pi; capshelf does not signal running Pi processes.

### Plugins

A `plugins/<name>` item is a whole Claude Code plugin directory. A plugin is
more than its skills. It can hold agents, hooks, MCP servers, scripts, and
prompts, and its skills can read those files through `${CLAUDE_PLUGIN_ROOT}`.
A copy of one skill alone can break that skill. A plugin item copies the
whole directory.

```text
plugins/<name>/
  .claude-plugin/plugin.json   required. Its "name" is the item name
  .capshelf.yml                optional catalog metadata, never installed
  skills/  agents/  hooks/  scripts/  …
```

A directory under `plugins/` is an item only when it holds
`.claude-plugin/plugin.json` as a regular file. The item name is the `name`
in that manifest, because Claude Code names the plugin from that field. `ls`
does not list a directory whose manifest gives a different name. It prints a
warning that names both values. Capshelf never edits `plugin.json`, and it
never changes the `name` or the `version` in it.

A plugin installs where a skill installs. In the default layout that is
`.agents/skills/<name>/` with the `.claude/skills/<name>` symlink. In a
`--claude-only` project it is `.claude/skills/<name>/`. Claude Code loads
that directory as `<name>@skills-dir` in a trusted workspace. It then calls
the plugin's skills `<name>:<skill>` and its agents `<name>:<agent>`. Every
`add` of a plugin, from the shelf or from a URL, prints that name:

```text
✓ added project/data/plugins/gh-cli @ d86663c945b8
  source commit: 7410c7e8e3ba6aa84a6838fee305969915d5f142
  /home/mg/code/my-app/.agents/skills/gh-cli
  Claude Code loads it as gh-cli@skills-dir in a trusted workspace
```

Codex sees the skills only. Capshelf writes no Claude or Codex setting, cache, or
catalog to make a plugin load.

Plugins have the same lifecycle as skills, in project scope or local scope:
`add`, `share`, `move`, `get-path`, `apply`, `update`, `update --merge`,
`promote`, `keep-local`, `revert`, and `rm`. The manifest field is `plugins`,
and the lock key is `data/plugins/<name>`. `promote` requires
`.claude-plugin/plugin.json` in the installed copy, where a skill requires
`SKILL.md`. A bundle can include `plugins` members.

#### One folder for two kinds

The shelf can hold `skills/<name>` and `plugins/<name>` with the same name.
Many plugins hold a skill with the plugin's name. A shelf can hold that skill
first, and other projects can pin it before anyone adopts the plugin. If the
shelf refused the pair, the adopt would remove the skill those projects pin.

A project can install only one of the two, because both use the same folder.
`ls` marks the pair:

```text
data/  (from ~/code/agent-config)
  skills/rust-review                48b1e3147a66
  plugins/rust-review                0f31b250463f
    ^ skills/rust-review and plugins/rust-review both install to .agents/skills/rust-review. A project uses one of them.
```

A bare name that matches both kinds is ambiguous. Write `skills/<name>` or
`plugins/<name>`. A write that would give the folder a second owner refuses
with exit 3 and prints the switch:

```text
✗ .agents/skills/rust-review is already installed by data/plugins/rust-review (project scope)
  a project uses one of plugins/rust-review and skills/rust-review. To switch:
    capshelf rm plugins/rust-review
    capshelf add skills/rust-review
  after the switch, Claude Code calls the skill /rust-review (was rust-review:<skill>)
```

The check compares install folders, not lock keys. Names that differ only in
case or in Unicode form count as one folder. Every owner counts: the project
lock, the local lock, a remote row, a skills.sh row, and a folder that no
tool manages. `add`, `update`, `apply`, `move`, `revert`, and `share`
run the check before they write. `share` runs it with or without `--adopt`.
`add bundles/<name>` runs it for every member before it installs any
member. Two members that install to one folder, such as `skills/foo` and
`plugins/foo`, refuse the whole bundle. `apply` and `update` run it for a
remote row too. A named row refuses with
exit 3, and a sweep reports the row as an error.

`rm` does not refuse when another owner claims the folder. For a plugin
this includes skills.sh: `rm` of a tracked plugin row beside a skills.sh
row keeps the folder. `rm` of a skill that skills.sh claims still refuses. It removes its
own record and keeps the folder and its alias. The text output prints `kept
<folder>: it is installed by <owner>`, and `--json` adds `keptBy`. This
applies to a shelf entry and to a remote row. The exclude lines for the
folder stay while a local-scope entry or a remote row still uses them.
An interrupted `move` can leave one key in both locks. `rm` of one scope
then keeps the folder for the other scope. `status`, `apply`, and `update`
refuse that state until one owner is removed.

`rm` keeps a mounted volume inside the item folder, for example a container's
`node_modules`. It deletes everything else, then removes the aliases, then the
lock row. The text output prints `! kept <path>: it is a mounted volume` for
each volume, and `--json` adds `keptMountPoints` when the list is not empty.
The consent prompt does not list files on the volume, because `rm` does not
delete them. A later `add` of the item accepts the folder that holds the volume.
`rm` also deletes a read-only tree, for example a Go module cache. It gives
the owner write access to each folder first. If the delete fails, the aliases
and the lock row stay, and a rerun finishes the removal.

A first `add` can take an unmanaged folder at the exact install path when
its content matches the pin. The add keeps the ignored local files in that
folder, so its install consent reads them with the pinned tree. An unmanaged folder whose name only folds to
the item name, such as `.agents/skills/RR` for `rr`, always refuses. This
is also true when a lock entry or a remote row tracks `rr`, for example an
`apply` that would create the missing `rr` folder beside `RR`. `rm` of `rr`
still deletes its own folder and keeps `RR`.

Capshelf sees one project at a time. It cannot know when the last project
has switched from the skill to the plugin. It therefore never removes
`skills/<name>` from the shelf. A person removes it from the data repo.

#### What a plugin runs

A plugin can run commands with no request from the agent. A hook runs on a
Claude Code event, and an MCP server starts with the session. Capshelf reads
both from the pinned tree:

| entry | read from |
|---|---|
| hooks | `hooks/hooks.json`, and the file that the manifest `hooks` field names |
| MCP servers | `.mcp.json`, and the manifest `mcpServers` field: an object, a path to a JSON file, or a list of these |

The manifest `hooks` file adds to `hooks/hooks.json`. It does not replace it.
The `runs` block shows each hook with its event, its command, and its
matcher. It shows each MCP server with its name and its command, or its URL
when the server has no command. Under each row, it shows the `type`, `url`,
`args`, and `headersHelper` values that the row leaves out. It shows the names
in `env`, and the names of the other settings. It never shows a value from
`env` or `headers`, because that value can be a secret. Capshelf
quotes each argument of an MCP command for a POSIX shell, so the argument
boundaries show:

```text
  runs      1 hook, with no request from the agent
              SessionStart   bash hooks/setup.sh
            These hooks run in every Claude Code session in this project.
```

A plugin that runs nothing shows `runs      no hooks, no MCP servers`.
Capshelf does not guess. Some declarations cannot be read: a file that does
not parse, a file that holds a `__proto__` key, a manifest path outside the plugin, or a symlinked default file.
Each one shows as `unknown: <path> could not be read`. An unknown entry
never reads as "no hooks". For an item from a repository URL, capshelf
resolves the links before it reads the declarations. See Links in a remote
item. In all other cases, capshelf never follows a symlink. A symlink at a
declaration path, or at a directory above one such as `hooks/` or
`.claude-plugin/`, is one unknown entry for that path. The match folds case
and Unicode form, so a `HOOKS` symlink counts for `hooks/hooks.json`.

A volume that folds case or Unicode normalization can load a file whose
name differs from the declaration path, for example `HOOKS/hooks.json`.
Capshelf reads only the exact path. Each such file shows as `unknown: <path>
differs only in case from <declaration>; capshelf does not read it`.

Hooks and MCP servers are not the only commands that a plugin can run.
Capshelf does not list the other ones. It reports each of them as an
`unknown` entry:

| source | entry |
|---|---|
| `monitors/monitors.json` | `declares background monitors; capshelf does not list them` |
| manifest `monitors` or `experimental.monitors` | `declares monitors; capshelf does not list them` |
| `.lsp.json` | `declares LSP servers; capshelf does not list them` |
| manifest `lspServers` | `declares lspServers; capshelf does not list them` |
| a different manifest key | `declares "<key>"; capshelf does not know what it runs` |

These manifest keys give no entry: `$schema`, `name`, `version`,
`description`, `author`, `homepage`, `repository`, `license`, `keywords`,
`skills`, `agents`, `commands`, `outputStyles`, `themes`, `workflows`,
`evals`, `hooks`, and `mcpServers`. Capshelf does not evaluate a command, and
it does not claim that the list is complete. It shows what it read.

#### Consent for a plugin

A write asks before it puts a plugin's commands where Claude Code runs them.
There are three consent points:

1. **Install.** `add plugins/<name>` from the shelf asks when the plugin
   runs a hook or an MCP server, or has an `unknown` entry. `add <url>` asks for every install, and its
   prompt shows the same `runs` block.
2. **Pin move.** A shelf `update` asks when the new tree runs an entry that
   the old tree did not. An entry is one hook (event, matcher, and all its
   settings) or one MCP server (name and all its settings). A change to any
   setting, such as `headersHelper` or an `env` value, is a new entry. The
   order of the keys and the file of the entry do not count. A removed entry
   asks nothing. A remote `update` asks for every pin move,
   and its prompt shows the new entries.
3. **Project scope.** `add plugins/<name>` in project scope, `move --to
   project`, and `share --adopt --to project` ask, because the project commit
   gives the plugin to every teammate. `move --to project` reads both the
   pinned tree and the installed folder. It asks for an entry that only the
   installed folder holds, such as an unpinned `hooks/hooks.json`.
   `share --to project` reads the exact files that it commits, before any
   data-repo write. A change to the folder while the prompt is open makes
   the commit check refuse. A shared plugin must carry
   `.claude-plugin/plugin.json` in those files. When an ignore rule keeps
   the manifest out, the share refuses and names the rule:

```text
  plugins/gh-cli runs 1 hook.
  project scope commits it. The hooks then run in every teammate's
  Claude Code session after they trust this workspace.
Commit it to the project? [y/N]
```

A shelf write asks only when the plugin has an entry. An `unknown` entry
always counts as an entry, at all three points. One command asks once, for all of its points.

A skill whose folder holds `.claude-plugin/plugin.json` is a plugin to
Claude Code. Claude Code loads it as `<name>@skills-dir` and runs its hooks.
Capshelf gives that skill the same consent points as a plugin, with the same
`runs` block. The remote `add <url>` and `update` prompts for that skill also
show the `runs` block. The skill keeps its name and its install folder.
A manifest path that differs only in case, such as
`.Claude-Plugin/plugin.json`, also makes the skill a plugin.

With no terminal, or with `--json`, each point refuses with exit 3 unless
`--yes` is given. The refusal names the entries:

```text
✗ not installing plugins/gh-cli without consent — it runs 1 hook in every Claude Code session in this project
  plugin    plugins/gh-cli
  runs      1 hook, with no request from the agent
              SessionStart   bash hooks/setup.sh
            These hooks run in every Claude Code session in this project.

  capshelf does not review this content. Your agent runs it with your permissions.
  review it first, then authorize with --yes. See what it runs: capshelf show plugins/gh-cli
```

`--yes` prints the same block to stderr, so `--json` output on stdout stays
clean. `add bundles/<name>` asks once for every plugin member that has an
entry.

Point 2 has a limit for shelf plugins. A script can change while its hook
line stays the same: `bash hooks/setup.sh` stays, and `hooks/setup.sh` gets
new content. That is not a new entry, so a shelf `update` does not ask.
Review the diff with `capshelf status plugins/<name> --diff-view upstream`
before the update. A remote `update` asks for every pin move, so the limit
does not apply to it.

`update --merge` of a shelf plugin cannot take `--yes` for point 2. If the
merge adds an entry, run it in a terminal and answer the prompt. To take the
new tree without your local edits, run
`capshelf update plugins/<name> --discard-local --yes` with no `--merge` (with `--local` for a local-scope plugin).

The update installs exactly the tree that the prompt showed. A commit to
the data repo after the prompt does not reach the folder.

Point 2 also reads the ignored local files that the update keeps in the
installed folder. Both the old and the new tree get these files. An
unchanged local file therefore asks nothing alone. A kept local manifest
beside a new upstream hook makes that hook run, so the update asks.

`update --merge` reads the merged files for point 2, not the upstream tree
alone. A merge can run a command that neither side runs alone. For example,
the local copy adds a manifest and the upstream adds `hooks/hooks.json`. The
merged files then run the hook, and the update asks. The same rule applies
to a skill, and to a remote `update --merge`, whose prompt lists the entries
of the merged files.

A new tree whose `plugin.json` gives a different name refuses before any
write. This applies to `update`, `update --merge`, `promote`, and
`share --adopt`. A rename needs a new item: `rm` the old one, then `add` the
new one. For `update --merge`, shelf or remote, the check also reads the
merged files and the installed files that the merge keeps, such as an
ignored manifest. A local edit that renames the plugin therefore refuses
too.

#### Plugins in status

`status` reports what a plugin runs at the end of its row. A count of zero
prints nothing:

```text
project/
  ✓   data/plugins/gh-cli                     d86663c945b8  up-to-date   hooks: 1
```

A row can end with `hooks: <n>`, `MCP: <n>`, and `runs: unknown`. The counts
come from the installed copy. For a clean row that is the pinned tree. For a
drifted row it is what Claude Code loads.

Claude Code loads a skills-dir plugin only in a trusted workspace. `status`
looks up trust the way Claude Code does. It reads
`projects["<path>"].hasTrustDialogAccepted` from `~/.claude.json` for these
paths, in this order:

1. The project path and its real path.
2. The Git root of the project, if there is one.
3. Each parent directory, up to the Git root. With no Git root, the walk
   goes up to the filesystem root.

One `true` value makes the workspace trusted. When `CLAUDE_CODE_SANDBOXED`
is set, the workspace is trusted, as in Claude Code. `status` never writes
`~/.claude.json`. In an untrusted workspace, one hint follows the first
plugin row:

```text
      Claude Code does not load plugins in an untrusted workspace. Open the project in Claude Code and trust it.
```

In `status --json`, a plugin row has two more fields. No other kind gets
them:

- `runs`: `{ "hooks": <n>, "mcpServers": <n>, "unknown": [<entry>, …] }`.
- `claudeTrust`: `"trusted"`, `"untrusted"`, or `"unknown"`. It is
  `"unknown"` when `~/.claude.json` is missing or cannot be read.

#### The shelves fence

Capshelf 0.13 drops every manifest field it does not know when it saves the
manifest. It would delete the `plugins` array with no error. One 0.13
command, `data upstream`, saves the manifest without a read of the lock, so
lock version 5 alone cannot stop it.

0.13 does refuse every manifest that holds a `shelves` key. That key is
reserved for multi-shelf federation. A manifest with a plugin therefore also
holds this fence:

```json
"shelves": "plugin items: this project needs a capshelf release that supports plugins"
```

0.13 then refuses with a federation message:
`declares "shelves": this project uses multi-shelf federation ... upgrade capshelf`.
The advice is correct. The real reason is in the value.

`.capshelf/local.json` gets the same fence when its `plugins` array is not
empty. The fence and the array are in one file, and capshelf writes that
file in one atomic step. When the last plugin leaves the file, the fence goes
too. Do not edit the fence by hand. This capshelf accepts the exact fence
string only, and it refuses any other `shelves` value.

### Bundles

A bundle is a named set of items defined as a single YAML file at the data
repo root, so "set up a new Go service" is one command:

```yaml
# bundles/go-backend.yml
description: Everything a Go backend service needs.
tags: [go, backend]
includes:
  skills:   [security-review, go-test-writer]
  settings: [permissions-base, permissions-go]
  mcp:      [github, postgres-local]
  codex-config: [defaults]
```

```bash
capshelf ls                          # bundles/ section appended
capshelf search "go backend"         # bundles rank alongside items
capshelf show bundles/go-backend     # preview members + install state
capshelf add bundles/go-backend      # expand
```

Semantics:

- **A bundle is a macro, not a versioning unit.** Expansion installs each
  member through the same pipeline as `capshelf add <kind>/<name>` — same
  checks, same `requires` warnings, same `conflicts-with` refusals, same
  independent lock entries. The bundle leaves **no trace** in the manifest
  or lock; the `bundle` field in `add --json` output is the only echo.
- **All-or-nothing.** Every deterministic refusal (missing member,
  conflict, cross-scope ownership, untracked target, dirty data-repo path,
  fragment unmanaged collision) is caught in a read-only preflight. Any
  failure prints a per-member report, makes no writes, and exits 3.
- **One consent prompt for the whole expansion.** Destructive collateral from
  fragment members — drifted managed contributions and JSONC/TOML comment
  loss — is planned across every member before the first install and gated
  exactly like a standalone `add`. `add bundles/<name> --yes` authorizes the
  enumerated loss for the whole bundle.
- **Converge on re-run.** Already-installed members are skipped with a
  note — never re-applied or pin-bumped (pin movement is `update`'s job).
  Re-running after the team grows the bundle adds only the new members.
- **Bundle names**: item-name rules plus `:` is rejected. Member names are
  bare (the kind is structural); member order within a kind flows into the
  manifest, so bundle authors control fragment merge precedence. Only
  `.yml` is recognized; `.yaml` warns and is ignored. Bundles cannot
  include bundles.
- **Scope**: `add bundles/<name> --local` works for copy-directory members
  (skills, plugins, and Pi extensions); every project-only member (fragments
  and subagents) fails preflight with one aggregated error naming all
  unsupported members.
- **Freshness**: the bundle file is read from the data repo working tree
  and may be uncommitted (nothing pins it); member items still require
  clean, committed paths individually.
- **Reads degrade, installs refuse.** A malformed bundle stays visible in
  `ls` (name-only, stderr warning) but `add` refuses it. `add` also refuses
  a bundle with an `includes` kind that this capshelf version does not know.
  `add` also refuses a bundle that has no `includes` field but has another
  top-level field besides `description` and `tags`. A misspelled `includes`
  causes this case. A bundle with `includes` ignores unknown top-level fields.
- `rm`, `status`, `update`, `promote`, and every other item command keep
  rejecting `bundles/<name>` — after expansion the members are ordinary
  items, and a traceless macro has nothing for them to operate on.

Bundles can include `pi-extensions` members. Like standalone extension adds,
they install at project scope by default and in clone-local scope when the
bundle is added with `--local`.

Bundles can also include `subagents` members. Subagents are project-scope only,
so a bundle containing one is rejected as a unit when added with `--local`.

Bundles can include `plugins` members. The expansion asks once for every
plugin member that runs a hook or an MCP server, or has an `unknown` entry.
See Consent for a plugin.

Bundle exit codes:

| situation | code |
|---|---|
| `add bundles/<x>`: bundle file not found | 2 |
| `add bundles/<x>`: any preflight failure, malformed/unsupported bundle file, or `--local` with project-only members | 3 (per-member report printed first) |
| `add bundles/<x>`: all members already installed, or empty bundle | 0 |
| `add bundles/<x>`: unmet `requires` across the expanded set | 0 + stderr warning + JSON `missingRequires` |
| `show bundles/<x>`: bundle not found | 2 |
| `show bundles/<x>` with `--target`/`--no-content` | 3 |
| `bundles/<name>` passed to any other item command | 1 (invalid-kind error pointing at `add`/`show`) |

## Discovery

### The picker

`capshelf add` with no item opens an interactive list of everything on the
shelf: every data item and every bundle. `capshelf init` opens the same list
once, after it finishes. `capshelf share` and `capshelf promote` with no item
open the same picker over their own rows. See *share and promote* below.
`capshelf add <url>` opens it over what a repository offers. See Remote
skills.

| key | action |
|---|---|
| any character | filter the list |
| left / right | switch item type |
| up / down | move |
| tab | mark or unmark the row |
| Ctrl-V | open or close the focused diff in the promote picker |
| q | close the diff overlay |
| enter | act on every marked row: install, share, or promote, per verb |
| esc | cancel and change nothing |

A menu across the top selects the item type: `All`, then every kind the data
repo holds. A kind with no items gets no tab. `left` and `right` move between
them and wrap at both ends. The list then shows that type only, so a query can
match nothing outside it.

`left` and `right` do not move a text cursor inside the query. Correct a typo
with backspace.

The `All` tab groups the list under one heading per kind while the search box
is empty. Once you type, the headings go and the list is ranked.

Typing filters by fuzzy subsequence, not by substring: the characters must
appear in order and gaps are allowed, so `secrev` finds
`skills/security-review`. Scoring is fzf's FuzzyMatchV1 with fzf's tiebreaks
and smart case — a lowercase query ignores case, and one capital letter
makes the query case-sensitive. A query matches against the ref, the tags,
and the description, weighted ref 8, tags 4, description 2, so a name match
beats a description match unless it is far sloppier. The picker reads no
item content. Whitespace splits the query into terms, and every term must
match, exactly as `capshelf search` defines a query. Space is always query
text; only `tab` marks a row. `capshelf search` is unchanged and still
matches exact substrings. The design rationale is in
[`docs/architecture.md`](architecture.md) under Interactive selection.

An item the project already has stays in the list, struck through and grey. It
cannot be marked. The cursor can still rest on a struck-through row, and the
detail column then shows why the row is off: that reason is what the row is
for. `tab` on such a row does nothing. A bundle is always offered, because a bundle is a manifest
macro and is never locked. Members that are already present are skipped when
the bundle expands.

The picker installs each selection independently, unlike `add
bundles/<name>`: one bundle member that fails preflight refuses the whole
bundle, while a picker failure reports its reason and the retry command for
that one item, and the other selections stay installed. `capshelf add` with
no item exits 3 if any selection failed. `capshelf init` still exits 0,
because its exit code answers whether the project is initialized.

The picker needs a terminal on both stdin and stderr, and that terminal must
declare capabilities. `TERM=dumb` is refused, and so is an unset or empty
`TERM`, because a terminal with no capabilities cannot run a full-screen
prompt. The picker draws on stderr, so stdout stays free for command output
and `capshelf add > out.txt` keeps working. Without a usable terminal,
`capshelf add` with no item exits 3 and asks for an item ref. `capshelf
init` prints the reason and continues. An empty shelf also keeps the picker
closed: with no items or bundles in the data repo, `add` exits 3 with `the
data repo has no items or bundles yet`, and `init` prints the same reason
and continues. `capshelf add --json` and `capshelf add --target` with no
item are refused for the same reason. A script cannot answer a prompt.

Before the frame opens, the picker prints each data-repo catalog warning to
stderr as `⚠ <warning>`. Every string the picker renders from the data repo
or the filesystem has terminal control characters replaced with spaces
first, so untrusted text cannot drive the terminal.

#### share and promote

`capshelf share` with no item opens the same picker over this project's
unmanaged config values. Each row is one legal `--pick` path. A settings or
codex-config row is one config path in `.claude/settings.json` or
`.codex/config.toml`, parents included. An MCP row is one server in one output
file. A server present in both outputs gets two rows. Mark both rows and the
share covers both outputs with no `--target`. Mark one row and the share
carries `--target claude` or `--target codex`. The detail column shows a shape
summary (`2 keys`, `3 entries`, `string`), never the value itself. A key
that contains a literal `.`, an empty key, or a key that holds a control
character has no `--pick` syntax. Its nearest ancestor row covers it. At the
top level such a key is a disabled row that reads `no --pick syntax for this
key · share it with --from`.

Marked rows group into items. MCP rows group by server name, and the server
name becomes the item name. Settings rows form one item, and codex-config rows
form another. The picker asks for each new item's name once, after the
full-screen prompt closes. It refuses a name the data repo already holds and
an unsafe name. An empty answer skips that item. A marked ancestor path drops
its marked descendants, because both marks name the same fragment.

The list also holds every untracked skill, Pi extension, and subagent found
on disk. A skill or Pi extension row is one directory. Its detail shows the
source path and a file count, never file contents. A subagent row is one
runtime output file, like an MCP row. Mark both files and the share needs no
`--target`. Mark one file and the command carries it. The item name comes
from the directory or file name, so these rows need no name prompt. Skills
share to local scope, and Pi extensions and subagents share to project
scope. A skill that project Git already tracks shares to project scope.
Each is the named command's own default, so the printed command
carries no `--to` flag. An item the
named command would refuse stays visible, struck through, with the refusal
in its detail column.

Each shared item prints the same lines a named `share` prints, then the
non-interactive command that repeats it. A named pick-based share also reports
that command, and its `--json` carries it as `equivalentCommand`. Printed
equivalent and retry commands repeat the global `--data` override when this
run used it, and single-quote any argument that is not shell-safe, so they
paste as-is. When no
output holds an unmanaged value and no untracked item is on disk, the picker
does not open. `share` lists the outputs and directories it looked in and
exits 0.

`capshelf promote` with no item opens the picker over the tracked data items.
A row whose status state has something to promote can be marked. Every other
row stays visible, struck through, with the reason in its detail column. A
clean item says `nothing to promote`. Output drift says `run capshelf apply,
not promote`. A canonical source hidden from git by an index flag or an ignore
rule says `git is not watching <paths>`. The index bits it detects are
`--assume-unchanged` and `--skip-worktree`, every hidden path is joined by
commas, and the row is disabled in every state, even one that could
otherwise promote. The check runs again per marked item after the prompt
closes. `capshelf promote <item>` runs the same check before it writes and
refuses with the same message. The detail for a promotable item names
the file that changed: the installed path for a local edit, or the data-repo
canonical file for a dirty source. Each marked item promotes independently.
The commit message is `-m` when given, and the default `promote` message
otherwise. A failure names its reason and the retry command, the other items
stay promoted, and any failure exits 3. `promote --local` with no item lists
the clone-local items instead. When the selected scope tracks no data items,
the picker does not open; `promote` says so and exits 0. The run ends with
one `✓ N promoted` summary line, and with the `committed to local data
repo:` block once when anything committed.

Press Ctrl-V to open the focused item's diff. The overlay loads only that item.
Use Up, Down, Page Up, or Page Down to scroll. Press Ctrl-V or q to close the
overlay, or Esc to cancel the picker. Ctrl-D cannot carry this binding: the
readline layer under the prompt reads `0x04` as end of input and stops key
delivery.

The diff compares the item at data-repo HEAD with the candidate that promote
would publish. It covers copy items, fragments, and subagents. Syntax
highlighting uses the file extension. It includes TypeScript, Python, Go,
Rust, C, and Capshelf config formats. Unknown extensions stay plain. Source
and file-name control characters are replaced before terminal output. A
binary change shows a summary. A preview over 10,000 lines points to
`capshelf status --diff` for the full output.

A finished preview records the item base and candidate. Promote compares both
values again before it writes. A change refuses that item and asks for a new
preview.

Both pickers re-read the project and the data repo after the prompt closes. A
value that changed while the picker was open fails its own row instead of
being committed from a stale read. With no item, `share` refuses `--json`,
`--from`, `--pick`, `--target`, and `--to`. With no item, `promote` refuses
`--json` and `--stale-ok`.

### search

`capshelf search <query...> [--kind <kind>] [--json]` searches data items in
the bound data repo plus bundled system items across four fields: the
`<kind>/<name>` ref, tags, the resolved description, and item content
(git-visible files for copy items; canonical source files for fragments — the
installed merged outputs are never read, so one fragment's text is never
attributed to another).

The query is split on whitespace into terms; every term must match (AND) as a
case-insensitive substring of some field. Results are ranked by summed field
weights (name 8, tag 4, description 2, content 1), tie-broken by `kind/name`.
Content scanning skips files over 256 KiB, files containing a NUL byte, and
`.capshelf.yml` itself. Zero matches print `(no matches)` (or `"results": []`)
and exit 0 — an empty answer is a valid answer. Tag filtering belongs to
`ls --tag`; putting tags in the query already matches them.

```bash
capshelf search "sql injection"
capshelf search security --kind skills --json
```

Bundles are searched too (when no `--kind` filter is set): a bundle scores
its name, tags, and description with the same weights, and its member refs
score as the content field — `search postgres` surfaces the bundle that
includes `mcp/postgres-local`. Bundles interleave into the human ranked
list with a `bundles/` prefix; `search --json` keeps `results` items-only
and appends a sibling top-level `bundles` key.

### Item metadata

Items can carry catalog metadata from two sources: an optional
`.capshelf.yml` sidecar at the item directory root in the data repo (all
kinds) and SKILL.md YAML frontmatter (skills only). The sidecar declares
`description`, `tags`, `requires`, `conflicts-with` (kind-qualified
`<kind>/<name>` refs), and `needs`; frontmatter contributes only a fallback
`description`.

For skills, the sidecar `description` is optional and usually unnecessary —
frontmatter fills it in. Use a sidecar `description` on a skill only when
the catalog blurb should differ from the trigger phrasing, or to tune copy
without shipping a content change: a frontmatter edit is content drift,
while a sidecar edit causes none. When both exist, the sidecar wins. The
full rationale is in [`docs/architecture.md`](architecture.md) under Item
metadata.

`ls` appends a description (truncated to 60 characters) and `#tags` to each
row; `ls --json` rows gain optional `description` and `tags` fields
(append-only, omitted when absent). `ls --here` enriches installed rows
best-effort from the bound data repo's working tree — when no data repo is
bound or the item no longer exists upstream, the fields are omitted and
nothing fails.

`show <item>` prints the full metadata between the lock info and the content
dump — description, tags, and each `requires`/`conflicts-with` ref with its
install state (`installed` means present in either `capshelf.lock.json` or
`local.lock.json`). `show --json` always includes a `metadata` object with
`tags`, `requires`, `conflictsWith`, and `needs` (possibly empty) so consumers
can rely on the keys; `description` is included when present.

The text output replaces each terminal control character with a space. This
covers file names, file content, the description, the tags, and the label.
Line breaks and tabs stay. An ESC sequence in a repository file therefore
cannot clear or forge the output that you review. `--json` keeps the exact
text.

The sidecar is catalog data, not item content: it is never hashed or
materialized into projects. Tags, descriptions, and relations remain live
catalog data and need no project update. Declared needs are pinned separately
in the lock: `status` can report a requirements update while content
stays `ok`, and `update` refreshes that snapshot without rewriting unchanged
installed bytes. Malformed metadata warns and degrades per field.

#### declared needs

All item kinds may declare:

```yaml
needs:
  network: [api.example.com]
  env: [EXAMPLE_TOKEN]
  bin: [example-cli]
```

`network` values are lowercase bare hostnames; environment-variable and
command names preserve case. Invalid entries warn and are dropped. `add` and
`show` display `env`/`bin` declarations but never probe the host environment.

Capshelf treats all three fields as runtime-neutral declarations. It does not
inspect external runtime policy, check whether a requirement is satisfied, or
change runtime configuration. `status --json` includes `needsState` and
`lockedNeeds` for data items; `show --json` carries current metadata needs plus
installed `lockedNeeds`. Bundle previews union current member needs, while
bundle installs pin each member's declaration.

#### add enforcement

`add` enforces sidecar relations before any writes, on both scopes:

- **`requires` — warn, exit 0.** Each required ref missing from both locks is
  printed to stderr with the exact fix command
  (`<ref> — install with: capshelf add <ref>`); `add --json` appends a
  `missingRequires` array (omitted when empty). The install still succeeds —
  exit 5 stays reserved for a future `doctor`/strict audit.
- **`conflicts-with` — refuse, exit 3, no override flag.** The check is
  symmetric: it refuses when the new item declares a conflict with an
  installed item, or when any installed data item declares a conflict with
  the new item. The error names the declaring sidecar and the two escape
  hatches: remove the conflicting item (`capshelf rm <ref>`), or fix a stale
  declaration in the data repo and commit.

Refs pointing at items deleted upstream are reported as missing requires and
skipped for conflicts — `add` never fails because a referenced item is gone.
Only `add` enforces relations; `update`, `apply`, and `rm` do not re-check.

### validate

`capshelf validate [<item>] [--here] [--strict] [--json]` lints skills. It
reads files and writes nothing. It checks only the `skills` kind. A ref to
another kind exits 3.

The command selects skills as follows:

| command | skills it checks |
|---|---|
| `validate` | every skill in the working tree of the bound data repo |
| `validate skills/<name>` | that skill in the data repo, or the bundled system skill of that name |
| `validate --here` | every skill in `capshelf.lock.json` and `local.lock.json`, read from its installed path |
| `validate skills/<name> --here` | the installed copy of that skill |

In the data repo, the item files are the files that Git can see. A file that
`.gitignore` hides does not count, because `add` does not deliver it. An
unknown item exits 2.

Each check gives `pass`, `warn`, `fail`, or `skip`. A check skips when an
earlier check makes it impossible, for example when SKILL.md is missing.

| check | fail | warn |
|---|---|---|
| `skill-md` | SKILL.md is missing | |
| `frontmatter` | no opening `---`, no closing `---`, invalid YAML, not a mapping, or larger than 16 KiB | |
| `name` | `name` is not a string, or differs from the directory name | `name` is missing |
| `description` | missing, empty, not a string, or longer than 1024 characters | longer than about 100 tokens |
| `body-lines` | | the body after the frontmatter has more than 500 lines |
| `links` | a relative Markdown link is absolute, leaves the item, or names no file in the item | |
| `file-refs` | | a `scripts/`, `references/`, or `assets/` path in code names no file in the item |
| `steps` | | the body has no numbered list of two or more items, and fewer than two numbered headings |
| `error-recovery` | | no heading names errors, troubleshooting, recovery, failures, or problems. Or that section has no table, or each fix in the table only says to try again |

The token count is an estimate: the number of characters divided by 4,
rounded up. The agent loads the name and description of every skill in each
session, so a short description costs less. The body and the files under the
skill load only when the agent uses it. Move long detail into reference files.

The `links` check skips URLs with a scheme, links to an anchor in the same
file, and links inside code. It removes a `#fragment` or `?query` and decodes
`%20`-style escapes before it looks up the file. A link to a directory
resolves when the item has a file under that directory.

The `steps` and `error-recovery` checks are heuristics for a style guide. A
skill states its procedure as numbered steps. Each step has one objective, a
concrete command, and a check of the result. The skill also has a table of
failures and their fixes. The two checks look only for the shape. They do not
read the steps. They never fail.

The text output prints one line for each skill, one line for each check, and
a summary line:

```text
skills/deploy (data repo)  warn
  ✓ skill-md        SKILL.md is present
  ✓ frontmatter     frontmatter parses
  ✓ name            "name" is "deploy"
  ✓ description     description is about 18 tokens
  ✓ body-lines      body has 42 lines
  ✓ links           3 relative links checked, all resolve
  ✓ file-refs       1 referenced file checked, all in the item
  ✓ steps           5 numbered steps
  ⚠ error-recovery  no error-recovery section; add a heading such as Troubleshooting with a table of failures and fixes
1 skill: 0 pass, 1 warn, 0 fail
```

`--json` prints the same facts:

```json
{
  "strict": false,
  "summary": { "items": 1, "pass": 0, "warn": 1, "fail": 0 },
  "items": [
    {
      "ref": "skills/deploy",
      "source": "data",
      "location": "data-repo",
      "path": "/home/me/agent-config/skills/deploy",
      "result": "warn",
      "checks": [
        { "id": "skill-md", "status": "pass", "message": "SKILL.md is present" }
      ]
    }
  ]
}
```

`location` is `data-repo`, `system`, `project`, or `local`. `path` is `null`
for a bundled system skill. A skill that capshelf cannot read has `result`
`fail`, an empty `checks` list, and an `error` field. Each check can have a
`details` list, for example the broken links.

The exit code is 0 when no check fails. Warnings exit 0. A failed check exits
4. With `--strict`, a warning also exits 4.

## The agent guide

`capshelf agent-guide` prints the guide for coding agents. With no topic, it
prints the safety rules and the topic list. With a topic, it prints that page:

```bash
capshelf agent-guide
capshelf agent-guide workflow
capshelf agent-guide remote-skills --json
```

The guide is in the binary, so it always matches the installed version. The
command needs no project and no data repo. It writes nothing, and it skips the
startup update check. An unknown topic exits 2 and lists the topics.

With `--json`, the output has four fields. `cliVersion` is the version of the
binary. `topic` is the topic name, or `null` for the index. `topics` lists the
`name` and `summary` of each topic. `markdown` is the page.

`init` installs the bundled `capshelf` skill. The skill is a short pointer to
this command, and a project commits it. It names no version. A binary upgrade
that does not change the skill text causes no change in the project.

`update` and `init` write a new system pin only when the skill content
changes. They keep `cliVersion` and `appliedAt` when the content is the same.

A project from an older capshelf version has the full guide in its skill. Run
`capshelf update skills/capshelf` once, and commit the skill and the lock.
Upgrade capshelf on each machine first.

capshelf compares the project's skill with the skill in the binary before each
command. It compares the content, not the version. After an upgrade that does
not change the skill, capshelf does nothing.

If the project's skill is from an older capshelf, a command that writes project
files replaces it first. These commands are `add`, `rm`, `apply`, `update`,
`revert`, `keep-local`, `share`, `move`, and `promote`. The command then prints:

```text
✓ updated skills/capshelf to match this capshelf
  commit the changed files: .agents/skills/capshelf and .capshelf/capshelf.lock.json
```

capshelf does not replace a skill that has local edits. It does not replace a
skill with `--dry-run`. Other commands do not write files. In these cases, the
command prints a warning instead:

```text
⚠ this project's skills/capshelf is from an older capshelf
  run: capshelf update skills/capshelf, then commit the changed files
```

`status` shows the same fact in the skill's row, so it prints no warning.
`init` prints no warning. The notice does not change the exit code.

With `--json`, stdout does not change. The notice goes to stderr as one JSON
line. `code` is `system_skill_older`, `system_skill_edited`,
`system_skill_newer`, or `system_skill_updated`:

```json
{"notice":{"code":"system_skill_older","item":"skills/capshelf","message":"this project's skills/capshelf is from an older capshelf","action":"run: capshelf update skills/capshelf, then commit the changed files"}}
```

If a newer capshelf wrote the project's skill, capshelf never replaces it. The
warning tells you to upgrade capshelf. The lock entry's `cliVersion` tells
capshelf which binary is newer. In this case:

- `update` does not replace the skill. The row is an error and the command
  exits 3. Only a named update with consent restores the older skill:
  `capshelf update skills/capshelf --yes`.
- `init` on a fresh clone keeps the committed skill and its lock entry.
- `apply` reports an error that tells you to upgrade capshelf.

capshelf 0.15 and earlier do not have this check. On those binaries, `update`
replaces the newer skill.

An agent reads the skill only when it selects it. To show the pointer in each
session, add this text to the project's `AGENTS.md`:

```markdown
This project uses capshelf for shared agent config. Before you change that
config, run `capshelf agent-guide` and follow it.
```

This step is optional. Capshelf does not add or edit this text. In a test with
Claude Code 2.1.332, Claude Code did not load `AGENTS.md` when the project also
had a `CLAUDE.md`. In such a project, add the text to `CLAUDE.md`, or import
the file there with `@AGENTS.md`.

### Always-loaded context

An agent reads some text before the user types the first prompt. It lists
each skill it can use by name and description. It also starts each MCP
server that it uses, and it loads the tool definitions of
that server. These costs grow with each skill and each server.

`capshelf status` ends with a `context/` section. It has one line for each
runtime target that loads something:

```text
context/  (always loaded, estimated at 4 characters per token)
  Claude  12 skills ~1340 tokens (9 capshelf, 2 user, 1 project)   MCP servers: 3 (2 project, 1 from plugins)
      ! .claude/skills/deep-audit: ~420 tokens, over the 250-token warning level
      not measured: 1 enabled Claude marketplace plugin (tools@market)
  Codex   10 skills ~1100 tokens (10 capshelf)   MCP servers: 1
  Pi      10 skills ~1900 tokens (10 capshelf)   MCP servers: 0
```

The token value is an estimate, not a tokenizer count. Capshelf counts the
characters of the skill name and the `description` in the `SKILL.md`
frontmatter, and divides by 4. It counts code points, not bytes. It uses
the frontmatter because the agent reads the frontmatter. A sidecar
`description` is catalog data, and the agent does not see it. A skill with
no readable frontmatter counts its folder name only. The runtime adds a
small format cost for each entry, and the estimate does not include it.
Pi also lists the absolute path of each skill file, so the Pi estimate
counts the path too.

The fact comes from the files that each runtime reads in the project, not
from the lock:

| Target | Skills | MCP servers |
|---|---|---|
| Claude | `.claude/skills/<name>/SKILL.md`, plus the user-level Claude skills | the `mcpServers` keys in `.mcp.json`, plus the servers of each plugin folder in `.claude/skills` |
| Codex | `.agents/skills/<name>/SKILL.md`, plus the user-level Codex skills | the `mcp_servers` tables in `.codex/config.toml` |
| Pi | `.pi/skills/`, then `.agents/skills/`, then `~/.pi/agent/skills/`, then `~/.agents/skills/` | the `mcpServers` keys in `.pi/mcp.json` that add a server |

Pi searches each skills folder recursively. A folder with a `SKILL.md` is
one skill, and Pi does not look inside it. A bare `<name>.md` file counts
only directly in `.pi/skills/` or in `~/.pi/agent/skills/`. Pi skips hidden
entries and a skill with no `description`. Pi keeps the first skill that it
finds for each name, so it counts that skill only. `PI_CODING_AGENT_DIR`
replaces `~/.pi/agent`. A `.pi/mcp.json` entry with `enabled: false` is not
counted. An entry with no `command`, `url`, or `type` changes a user-level
server and is not counted. Pi reads the project folders only after the
user trusts the project. The estimate does not check trust.

A folder that holds `.claude-plugin/plugin.json` is a plugin. Its skills in
`skills/<name>/` and in the paths that its manifest `skills` key lists are
counted for Claude and Codex. Its MCP servers are counted for Claude only,
because Codex sees the skills only. Pi finds the skills in a plugin folder
in `.agents/skills/` through its recursive search. The count does not check whether
Claude Code trusts the workspace.

External skills are counted, because the agent loads them too. Each skill
has one of these owners:

- `capshelf`: a lock or the remotes lock records the skill folder.
- `skills.sh`: `skills-lock.json` records it.
- `project`: no tool records the folder.
- `user`: the skill is in a user-level folder.

Capshelf reports external skills and does not change them. A personal Claude skill hides
the project skill with the same name, so Claude counts only the personal
skill. Codex offers both, so Codex counts both. Pi counts the first skill
in its search order.

The section reports what it cannot measure:

- **MCP tool definitions.** Capshelf counts servers. It does not start a
  server, so it does not know the size of its tools.
- **Claude marketplace plugins.** An enabled plugin from `enabledPlugins`
  loads from Claude Code's own cache. The section names it and does not
  measure it.
- **Unreadable files.** A `.mcp.json` or `.codex/config.toml` that does not
  parse, and a plugin declaration that capshelf cannot read, are named.
- **User-level MCP servers.** Capshelf does not read `~/.claude.json`,
  `~/.codex/config.toml`, or `~/.pi/agent/mcp.json`.
- **Pi extensions.** An extension in `.pi/extensions/` runs code and can
  add tools and prompt text. The section gives the number of extensions.
- **Pi MCP exposure.** By default Pi does not declare the tools of a server
  to the model. Only a server with a `description` adds a line to the
  system prompt. For Pi, a counted server does not always add its tools to
  the context.

A skill over 250 estimated tokens gets a `!` line. A usual entry is about
100 tokens. The warning does not change the exit code of `status --strict`.

The section describes the whole project. `status <item>`, `--project`, and
`--local` filter rows, so they do not print it. `status --json` always has
the `contextCost` key with the same values:

```json
"contextCost": {
  "estimate": { "method": "characters/4", "longDescriptionTokens": 250 },
  "targets": [
    {
      "target": "claude",
      "estimatedTokens": 1340,
      "skillCount": 12,
      "skills": [
        { "name": "deep-audit", "path": ".claude/skills/deep-audit", "owner": "capshelf", "estimatedTokens": 420, "long": true }
      ],
      "mcpServers": { "count": 3, "project": 2, "plugins": 1 },
      "notMeasured": ["1 enabled Claude marketplace plugin (tools@market)"]
    }
  ]
}
```

`targets` always has one entry each for `claude`, `codex`, and `pi`. A skill
entry can have three more fields. `plugin` names the plugin folder that
ships the skill. `unreadable` means that it has no readable frontmatter.
`shadowed` means that the runtime loads another skill of the same name
instead: a personal Claude skill for Claude, or an earlier skill in the Pi
search order for Pi. `estimatedTokens` and `skillCount` leave out a shadowed
skill.

## Safety and consent

### Install differences

`status` reports three independent axes so a script never loses one to a
precedence rule. `--json` carries all three; the human row prints one derived
headline.

| axis | values |
|---|---|
| `pin` | `valid`, `mismatch`, `unresolvable` |
| `sourceState` | `exact`, `filtered`, `dirty` |
| `installation` | `clean`, `modified`, `missing`, `visible-extra`, `hidden-extra`, `unsupported` |

The axis the spec calls `source` is `sourceState` in the row and in `--json`,
because `source` already means the entry's origin (`data` or `system`).

`visible-extra` means the folder holds files that the item does not include
and that Git can see. `update` and `apply` delete them under consent. The row
lists them in `visibleExtras`, the human row prints `N extra files` and the
first paths, and `status --strict` exits 4. A kept-local row is exempt. To keep
such files, add them to a `.gitignore` file. The human row says so.
`hidden-extra` means the extra files are ignored. They are kept and do not
affect `--strict`.

When an install differs from its pin, `installDifferences` names the kind of
each difference: `content-edit`, `line-endings`, `encoding`, `ident`, `mode`,
`filter-artifact`, `missing`, `unsupported-type`, or `unreadable`. Those are
best-effort *explanations*, not a taxonomy — two transformations can compose —
so an entry carries a primary kind plus secondary facts.

They never decide anything: whether a person or a checkout rewrote the file
is not decidable from bytes, so the classification labels the consent
prompt and never suppresses it.

### How `update` treats local edits

A plain `update` never replaces a local edit. It compares each installed item
with its pin, and then checks the data repo for a newer version.

| Installed copy | Newer version | Result | Exit |
| --- | --- | --- | --- |
| Clean | No | Nothing changes | 0 |
| Clean | Yes | Installs the new version | 0 |
| Edited | No | Keeps the edits. A needs-only change moves the lock and writes no file | 0 |
| Edited | Yes, clean merge, terminal | Asks to merge. `y` merges and `N` writes nothing | 0 |
| Edited | Yes, clean merge, no terminal or `--json` | Holds the item and prints the `--merge` command | 3 |
| Edited | Yes, conflict | Holds the item and names the files | 3 |
| Edited | Yes, kind that cannot merge | Holds the item | 3 |

A held item does not stop the other items. They install, and the run then
exits 3 so that a script can see the held item. Fragments share an output file.
If that file holds an edit, every fragment that writes to it is held.

A remote skill or plugin with edits and a newer version is held with no
question. To merge it, run `capshelf update <item> --merge`.

`--yes` answers consent questions. It never discards an edit. To replace local
edits with the data repo version, run `capshelf update <item> --discard-local`.
A dry run with `--discard-local` lists the loss in `destructiveChanges`.

If the merge inputs change while the question is open, the merge stops and
writes nothing.

In `--json` output, `action` is `kept-edits` or `held` for these items. A held
row has `heldReason`: `merge-available` (dry run), `merge-needs-terminal`,
`merge-explicit`, `merge-conflict`, `merge-unsupported`, or `merge-declined`. A
conflict row lists `conflicts`. When `update` tried a fetch, the report has
`dataSync` with `state`, `before`, and `after`.

`update` fetches `origin` first, with a 15-second limit and no credential
prompt. A failed fetch prints a warning, and the run continues from the local
clone. `--offline` and `--dry-run` do not fetch. `update` also does not fetch
when the project's own files can select the data repo, because `git fetch` can
run a program that the repository's config names. This applies to a relative
binding, a binding that the project's Git tracks, and a data repo inside the
project. `--data <path>` and `capshelf data sync` are explicit choices, so they
do fetch.

### Destructive-change consent

`add`, `apply`, `update`, `rm`, `revert`, and Codex marketplace sync share one
preflight boundary. Before the first write, Capshelf plans the complete
operation and lists managed content drift, executable-mode changes, extra
local paths, subagent target drift, managed fragment drift, config-comment
loss, or dirty generated projection paths. Interactive human output asks once.
Declining exits 0 and writes nothing. When stdin closes before an answer, for
example at Ctrl-D, the prompt exits 1 and writes nothing instead. Ctrl-C at a
remote install prompt, a remote update prompt, or a destructive-change prompt
counts as closed input. It also exits 1 and writes nothing. A single-skill
remote install or a single named remote update keeps that promise. Naming
several skills changes that. The install loop and the
update loop both record each skill before the next one's prompt. A closed
prompt there still exits 1. A skill already installed or updated earlier in
the same run stays that way. The share picker's own name question works the
same way. Closed input there also exits 1, but an item already shared in
the same run stays shared. JSON and other non-TTY runs refuse with exit 3
unless `--yes` explicitly authorizes the listed loss. Capshelf revalidates
the accepted snapshot immediately before writing.

When one item has more than ten extra local paths, the list prints one line
for each entry of the deepest folder that holds them all. Each folder line
gives the number of listed paths in it. So a Python `.venv` that Git can see
prints about four lines, not one line for each of its 1,000 files. A dry run
with `--json` still lists every path in `destructiveChanges`. When the paths
are files that Git can see, the list also says how to keep them: add them to a
`.gitignore` file, then rerun the command.

A plugin can also ask for consent before it puts commands in reach of Claude
Code. Those questions follow the same terminal, `--json`, and `--yes` rules.
See Consent for a plugin.

`share` resolves the data repo after its ref refusals, not before. In a project
with no data-repo binding, a `share` that also hits an earlier refusal reports
that refusal and exits 3. It exits 6 only when no earlier refusal applies. One
refusal precedence, not two, and it applies with or without `--adopt`.

Use `capshelf status <item> --diff` to review managed item drift. Extra ignored
paths are listed directly because status deliberately filters them. Use
`capshelf marketplace sync --target codex --dry-run --json` for generated
projection changes. Dry runs report `destructiveChanges` and never prompt.

An `add` prompt names `capshelf status --diff` only when a tracked
contribution to the target has drifted.
`status` reports lock entries, so a first fragment add gives it no row to
diff. A comment does not change parsed values, so comment-only loss gives it
no diff either. In both cases the prompt asks you to review the listed paths
directly.

| Case | Result | Review or next command |
| --- | --- | --- |
| Clean locked content is applied, updated, removed, or already current | No prompt | Continue normally |
| Installed managed content or mode differs | `apply`, `rm`, and `revert` prompt. Non-TTY/JSON exits 3. `update` keeps the edit | `capshelf status <item> --diff`, then rerun with `--yes`, or `--discard-local` for `update` |
| Ignored local-only file survives reconciliation | Preserved without a prompt | Its path remains installed; a collision with new managed content hard-refuses |
| A folder in the item is a mounted volume, for example a container's `node_modules` | The volume stays in place without a prompt. `rm` keeps it too | Nothing. A managed path on the volume, or a path there that Git can see, hard-refuses with exit 3 |
| `rm` would delete an ignored or visible extra path | Prompt names the physical path | Preserve it elsewhere or rerun `rm ... --yes` |
| Fragment serialization would remove `.codex/config.toml` comments | Prompt names the output | Open the named file and review its comments before `--yes` |
| Fragment serialization would remove `.claude/settings.json` or `.mcp.json` comments | No prompt; a warning says the file was not loading and the rewrite repairs it | Nothing — the comments were already stopping Claude Code from reading the file |
| Codex projection is stale but Git-clean | Syncs normally | Review the resulting Git diff before committing |
| Codex projection has dirty affected paths | Prompt; dry-run lists paths | `capshelf marketplace sync --target codex --dry-run --json` |

Every `reason` a change record can carry, and the planner that emits it. The
list is exhaustive: a reason exists only when something emits it, so a
declared-but-unreachable branch of the boundary cannot read as implemented.

| `reason` | Meaning | Emitted by |
| --- | --- | --- |
| `managed_content` | Installed bytes differ from the locked content | copy-item reconciliation and removal |
| `executable_mode` | Installed mode differs from the locked Git mode | copy-item reconciliation and removal |
| `extra_local_path` | A path under the managed directory that the lock does not own — including ignored files and symlinks on `rm` | copy-item reconciliation and removal |
| `subagent_target` | A runtime subagent output differs from its locked source | subagent reconciliation and removal |
| `fragment_contribution` | The managed contribution in a generated config was edited | fragment planning |
| `config_comments` | A managed rewrite would drop comments from `.codex/config.toml`, where `#` comments are standard TOML and Codex reads them | fragment planning |
| `dirty_projection` | A generated marketplace projection path has uncommitted edits | Codex marketplace sync |

Standalone `add` over a pre-existing unmanaged install target is **not** on
this list: it is a hard refusal (exit 3), not consentable loss, and there is
no force flag by design.

Standalone `add` of an already-installed item does not reapply, repin, clear
`keep-local`, or select newer upstream content. Use `update` to select upstream,
`apply` or `revert` to restore the lock, and `status <item> --diff` before any
destructive choice.

Bare `status --diff` shows two independent comparisons when both exist:
locked to installed, then locked to committed upstream. Use `--diff-view
installed` or `--diff-view upstream` to select one comparison. `--diff-view`
implies `--diff`. JSON diff entries retain `item`, `path`, and `text`, and add
`view`, `from`, and `to`. A path can now produce two entries. Consumers must
not assume that each path occurs once. An unavailable comparison has `text:
null` and an `unavailableReason`.

A managed file can be binary, for example a font inside a skill. The diff
calls a file binary when a NUL byte appears in its first 8000 bytes, or when
its bytes are not valid UTF-8. The NUL check is git's own heuristic. A binary
file renders a three-line `Binary files differ` entry instead of its bytes.
The promote picker preview applies the same rule.

### The keep-local marker

The marker records *intent*, not a fact about current content. Exactly one
command sets it (`keep-local <item>`) and exactly one clears it
(`keep-local <item> --unset`). It means "do not reconcile this
automatically", not "do not touch":

| Command | Behavior on a marked item |
| --- | --- |
| `apply`, `update` | Skip the item and print the reason; the run ends with the `--unset` command that would resume reconciliation |
| `revert` | The explicit user-driven override. Restores the pinned content behind the destructive-change consent gate and keeps the marker, so resetting to the pinned base and starting a fresh edit does not lose it |
| `promote` | Refused (exit 3). Publishing the divergence upstream would end it, so the error prints the `--unset` and `promote` pair in order, and warns that the item is drifted and unmanaged between them |
| `update`, `data sync` | Carry the marker across a lock refresh, so upstream movement cannot silently revoke it |

`revert` never rewrites the lock. A marked item that already matches its
pinned content reports `= already current` and says the marker is still set.

### Stale-promote protection

`promote` refuses to overwrite data-repo content that is newer than this
project's lock (exit 3): if the item changed upstream since the project last
updated, the error shows the locked vs upstream shas, a scoped `git log` of
the upstream advance, and the safe choices: reconcile the installed and
upstream branches with `capshelf update <item> --merge`, take upstream with a
plain `capshelf update <item>`, or overwrite on purpose with `capshelf promote
<item> --stale-ok`. The suggested commands preserve `--local` when the refusal came
from a local-scope promote. The `--merge` choice is printed only for skills,
plugins, and Pi extensions. For fragments and subagents the refusal offers plain
`update` or `--stale-ok` only. A plain `update` keeps a drifted installed copy.
`update --discard-local` replaces it, so preserve the edit first. Local-scope copy items
are excluded from the project's Git repository and cannot be recovered from
its diff.

`update --merge` performs a standard Git three-way content merge from the locked
`sourceCommit`: base = locked content, local = the installed managed snapshot,
and upstream = the item at current data-repo HEAD. It is supported for
project- and local-scope skills, plugins, and Pi extensions. Fragments, system items,
subagents, missing or non-ancestral base history,
and a base tree that does not reproduce the lock are refused. A conflict lists
sorted item-relative paths and changes no data-repo, installed, manifest, or
lock state. On a clean result, capshelf changes only the installed copy and the
selected lock. It preserves ignored/generated files outside its managed
snapshot. The lock records the exact upstream pin. The installed copy can hold
the merged result and report local drift until a later normal `promote`
publishes it. The root `.capshelf.yml` remains outside content identity and is
preserved byte-for-byte.

Two related behaviors:

- **Uncommitted data-repo edits inside the item's path always block** (exit
  3) and are *not* bypassable by `--stale-ok`: they have no commit
  provenance, so commit or discard them in the data repo first.
- **Convergence**: when the content being promoted is byte-identical to what
  upstream already has, promote succeeds without a commit, re-pins the lock
  to the upstream commit, and reports the action `"already-upstream"`.
- **Idempotence**: a second `promote` of an unchanged item, fragments
  included, is a clean no-op. It reports the action `"already-current"` and
  creates no commit.

`promote --json` can set `action` to `"promoted"`, `"already-current"`, or
`"already-upstream"`. Consumers must accept new action values. The result has
`staleOverride: true` only when `--stale-ok` bypasses a stale check. The field
is absent when the flag is not necessary.

## Source pins and the lock version

A data lock entry records a content identity and a source commit, and every
command depends on one claim: the identity is what that commit holds.

Lock version 4 makes the claim true by construction. Identity is
`sourcePinDigest`, a sha-256 over the item's committed tree entries — for each
file, its item-relative name, its mode, and its Git blob id — read with one
`git ls-tree`. Computing it reads no file content at all, so working-tree
state, Git configuration, checkout filters, ignore rules, and the filesystem
cannot reach it. `add`, `apply`, `update`, and `revert` all write bytes read
from those same blob ids, so they cannot disagree about what an item is.

Why the older working-tree identity failed is in
[`docs/architecture.md`](architecture.md) under Identity is the Git tree.

What version 4 changes for a user:

- An item whose repository uses `core.autocrlf`, `text` attributes, or
  `eol=crlf` installs and updates normally. Every project receives what Git
  stores, which is what every `git clone` of that repository produces.
- A managed path that declares an **external filter driver** (`git-lfs`,
  `git-crypt`) is refused at pin time, in every clone, whether or not that
  clone can run the driver. Git stores a placeholder for such a path, so
  delivering it faithfully would deliver the placeholder. Commit the file
  already encrypted with no filter attribute (`sops`, `age`) instead.
- The executable bit is part of identity. Flipping it upstream is a real
  content change and shows as an update.
- Git 2.40.0 or newer is required, because the filter check reads attributes
  from the pinned commit (`git check-attr --source`) rather than from the
  machine.

### Lock version 5

The current lock version is 5, for every project. Version 5 is version 4 with
one more item kind, `plugins`. It changes no entry. Every project moves to
version 5 once, with or without a plugin. After that, capshelf 0.13 refuses
the lock of that project. See The shelves fence.

A version 4 project keeps working for the commands that only read. Every
command that writes a lock refuses with exit 3 and names the migration:

```text
✗ this project's lock is version 4; capshelf add writes lock version 5
  Convert the project and local locks first: capshelf lock migrate (preview it with --dry-run).
```

The step from version 4 to version 5 changes the version number in the
project lock and in the local lock, in one transaction. It copies every entry
unchanged. It reads nothing from the data repo, needs no data repo binding,
changes no installed file, and asks nothing:

```text
$ capshelf lock migrate
✓ migrated project and local locks to version 5
  converted                  1
  repaired legacy identity   0
  blocked                    0

$ capshelf lock migrate
✓ already version 5
```

Commit the project lock after the migration. The local lock is gitignored.

### lock migrate

```text
capshelf lock migrate [--dry-run] [--repin <ref>...] [--remove-item <ref>...] \
  [--yes] [--json]
```

`lock migrate` is the only path to version 5. From version 4 it changes the
version number only, as Lock version 5 describes. From version 2 or 3 it
builds a new pin for each entry, as below, and writes version 5. Either way it
converts the project lock and the local lock as **one transaction**. A
version applies to a whole file, and a partial conversion would leave two
models alive in the same project.

The default migration selects no new content. For each data entry it resolves
the recorded commit, reads the item's committed tree, checks committed filter
attributes, and writes the pin — keeping `appliedAt`, `needs`, `label`, and the
keep-local marker exactly as they were. It also audits the old `sha` against
the commit it names: a disagreement is reported as `repaired legacy identity`,
because that contradiction is precisely the failure version 4 removes.

A missing or invalid source blocks the run. Every blocker is reported in one
pass and nothing is written. Three explicit choices resolve one:

- restore or fetch the exact source commit, then retry;
- `--repin <ref>` re-pins a copy item or subagent to its current committed
  source, through the ordinary consent boundary;
- `--remove-item <ref>` drops the entry.

`--repin` and `--remove-item` apply only to a version 2 or 3 migration. On a
version 4 or 5 lock, capshelf refuses them with exit 3 and writes nothing,
also with `--dry-run`. Use `capshelf rm <ref>` to remove an item. Use
`capshelf update <ref>` to move its pin. A ref that matches no lock entry is
also refused with exit 3, and nothing is written.

A re-pin moves a pin to new content, so it asks plugin consent the way
`update` does (point 2). It compares the installed folder with the new tree
and the ignored local files that the write keeps. With no terminal or with
`--json`, it refuses with exit 3 unless `--yes` is given. `--dry-run`
reports the entries under `would ask`, and `--json` adds `wouldAsk`.

A fragment cannot be re-pinned: its installed state lives inside a merged
output file, so once its commit is gone capshelf cannot tell its former
contribution from a project-local value. Remove it and `add` it again.

Until a project migrates, `status`, `ls`, `show`, and `apply` keep working
against the old lock, and every command that would *write* a lock — `add`,
`update`, `promote`, `share`, `move`, `keep-local`, `rm`, `revert`, bundle
installs, and `init` — refuses with migration guidance. No ordinary command
silently upgrades a project. For `share` the refusal lands before the
data-repo commit, so a legacy lock leaves the data repo untouched and there is
nothing to undo.

Recommended team rollout:

```text
1. upgrade capshelf on every machine and in CI
2. capshelf lock migrate --dry-run
3. resolve every blocker
4. capshelf lock migrate
5. commit the project lock as a lock-only change
```

The upgrade is one-way. An older binary refuses a newer lock outright. For
example, capshelf 0.13 prints `lock version 5 is newer than this capshelf
supports — upgrade capshelf`. It does not parse the lock through a schema
that would strip what it does not know. Upgrade every writer before you
commit the migrated lock.

### Repairing an unprovable pin

Only `update` repairs. Its target is the *current* source commit, which is a
new, verified target, so it can replace both pin fields after consent. With no
baseline, capshelf cannot tell an edit from old content. So this case keeps the
prompt. Without a terminal, pass `--discard-local`.

`apply` and `revert` refuse. Their target is the locked commit: if that commit
is missing, no target bytes exist, and if it resolves but its tree does not
match the lock, capshelf cannot prove which identity the user selected. Consent
cannot create missing bytes or choose between two contradictory identities.

```console
$ capshelf apply skills/csv-report
✗ ...
  the locked source cannot supply a verified target — repair the pin with: capshelf update skills/csv-report

$ capshelf update skills/csv-report
Update would destroy local state:
  project/data/skills/csv-report — .agents/skills/csv-report/template.csv — overwrite managed content
      line endings differ — a checkout may have rewritten this file
Review local changes with:
  capshelf status skills/csv-report --diff
Continue? [y/N]
```

One wedged item no longer stops the rest: a whole-project `update` reports the
failing item and still writes every healthy one, exiting 1.

## Syncing the data repo

With the capshelf-owned clone, commands fetch for you. See The
capshelf-owned clone. The rest of this section describes the deprecated
`data sync`, for a data repo path that you chose.

```bash
capshelf data sync [--json]
```

A project command, run from the project root. `data sync` (legacy alias
`sync-data`) fetches the data repo's `origin` on request. `update` also runs
this fetch first, as described in How `update` treats local edits. It resolves the
data repo through the standard chain, runs the usual upstream verification
when the manifest declares `dataRepoUpstream` (a declared upstream is *not*
required — it syncs whatever `origin` is), fetches `origin`, and fast-forwards
the current branch only when that is provably safe: clean worktree, attached
HEAD, not ahead of the integration target. The integration target is the
branch's configured `@{upstream}`, falling back to `origin/<branch>` for this
run only (capshelf never writes branch config). Everything else stops with
copy-pasteable git guidance — capshelf never rebases, merges (non-ff), resets,
stashes, or pushes the user-owned clone.

`data sync` exits 3 and does not fetch when the project's own files can select
the data repo. This applies to a relative binding, a binding that the project's
Git tracks, and a data repo inside the project. `git fetch` can run a program
that the repository's config names. If you trust the repository, pass its path
with `--data`. The error prints the command.

Exactly one outcome state per run (fetch has already happened in all states
except `no_origin` and `fetch_failed`):

| state | condition | branch moved? | exit |
|---|---|---|---|
| `up_to_date` | `behind == 0`, `ahead == 0` (clean or dirty) | no | 0 |
| `fast_forwarded` | clean, attached, `ahead == 0`, `behind > 0` | ff only | 0 |
| `local_ahead` | `ahead > 0`, `behind == 0` (clean or dirty) | no | 0 |
| `diverged` | `ahead > 0`, `behind > 0` (clean or dirty) | no | 4 |
| `dirty_worktree` | dirty, `ahead == 0`, `behind > 0` | no | 4 |
| `detached_head` | HEAD detached | no | 3 |
| `no_tracking_ref` | no `@{upstream}` and no `origin/<branch>` | no | 3 |
| `no_origin` | no `origin` remote | — | 3 |
| `fetch_failed` | `git fetch origin` failed | — | 1 |

`local_ahead` is exit 0 with `git push` guidance: unpushed promote commits are
a designed, intentional state, not an error. Worktree dirtiness selects a
state only when it blocks an otherwise-possible fast-forward
(`behind > 0 && ahead == 0`); otherwise it is reported via the `dirty` JSON
field without affecting state or exit code. `--json` prints the full report
(`dataRepo`, `origin`, `branch`, `trackingRef`, `fetched`, `state`, `before`,
`after`, `ahead`, `behind`, `dirty`, `guidance`) before any non-zero exit, so
scripts always get the report. See `docs/team-workflow.md` for the team loop
this command closes.

## Binary self-update

`capshelf update` updates project item pins and managed config. Binary updates
use the separate `self-update` command.

```bash
capshelf self-update --check
capshelf self-update
capshelf self-update --yes
```

For Homebrew installs, `self-update --check` reports the current CLI version,
latest Homebrew formula version, update availability, and installer. `self-update`
prompts before running `brew upgrade --formula genged/tap/capshelf`; `--yes`
runs the same upgrade non-interactively when an update exists. After a successful
binary update, restart capshelf. The check ignores a Homebrew revision suffix,
such as `_1`.

Startup checks are best-effort and cached for 24 hours. They prompt only when
stdin and stderr are TTYs, `CI` is unset, `NODE_ENV` is not `test`,
`CAPSHELF_NO_SELF_UPDATE` is unset, the command is not help/version,
`self-update`, `agent-guide`, or a `--json` invocation, and the running executable resolves to
the Homebrew-managed `capshelf` binary.

The check runs `brew outdated`. Homebrew can update its own data over the
network before that command answers. So the check can reach the network on
any command that runs it. A failed check is also cached for 24 hours. Each Homebrew call
can wait up to 3 seconds, so a slow or failing Homebrew delays at most one
command per day.

Source installs are not upgraded automatically. Update them manually:

```bash
git pull
make install
```

## The web UI

`capshelf ui` serves a read-only dashboard on localhost. It shows every
registered project on this machine, the state of each item, the diff behind
that state, and the exact command to run.

```bash
capshelf ui              # serve, print the URL, open a browser
capshelf ui --no-open    # print the URL only
capshelf ui --port 4917  # listen on a fixed port instead of a free one
capshelf ui --json       # print one JSON line with the URL, then serve
```

The command runs until Ctrl-C, then exits 0. `--json` prints
`{ url, port, registry, project, registered }` before it serves. `project`
is the project the command ran inside, or `null`.

### The project registry

The dashboard lists projects from one file per machine:
`$XDG_CONFIG_HOME/capshelf/projects.json`, or
`~/.config/capshelf/projects.json` when the variable is unset or empty.

```json
{
  "version": 1,
  "projects": [
    { "path": "/Users/mg/code/billing", "registeredAt": "2026-09-05T10:00:00.000Z" }
  ]
}
```

`capshelf init` adds the project it initializes and prints the registry
path. `init --json` reports it as `registry.path`, with `registry.error`
when the write failed. A registry failure never fails `init`.
`capshelf ui` adds the project it runs inside. No command removes an entry.
Edit the file to remove a project that moved. A registered path with no
manifest stays in the list and is marked missing.

### What the dashboard shows

The top bar has three views: Projects, Shelf, and This machine. It also has
Jump, a Read-only badge, the time of the last refresh, and a refresh
button. Each view has the same three panes: a rail on the left, a list in
the middle, and the selected entry on the right. Each pane scrolls on its
own.

**Projects.** The rail starts with All findings. Below it, every registered
project is listed by its folder name, with the parent folder under the
name. The project with the most items that need attention comes first, then
the others by path. A count shows how many items need attention. A
registered path with no manifest stays in the rail and is marked missing.

- The list shows the selected project's path, a copy button for its `cd`
  command, and two filters: Needs attention and All. Items are grouped by
  state: Needs attention, then Kept local, then Up to date. Each row shows
  the item's name, its kind, and its state.
- Under All, a last group lists what a harness loads here that Capshelf
  does not manage. These are skills.sh skills, Claude plugins from every
  settings scope, and user-level skills from the home folder. These rows have no
  pin, no command, and no diff. The detail says who manages the entry. A
  user-level Claude skill with a managed skill's name says that it shadows
  that item, with a link. A Codex one says that it has the same name,
  because Codex offers both copies.
- The detail of an item starts with a bar that holds the item's name and
  a button. The button copies the recommended command. The `c` key does
  the same. Below the bar are the state and the CLI's sentence for it, the
  recommended command, and the other ways to resolve the state. Each
  command has a copy button.
- What changed shows the first changed lines of the diff. Open full diff
  shows every line in a dialog at the width of the window, side by side or
  unified. Three-way has no unified form.
- The facts of a skill include Invoked, the same invocation line that
  `status` prints. The dashboard keeps the parsed transcripts in memory and
  does not write the cache.
- The pin, the installed copy, the shelf version, and the other facts are
  behind a disclosure for an item that needs attention. They show at once
  for an item that is up to date.
- An item that is up to date but hidden from a harness needs attention. Its
  state names the warning, such as "Shadowed by a personal Claude skill".
  The warning's sentence and path are in the facts.
- With no item selected, the detail shows the project. It says whether
  anything needs attention. It shows the path, the shelf, where skills go,
  the lock version, the notices, and the commands to start with. Always-loaded
  context shows the `contextCost` of `status --json` as one tile for each
  runtime target. A tile shows the estimated token total and the MCP server
  count. A bar divides the total by owner. A list shows the five largest
  skills, each with a bar. A skill over the warning level has an alert icon.
  The tile also shows the notes from `status`.

**All findings.** Every item that needs attention on this machine, in one
list grouped by project. The project with the most findings comes first.
The first finding opens. A note names each shelf item that shows an
available update in more than one project. Each project still takes the
update on its own. Rollouts in the shelf view also lists a project whose
old pin is hidden behind another finding. A note also names each project with no current status, such as a
missing manifest or a failed read. While one exists, the view never reports
that every project is up to date.

**Jump.** The `/` key or the field in the top bar opens Jump. It ranks
findings, projects, items, shelf items, and user-level skills with the
picker's search. Enter opens the row. Ctrl+Enter copies the recommended
command of a finding. Jump reads each shelf the first time it opens.

**Shelf.** The rail picks the shelf and one of three views. It also lists
the recent commits.

- Items lists every item and bundle in the data repo, bundles first, then
  one group per kind, with the picker's search. Until an item is selected,
  the detail shows the shelf's head, branch, origin, bound projects, and
  recent commits. An item's detail shows each project that holds it, with
  the pin and the project's state, then the add command, the metadata, and
  the files.
- Rollouts lists each shelf item that some bound projects have not taken.
  The detail shows the state of every project that holds it. It gives one
  update command, with the project's `cd`, for each project that has no
  local edit. A project with a local edit links to its own detail, where
  the edit is merged or overwritten on its own. A project whose pin is old
  but that shows another finding, such as a missing install, is listed
  with that finding and no command.
- Every command the dashboard prints quotes its arguments. When
  `capshelf ui` ran with `--data`, each command repeats it with the full path
  of the repository the dashboard read. The command runs from a project
  root, so a relative path would name another folder. Without the override, an add command uses the shelf the
  project is bound to. The view says so.
- Coverage is a table of shelf items by bound projects. Each cell shows the
  project's state with an icon and a word, or a dash when the project does
  not have the item. A row is marked when no project uses the item.

The state of a project in Rollouts and Coverage is the state of the
project's own status row. While a project is still loading, the view shows
whether the pin names the item's latest shelf commit. A project whose status
read failed, or whose status does not list the item, shows no state and
gets no command.

**This machine.** User-level skills and user or managed Claude plugins,
with the selected entry on the right. A skill's detail lists the projects
where it shadows or shares a name with a managed skill. The view is built
from the project statuses that the dashboard has already loaded and needs
no other request.

Below 800 pixels, the panes stack. A select replaces the rail, and an
entry opens on its own page with a link back to the list.

An item needs attention when `status --strict` would fail on it. Requirement
freshness and target coverage gaps are shown as notes and are not counted.

Every row is the row `status --json` prints, computed by the same function.
Every diff comes from the engine behind `status --diff`. The installed view
compares the pin with the installed copy. The shelf view compares the pin
with the committed upstream. Three-way mode shows both against the pinned
lines. Every command is printed the way the CLI prints it and runs as printed
from the project root. The dashboard changes no file.

### Security

The server binds 127.0.0.1 only. The printed URL carries a random token.
Every `/api/` request must carry that token as a bearer header. The server
refuses a request whose `Host` header is not its own address, serves GET
only, sends no CORS headers, and marks every response `no-store`.

## Plugin marketplaces

The data repo can also host independent Claude/Cowork and Codex plugin
catalogs, authored with the `marketplace` verb family. They are catalog state,
not project items: no project manifest or lock is changed. See
[marketplaces.md](marketplaces.md) for the full command surface.

## Coexisting with other tools

### skills.sh

If a project has `skills-lock.json`, capshelf treats those skills as managed by `skills.sh`. `add`, `share`, `rm`, `apply`, `update`, `revert`, and `promote` refuse or skip those skill paths instead of co-managing them. `status` shows them under an `external/` group and `--strict` ignores them. This also covers skills.sh's Codex layout, where each `.claude/skills/<name>` entry is a symlink to `.agents/skills/<name>`.

### Remote skills

`capshelf add <url>` installs a skill from any Git repository, not only from
your shelf. The skill is tracked in `.capshelf/remotes.lock.json`, which is
gitignored, so a teammate who clones the project gets neither the files nor the
record. The same command installs a whole plugin. See Whole plugins below.

| command | effect |
|---|---|
| `capshelf add <url> [--as <name>] [--ref <ref>] [--path <subpath>]` | resolve, print the facts, ask once, install, record |
| `capshelf add <url> --path <plugin>` | the same for a whole plugin directory. `--as` refuses |
| `capshelf add <url> --plugin` | the same for a plugin whose root is the repository root. `--as` refuses |
| `capshelf add <url> --list` | print the repository's plugins and skills and exit 0. Install nothing and leave the project unchanged. The clone cache is created or fetched |
| `capshelf update skills/<name>` or `plugins/<name>` | move the pin to what the cache already holds, then apply. No network |
| `capshelf status --check-upstream` | fetch every tracked repository and report which pins moved |
| `capshelf share skills/<name> --adopt` or `plugins/<name>` | transfer ownership into the shelf and release the previous owner |
| `capshelf rm skills/<name>` or `plugins/<name>` | remove the install and the record |

Of the remote-skill commands, three reach the network: `add <url>`, `add
<url> --list`, and `status --check-upstream`. A URL on the command line is the
only thing that makes `add` networked. No project state can. `apply`, `rm`,
`promote`, and a bare `status` never open a connection, whatever the project
holds. `update` fetches only the bound data repo, and it never fetches a
remote skill's repository. The startup update check of an interactive Homebrew install is
the one exception. See Binary self-update.

#### Looking before you install

`--list` reports the repository. It installs nothing and does not change the
project. Like any `add <url>`, it creates or fetches the clone cache:

```bash
capshelf add https://github.com/acme/pdf-skills --list
```

```text
  repo      https://github.com/acme/pdf-skills
  ref       main
  commit    cd91e33a2bddb67988805af8ec3bb045f88c4377
  found     2 skills

    skills/pdf    Extract text from PDF files
    skills/xlsx   Read and write workbooks

  install one:   capshelf add https://github.com/acme/pdf-skills --path skills/pdf
  install some:  capshelf add https://github.com/acme/pdf-skills
```

Discovery reads at the resolved commit through `ls-tree`, never from a
checkout. A repository holding a root `SKILL.md` **and** subdirectory skills is
ambiguous: capshelf never prefers one, it offers both.

One candidate installs. Several open the picker. The picker shows what the
author published. Its unit comes from the shape of the repository:

| repository shape | the picker shows |
|---|---|
| a catalog of plugins, each with `.claude-plugin/plugin.json` | plugins |
| no catalog: skill folders, or `SKILL.md` at the root | skills |
| a catalog whose entries list skills (a `skills` array, or source `./`) | skills. `--plugin` installs a root plugin |
| catalog plugins with no `.claude-plugin/plugin.json` (Codex only) | the skills of those plugins |
| plugins and skills that no plugin holds | two sections, plugins first |
| a capshelf shelf | skills |

A plugin row shows the plugin name, the manifest description, and a short
summary such as `plugin: 1 skill, 1 agent · also ships: hooks`. A skill
inside such a plugin gets no row of its own. A picked plugin installs whole,
the same as `--path <plugin>`. It gets the plugin prompt with its `runs`
block. Several picked rows install one at a time, in order. Capshelf records
each install before the next one starts.

Without a terminal the command refuses and names the two flags that answer
the question:

```text
✗ 2 skills found in https://github.com/acme/pdf-skills; name one with --path
  list them: capshelf add https://github.com/acme/pdf-skills --list
```

The count names the unit of the picker. A catalog of plugins gives `3
plugins found`. A repository with two sections gives `2 plugins and 3 skills
found`.

#### Plugins in the repository

Discovery also reads two plugin catalogs, `.claude-plugin/marketplace.json`
and `.agents/plugins/marketplace.json`. An entry in either file can name a
plugin directory. Capshelf then looks for skills under `<plugin>/skills/*/`,
and under any path a plugin manifest adds through its own `skills` field.

Capshelf's own catalog entries set `source: "./"` with an explicit `skills`
array. Discovery reads that shape as plain layout, not as a plugin, and
attaches no plugin facts to it. A capshelf-published shelf therefore lists
with no plugin grouping at all, the same in a terminal and in a pipe.

One exception applies. An entry with a `skills` array can name a plugin
directory that holds a regular `.claude-plugin/plugin.json`. Claude Code
loads that directory as a plugin, so capshelf counts it as a plugin too. Its
`skills` paths are read relative to the plugin directory. This exception
does not apply to the repository root.

`--list` shows the repository root as a plugin when all of these are true:

- The root holds `.claude-plugin/plugin.json` as a regular file.
- The root holds no `SKILL.md`.
- A Claude catalog entry has the source `./` or `.` and no `skills` array, or the
  repository has no catalog file.

The root plugin has the source `.`, and `--list` names its MCP servers. The
picker does not offer the root plugin, and its skills stay on offer. The root
plugin adds no skill to this offer. A manifest `skills` path can name more
skills, and only `--list --plugin` shows them. A skill directory inside a
subdirectory plugin stays with that plugin. Only `--plugin` installs the root
plugin. When a link or a submodule blocks that install, `--list` warns and
does not suggest `--plugin`.

When you install one skill of a root plugin that has MCP servers, capshelf
warns that the skill install does not include them.

A catalog entry that names a bare directory, with no leading `./`, resolves
only against that catalog document's own `metadata.pluginRoot`. With no
`pluginRoot`, or an unsafe one, capshelf skips the entry. Only `--list`
warns about a skipped entry. Capshelf never falls back to the repository
root.

A catalog `source`, a `metadata.pluginRoot`, and a manifest `skills` path all
follow one rule. Strip one leading `./` and one trailing `/`. What remains
must stay inside the repository, with no `..` segment. A catalog entry whose
path fails this check is skipped. `--list` warns about it and names the
reason. A manifest `skills` path that is unsafe or names a directory outside
its own plugin is skipped too, with a warning. The plugin's other paths still
count.

Discovery reads a catalog, a manifest, and a `SKILL.md` only when each is a
regular file. A symlink or a submodule counts as absent either way. For a
catalog or a manifest, that also warns. For a skill's own `SKILL.md`, it
does not: discovery only sees one less skill there.

When one plugin directory sits inside another, the outer one wins. The
inner directory is skipped instead, named in `--list --json`'s `skipped`
array with reason `nested-plugin`. A plugin's name comes from its own
manifest first, then its Claude catalog entry, then its Codex catalog
entry, then its directory name. When two of these disagree, `--list` warns
and names the one it chose.

A plugin skill can use parts outside its own directory: a script at the
plugin root, a sibling agent, or a workflow. `--list` reports four checks
for this, under one "uses" column: `plugin root`, `agents`, `workflows`, and
`outside links`. The checks read text only, so they read wrong in both
directions. They over-report: a skill that only offers an agent's name as a
choice still matches. They under-report too: a script path written without
the plugin-root variable stays invisible. A fact never blocks an install.
The install prompt and a `--yes` install both print the same block, and the
decision stays with you.

```bash
capshelf add https://github.com/acme/agent-plugins --list
```

```text
  repo      https://github.com/acme/agent-plugins
  ref       main
  commit    0b5f8f29c9523c3f2844aca3f1624f4a606fd634
  found     2 skills in 2 plugins  (.claude-plugin/marketplace.json)
            1 uses plugin parts outside the skill directory

  plugins/plain
    plain                               Plain skill

  plugins/heavy   also ships: agents, scripts
    worker   uses plugin root, agents   Heavy skill

  1 skill uses plugin parts that live outside the skill directory.
  --path copies the skill directory only. Those parts are not installed.

  install one:   capshelf add https://github.com/acme/agent-plugins --path plugins/plain/skills/plain
  install some:  capshelf add https://github.com/acme/agent-plugins
  details:       capshelf add https://github.com/acme/agent-plugins --list --json
  Codex sees the skills only.
```

In this example no plugin holds `.claude-plugin/plugin.json`, so the picker
offers skills and the `found` line counts skills. It counts only the plugins
that hold a skill.

`--list` prints each plugin with its skills first. The skills that no plugin
holds follow. A plugin that holds `.claude-plugin/plugin.json` installs
whole. Its header line then adds `plugin <name>` and the manifest
description. Such a plugin gets its header even when it holds no skill. The
`found` line then counts the unit of the picker. An `install a whole plugin`
line names the first such plugin. A listing with no such plugin has no
`install a whole plugin` line. A root plugin has its own line, which names
`--plugin`. The `found` line counts its skills, because the picker offers
them:

```text
  repo      https://github.com/acme/tools
  ref       main
  commit    4d319a53b593bd41a74ffd8c099482fff93d46ca
  found     2 plugins and 1 skill  (.claude-plugin/marketplace.json)

  plugins/gh-cli   plugin gh-cli: GitHub CLI helpers   also ships: agents, hooks
    gh-cli      Use gh

  plugins/review   plugin review: Code review
    diff        Read a diff
    style       Check style

    skills/pdf   Extract text

  install one:   capshelf add https://github.com/acme/tools --path plugins/gh-cli/skills/gh-cli
  install some:  capshelf add https://github.com/acme/tools
  details:       capshelf add https://github.com/acme/tools --list --json
  install a whole plugin:  capshelf add https://github.com/acme/tools --path plugins/gh-cli
  Codex sees the skills only.
```

A plugin with no skill and no `.claude-plugin/plugin.json`, such as a
plugin with only commands, goes on a `no skills` line. A catalog entry can name a source outside this repository, such as a GitHub
repository. Capshelf does not read that source. `--list` names each such
entry on one `elsewhere` line.

`--list --path <subpath>`, where `<subpath>` is a plugin directory, lists
only that plugin's skills, with the same facts and the same `install one`
example. A directory counts as a plugin here even with no catalog entry, as
long as it carries a `.claude-plugin/plugin.json` or a
`.codex-plugin/plugin.json`.

A listing taller than the terminal, holding at least one plugin skill, asks
once before it prints the rest:

```text
Show all 2 skills (18 lines)? [Y/n] n
  one plugin:   capshelf add https://github.com/acme/agent-plugins --list --path plugins/plain
  everything:   capshelf add https://github.com/acme/agent-plugins --list --json
```

Enter or `y` shows the full list. `n` prints a shorter next command instead.
In a listing of one plugin (`--list --path <plugin>`), `n` prints only the
JSON command for that plugin. Closed input, such as Ctrl-D or Ctrl-C at the
question, counts as `n`. A pipe, `--json`, and `--yes` skip the question and
print everything, so a script never waits on it. The question appears only
when the listing holds a plugin skill or a plugin that installs whole. A
commands-only or workflows-only plugin with no `.claude-plugin/plugin.json`
never triggers it. The question counts the unit of the picker, for example
`Show all 2 plugins and 3 skills (24 lines)?`.

`--path <subpath>` naming a plugin directory installs the whole plugin when
the directory holds `.claude-plugin/plugin.json`. The item name is the
manifest `name`, so `--as` refuses. The prompt shows the hooks and MCP
servers the plugin runs. With `--json` or no terminal, the install refuses
without `--yes`, and the refusal names those hooks and servers. A plugin
directory with no `.claude-plugin/plugin.json` refuses:

```text
✗ plugins/heavy is a plugin, not a skill. It holds 1 skill:
    plugins/heavy/skills/worker   uses plugin root, agents
  install the skill: capshelf add https://github.com/acme/agent-plugins --path plugins/heavy/skills/worker
  capshelf installs a whole plugin only when it holds .claude-plugin/plugin.json
```

`--path .` never installs a plugin. It installs the skill whose `SKILL.md` is
at the root. `--plugin` installs the repository root as a whole plugin:

```bash
capshelf add https://github.com/acme/root-plugin --plugin
```

The root must hold `.claude-plugin/plugin.json`. No catalog entry is
necessary, and a root `SKILL.md` does not change the result. Capshelf copies
the files in the Git tree at that commit, the same as for a subdirectory
plugin. The copy includes the folders for other runtimes. It leaves out a
root `.capshelf.yml`. It copies a safe link as a file and refuses other
links and submodules. See Links in a remote item. `--plugin`
refuses a subpath other than `.`. `--list --plugin` lists only the root
plugin.

Two rows chosen in one `add` that would install under the same name also
refuse, before any project write. A plugin installs to the same folder as a
skill with its name, so a plugin row counts too. The message then says
`items` in place of `skills`:

```text
✗ 2 selected skills would install as "x": plugins/a/skills/x, plugins/b/skills/x
  install them one at a time: capshelf add https://github.com/acme/agent-plugins --path <subpath> --as <name>
```

Both refusals exit 3, the same code every other `add <url>` precondition
refusal uses.

`--list --json` adds fields to a skill row that comes from a plugin. `plugin`
names its `name`, `source`, and `catalogs`. `usesPluginParts` lists one entry
per matching check, each with a `reason` and its `refs`. `factsComplete` is a
boolean. `unread` is present only when a file was skipped, each entry naming
a `path` and a `why` of `over-1mb` or `budget`. `factsComplete: false` means
some files were not checked. It does not mean the skill uses nothing.

Three more top-level arrays sit beside `skills`, always, even when empty.
`plugins` has one row per plugin directory, with its `name`, `source`,
`catalogs`, `ships`, and a `skills` count. Each row also has `installable`,
`description`, and `skillSubpaths`. `installable` is true when the directory
holds a regular `.claude-plugin/plugin.json`, so `--path <source>` installs
the whole plugin. When `source` is `.`, use `--plugin` in place of `--path`.
The row of an installable root plugin also has `mcpServers`, a list of server
names. `installable` is false when a link or a submodule blocks the root
install. `description` is the description in that manifest, or
null. `skillSubpaths` lists the subpaths of the skill rows that the plugin
holds. `skipped` has one row per catalog
entry discovery could not read, with a `reason`. `warnings` has one row per
problem discovery found. A catalog or a manifest can fail to parse. Either
one can be a symlink or a submodule instead of a file. A manifest `skills`
path can leave its own plugin. Two sources can also name one plugin two
different names.

#### The install prompt

Consent covers a commit, not a row. The prompt prints the repository, the
commit, the subpath, the install path, the file list with sizes, the
description, and the license finding, and then asks once:

```bash
capshelf add https://github.com/acme/pdf-skills --path skills/pdf
```

```text
  repo      https://github.com/acme/pdf-skills
  ref       main
  commit    cd91e33a2bddb67988805af8ec3bb045f88c4377
  path      skills/pdf
  install   .agents/skills/pdf  (local scope, gitignored)
  files     2 files, 143 B
              SKILL.md    103 B
              extract.py  40 B
  license   MIT  (LICENSE, at the repo root, outside the item, not copied)

  pdf: Extract text and tables from PDF files

  capshelf does not review this content. Your agent runs it with your permissions.
Install it? [y/N]
```

An accepted install reports where the files went and who does not get them:

```text
✓ added local/remote/skills/pdf @ b265cade3978
  source commit: cd91e33a2bddb67988805af8ec3bb045f88c4377
  /home/mg/code/my-app/.agents/skills/pdf
  not committed, so your teammates do not get it
  to give it to the team: capshelf share skills/pdf --adopt
```

A named `capshelf update skills/<name>` asks again before it accepts new
upstream content. A bare `capshelf update` moves no remote pin at all, because
a routine sweep across a project must not become interactive. `--yes` answers
the question in both cases. In a non-TTY run, including `--json`, it is the
only thing that does.

`--as <name>` installs under a different name. A second `add` of the same URL
and commit reports `= already current` and writes nothing. Capshelf measures
the installed files before it says that, so a deleted or edited install is
refused with a pointer to `capshelf apply`.

A browser URL carries the ref and the subpath already:
`https://github.com/acme/pdf-skills/tree/main/skills/pdf`. A branch name that
holds a slash is settled against the clone, so `tree/feature/login/skills/pdf`
installs from `feature/login` when that branch exists. Capshelf ignores a query
or a fragment in an http(s) URL, such as `?tab=readme-ov-file`.

#### What the project records

The record is `.capshelf/remotes.lock.json`. A file with skill rows only is
schema version 1:

```json
{
  "version": 1,
  "items": {
    "remote/skills/pdf": {
      "upstream": "https://github.com/acme/pdf-skills",
      "ref": "main",
      "subpath": "skills/pdf",
      "sourceCommit": "cd91e33a2bddb67988805af8ec3bb045f88c4377",
      "sourcePinDigest": "b265cade397852737c1367f77be5c62e4ba17bda955fa87d2e1ced0fea5d50a4",
      "appliedAt": "2026-09-17T12:29:39.584Z"
    }
  }
}
```

The first `add <url>` appends one line to the committed
`.capshelf/.gitignore`, and adds the install paths to `.git/info/exclude` as
every clone-local item does:

```text
local.json
local.lock.json
remotes.lock.json
```

```text
.agents/skills/pdf/
.claude/skills/pdf
```

A file with a `remote/plugins/<name>` row is written as version 2, and
capshelf 0.13 refuses it. When the last plugin row goes, the file is written
as version 1 again. The project lock is untouched. `status` reports these
rows in their own group:

```text
/home/mg/code/my-app  (2 items)

project/
  ✓   system/skills/capshelf                  57e5655fc9a5  up-to-date

remote/  (items pinned to repos outside your shelf)
  ✓   skills/pdf                              b265cade3978  up-to-date
      acme/pdf-skills main @ cd91e33, never checked
      check for newer upstreams: capshelf status --check-upstream
```

In `status --json` the row carries `"source": "remote"` and a `remote` block
with `upstream`, `ref`, `subpath`, `lastChecked`, `upstreamHead`,
`cachePresent`, and `alsoTrackedInShelf`.

#### Checking and moving a pin

Only `--check-upstream` sees that a repository moved:

```bash
capshelf status --check-upstream
```

```text
  fetching  https://github.com/acme/pdf-skills ... 1 new commit

remote/  (items pinned to repos outside your shelf)
  ⚠   skills/pdf                              b265cade3978  update available → cd91e33a2bddb...
      acme/pdf-skills main @ cd91e33, checked 2026-09-17
```

A row whose skill left the repository says so, and `--strict` exits 4:

```text
  !   skills/sheets                           73f93f51ec58  no longer in the upstream repository
      acme/pdf-skills main @ cd91e33, checked 2026-09-17
```

A bare `capshelf update` lists the rows it left alone:

```text
• local/remote/skills/pdf skipped
  locked: 7111f850df36
  planned: 7111f850df36
  source commit: 7b306acc7cd3ffc74beaa93ca7fe5b6cbde49aea
  1 remote skill was left alone; a sweep never accepts new third-party content
  move one: capshelf update skills/pdf
  no network was used. check for newer upstreams: capshelf status --check-upstream
```

A named `update` asks again, then moves the pin offline from the cache:

```text
✓ local/remote/skills/pdf updated
  locked: 7111f850df36
  planned: b265cade3978
  source commit: cd91e33a2bddb67988805af8ec3bb045f88c4377
  promote is not available for a remote skill. to keep it permanently: capshelf share skills/pdf --adopt
```

When the moved skill is a plugin skill, this prompt can show the plugin facts
block, read at the new commit. It shows the block only when the skill uses
plugin parts outside its directory, or when some of its files were not
checked. A commit that changes only a file outside the skill directory does
not ask at all. `update` reports `already-current` instead.

#### The clone cache

Each repository is cloned once, to
`$XDG_DATA_HOME/capshelf/remote/<host>/<owner>/<repo>`. The path is derived
from the upstream on every read and is never stored, so stale machine state
cannot decide which objects a pin reads. A later `add <url>` against a
repository the machine already holds fetches it first, so the commit the
prompt asks you to accept is the one the upstream has now. That fetch prunes,
so a branch or tag deleted upstream stops resolving here instead of answering
from a stale copy. A fetch that fails warns and pins from the cache, which
keeps `add` usable offline. `apply` and `update` refuse when that
cache is absent and name `capshelf status --check-upstream`, which re-creates
it: creating a cache inside `update` would make `update` a network command.
A cache re-created that way clones the normalized `https` identity, because
that is the only form the record holds. Re-cache a repository that needs SSH
by running `capshelf add <ssh-url>` again.

A machine with no cache still has the files. It cannot compare them to the
pin:

```text
remote/  (items pinned to repos outside your shelf)
  !   skills/pdf                              b265cade3978  no clone cache on this machine — run: capshelf status --check-upstream
      acme/pdf-skills main @ cd91e33, never checked
      no clone cache on this machine, so the installed files cannot be
      compared against the pin. re-create it:
        capshelf status --check-upstream
```

```text
✗ remote/skills/pdf has no local cache for https://github.com/acme/pdf-skills; fetch it with capshelf status --check-upstream
  capshelf never creates a cache offline, because that would make this a network command
```

#### Taking ownership

A remote skill cannot be promoted: its upstream is a repository nobody on your
team can publish to. `promote`, `move`, `keep-local`, `revert`, and a `share`
without `--adopt` all refuse one, and each names the same two ways out:

```text
✗ not promoting skills/pdf — it is a remote skill, tracked in .capshelf/remotes.lock.json rather than in your shelf
  take ownership of it first: capshelf share skills/pdf --adopt
  or remove it: capshelf rm skills/pdf
```

`--adopt` vendors the installed bytes into your shelf, records `upstream`,
`upstreamCommit`, and `upstreamPath` in the item's `.capshelf.yml`, and
releases the remote row last:

```bash
capshelf share skills/pdf --adopt -m "adopt the pdf skill"
```

```text
✓ adopted local/data/skills/pdf @ b265cade397852737c1367f77be5c62e4ba17bda955fa87d2e1ced0fea5d50a4
  source commit: 00601f977178fc77b2933c4e07e911d3f87a5070
  provenance recorded in skills/pdf/.capshelf.yml:
      upstream:       https://github.com/acme/pdf-skills
      upstreamCommit: cd91e33a2bddb67988805af8ec3bb045f88c4377
      upstreamPath:   skills/pdf
  released: remote row for skills/pdf

committed to local data repo:
  /home/mg/code/agent-config
```

A remote plugin follows the same rules. See Whole plugins below.

The same flag adopts a skills.sh-managed skill, releasing that row instead.
After the adopt the item is an ordinary data item, and `status` shows it in
the shelf group.

The adopt lands in local scope, like every other skill share without `--to`.
`--to project` commits the item to the project as well, so it drops the
install path from `.git/info/exclude` that `add <url>` wrote: a project-scope
item Git is told to ignore is never committed with the project.

After an adopt, capshelf does not follow the upstream. This is true for a
skill and for a plugin. The adopted item is an ordinary shelf item.
`promote` and `update` read the shelf, and `status --check-upstream` checks
remote rows only, so it does not list the adopted item. The `upstream`
fields in `.capshelf.yml` are a record. No command reads them. To take a
newer upstream version, copy it into the installed item by hand, then
`promote` it.

Capshelf does not review a remote skill. There is no registry, no signing, and
no scanning. The consent prompt prints the facts and asks once. That is the
whole control.

#### Whole plugins

`--path` that names a plugin directory installs the whole plugin, when the
directory holds `.claude-plugin/plugin.json`. A `/tree/<ref>/<path>` URL to
that directory does the same. A `--path` to a skill inside a plugin still
installs that skill only. The picker with no `--path` still offers skills
only.

The item name is the manifest `name`, so `--as` refuses:

```text
✗ cannot rename a plugin: Claude Code names it from plugin.json ("rust-review")
  agents are called as rust-review:<agent>, whatever the directory name is
```

The prompt groups the files by top-level directory, with a count and a size.
A group row names no files. A `skills` block follows, naming the plugin's
skills as Claude Code calls them (`<plugin>:<skill>`), with the bare names
below it in columns. An `agents` block does the same when the plugin has
agents. Then the `runs` block (see What a plugin runs) and a `codex` line:

```text
  repo      https://github.com/acme/agent-plugins
  ref       main
  commit    bda04843d5e643a1f1926849e6705bea19250b9c
  path      plugins/gh-cli
  plugin    gh-cli 1.6.2
  install   .agents/skills/gh-cli  (local scope, gitignored)
  files     4 files, 183 B
              skills/          1 file    47 B
              .claude-plugin/  1 file    36 B
              hooks/           2 files  100 B
  skills    1, called as gh-cli:<skill>
              gh-cli
  runs      1 hook, with no request from the agent
              SessionStart   bash hooks/setup.sh
            These hooks run in every Claude Code session in this project.
  codex     sees the skills only
  license   none found in the item or at the repo root

  capshelf does not review this content. Your agent runs it with your permissions.
Install it? [y/N]
```

A plugin's license line uses "not recognized" and "outside the plugin"
where the skill prompt's license line says "unrecognized" and "outside the
item". The rest of the license wording is shared. A column count over 20
names shows the first 20 and a final "… and N more" line. The column count
itself, and how many names fit per row, depends on the terminal width.

Every remote install asks once, also for a plugin that runs nothing. Without
a terminal, `--yes` is the only answer, the same as for a remote skill. The
refusal shows the `runs` entries. An accepted install says how Claude Code
loads it:

```text
✓ added local/remote/plugins/gh-cli @ d86663c945b8
  source commit: bda04843d5e643a1f1926849e6705bea19250b9c
  /home/mg/code/my-app/.agents/skills/gh-cli
  Claude Code loads it as gh-cli@skills-dir in a trusted workspace
  not committed, so your teammates do not get it
  to give it to the team: capshelf share plugins/gh-cli --adopt
```

The record key is `remote/plugins/<name>`. In `status --json` the row
carries `"kind": "plugins"`, the `remote` block, `runs`, and `claudeTrust`.

A named `update plugins/<name>` asks for every pin move, the same as for a
remote skill. The prompt adds the `version` line from `plugin.json` and the
`runs` entries that the new tree adds:

```text
  pinned    bda0484  ->  4fb71ee   (from the local cache, no network)
  version   1.6.2  ->  1.7.0  (.claude-plugin/plugin.json)
  files     3 changed
              .claude-plugin/plugin.json
              hooks/format.sh
              hooks/hooks.json
  runs      + 1 hook, with no request from the agent
              PostToolUse   bash hooks/format.sh
            These hooks run in every Claude Code session in this project.
```

`update --dry-run --json` asks nothing. A plugin row in its output carries
`newRuns`, with the entries the real run would ask about. A new tree whose
`plugin.json` gives a different name refuses:

```text
✗ plugins/rust-review: the new tree names the plugin "rust-reviewer" in .claude-plugin/plugin.json
  the item name is "rust-review". capshelf does not rename an item.
  to take the renamed plugin: capshelf rm plugins/rust-review, then add it again
```

`share plugins/<name> --adopt` moves a pulled plugin onto the shelf at
`plugins/<name>/`. It lands in local scope unless `--to project` is given,
and `--to project` is consent point 3. The provenance goes into
`plugins/<name>/.capshelf.yml`, which is never installed. The previous owner
is the remote row only. A skills.sh row with the plugin's name owns the same
folder, so the adopt refuses and changes neither row.

In many plugin repositories the license is at the root, outside the plugin.
The adopt copies the plugin directory only, so it warns:

```text
⚠ the license is at the https://github.com/acme/agent-plugins root (MIT), not in the plugin
  you are copying someone else's work into your shelf. Check the terms yourself.
```

An ignore rule can hide an installed file, for example a tracked
`dist/server.js` under a `dist/` rule in the plugin. The data repo would not
get this file. `share --adopt` then refuses with exit 3, names the files, and
keeps the remote row. Remove the rule, then retry. A file that you deleted
does not cause a refusal. Capshelf cannot always read the pinned files. The
clone cache can be missing, or upstream can have rewritten its history. The
adopt then refuses if a rule hides any file in the installed folder, also a
file that you added. Remove the rule or move the file, then retry. These rules
also apply to a remote skill.

#### Links in a remote item

A repository can hold a symlink such as `CLAUDE.md -> AGENTS.md`. For a skill
or a plugin from a repository URL, capshelf installs a copy of the target
file. A link to a directory becomes a copy of that directory. Each copy
changes when its target changes upstream. The installed item holds no link.
After `share --adopt`, the shelf holds regular files too.

Capshelf reads the target from the same Git commit. It does not follow a link
on disk. These cases refuse before the prompt and before any project write:

- A link points outside the item, or has an absolute target.
- A link points to no file in the item.
- Links make a loop.
- A link target is longer than 4,096 bytes, or a copied path is longer than
  512 characters.
- Directory links nest more than 40 levels.
- The links of one item need more than 10,000 copied files and followed links,
  or too many steps to resolve.
- The item holds a submodule.

A shelf item cannot hold a symlink. This rule did not change.

### Claude plugins

Capshelf reads Claude Code `enabledPlugins` entries from managed settings,
`~/.claude/settings.json`, `.claude/settings.json`, and
`.claude/settings.local.json`. `status` reports them under
`external/  (Claude plugins)` with scope and enabled/disabled state. These are
read-only external items: capshelf does not edit Claude plugin settings or
mutate `~/.claude/plugins/cache`.

Each row prints as `claude-plugins/<id>`, so it does not look like a
`plugins/<name>` item:

```text
external/  (Claude plugins)
  •   claude-plugins/github@official     enabled user ~/.claude/settings.json
```

A plugin that capshelf installs as a `plugins/<name>` item is a different
thing. It is in a capshelf lock, and it needs no `enabledPlugins` row.

### Personal Claude skills

Claude loads personal skills from `~/.claude/skills/<name>` ahead of a
project-managed skill with the same name. Capshelf does not manage the
personal copy, but `init`, `add`, `apply`, `update`, `revert`, `promote`,
and `status` warn with `shadowed_by_personal_claude_skill`, `status` lists
the shadowing skill under `external/  (Personal Claude)`, and
`status --strict` exits 4 while the shadow exists.

### Pi project skills

Pi ranks a project's `.pi/skills/` above its `.agents/skills/` and keeps the
first skill it finds for a name. A `.pi/skills/<name>/SKILL.md` directory or a
`.pi/skills/<name>.md` file therefore hides the managed skill for Pi. Capshelf
does not manage `.pi/skills`. `status` and the other commands that report
runtime warnings warn with `shadowed_by_pi_project_skill`, and `status
--strict` exits 4 while the shadow exists. A `.pi/skills/<name>` symlink that
resolves to the managed copy is not a shadow. The check is by name, as the
personal Claude check is.

### User-level skills

`capshelf ls` and `capshelf status` include a read-only inventory for skills
already installed at user runtime scope. `capshelf ls --user` and
`capshelf status --user` narrow the report to only that inventory. They scan:

| Surface | Directory |
|---|---|
| Claude | `~/.claude/skills/<name>/SKILL.md` |
| Codex | `~/.agents/skills/<name>/SKILL.md` |
| Codex | `$CODEX_HOME/skills/<name>/SKILL.md` or `~/.codex/skills/<name>/SKILL.md` |

Hidden directories are ignored. The human report splits Claude and Codex user
skills into separate sections because each runtime only loads its own user
paths. Default JSON output includes the flat `externalUserSkills` row array;
`ls --user --json` returns only that array, while `status --user --json`
returns the normal status envelope with only user inventory populated. When
the command runs from a capshelf project root, each row's `shadows` array names
any project or local capshelf skill with the same name. The human report words
the row by harness. Claude loads its personal skill before the project skill,
so a Claude row says `shadows`. Codex offers both skills, so a Codex row says
`same name as … ; Codex offers both`. The command never writes capshelf
metadata and never adopts the user skill.

## Exit codes

| code | meaning |
|---|---|
| 0 | success |
| 1 | generic error (missing or extra args, bad config, I/O) |
| 2 | item or bundle not found in data repo |
| 3 | conflict or refused precondition (project is already initialized, a destructive `add`/`apply`/`update`/`rm`/`revert`/marketplace sync lacks consent, a plugin consent point lacks consent, a project lock is an older version than this capshelf writes, a second item would install into one skill folder, promote would clobber, a system or externally managed item was selected, an untracked target would be overwritten, the data repo ignores a file that a `share` or `promote` commit must contain, a bundle failed preflight, an interactive `add`, `share`, or `promote` had a selection fail or had no usable terminal, `add` was given `<something>/<name>` where the something is not an item kind, or data sync cannot run safely) |
| 4 | drift detected (for `status --strict`), upstream verification failed, `validate` found a failed check (or a warning with `--strict`), or `data sync` needs human action (diverged history, or upstream commits blocked by a dirty worktree) |
| 5 | reserved for future unmet-requires checks (`add` with unmet `requires` warns and exits 0) |
| 6 | no data repo configured for this project (pass `--data`, set `.capshelf/local.json`, or `$CAPSHELF_HOME`) |
| 7 | required dependency missing (`git` not found on `PATH`, or older than 2.40.0) |

A command refuses an extra positional argument. It prints `too many arguments`
and exits 1. The refusal comes before the command changes the project, its
lock, or the data repo. A command that takes a list, such as
`update` or `search`, accepts many values.

`apply` and `update` report a failed item as a row and continue with the
others. When every failed row has the same exit code, the command exits with
it, for example 3 for a refused precondition. Otherwise it exits 1. The text
output prints the error's hint under the row, and `--json` puts it in the
row's `hint` field.

## Diagnostics

### Setup and binding errors

Initializing with no portable data repo origin:

```text
could not determine a portable data repo upstream.

  data repo: ../capshelf-data

capshelf records dataRepoUpstream so fresh clones know where shared items come from.

fix by one of:
  - configure the data repo's origin, then retry:
      git -C ../capshelf-data remote add origin <data-repo-url>
  - mark this project intentionally non-portable:
      capshelf init --data <path-or-url> --no-upstream
```

The other binding errors follow the same shape — the message states the
facts it read and enumerates the fixes as pasteable commands:

- **A failed clone of the declared upstream** (exit 6) prints the upstream
  URL and Git's error, then `retry with: capshelf apply`. A command that
  needs the data repo clones the upstream when no clone is there.
- **Missing binding without a declared upstream** (exit 6) prints the
  `--data`, `.capshelf/local.json`, and `$CAPSHELF_HOME` options, and says
  to ask a maintainer for the URL and declare it as the upstream.
- **Recorded binding that is missing or not a Git repository** (exit 6)
  names the path, where it was recorded (`.capshelf/local.json` or
  `$CAPSHELF_HOME`), and the cause. It then prints the same fixes. When
  the path came from `.capshelf/local.json` and the manifest declares an
  upstream, capshelf uses the owned clone of that upstream instead.
- **Upstream mismatch** (exit 4) prints the declared and actual normalized
  URLs and the two fixes: bind a clone of the declared upstream, or change
  the project's declared upstream.

Without `--strict`, `status` exits 0 when no data repo is available, and
each `missing_upstream` data row shows `data repo not available — run:
capshelf data bind <path>`.

### missing_source_commit

`status` checks that each data item's locked `sourceCommit` is reachable in
the data repo. When it is not (squash/rebase-merged proposal branch, or a
promote commit that only exists in another clone), the row reports
`missing_source_commit` and `status --strict` exits 4. Fix by re-pinning:
`capshelf update <item>`, which fetches first (metadata-only when the
content sha is unchanged), or push the clone that has the commit. With the
capshelf-owned clone, `apply` and `status` also fetch a missing pinned
commit. See
[`docs/team-workflow.md`](team-workflow.md) for the team loop, the
propose-upstream recipe, and the CI gate built on this state.

### Unreadable fragment sources

A committed fragment source must be a regular file. An absent optional source
is valid. An empty directory, unreadable blob, or parse error is refused, and
the error names the canonical source path and the commit:

```text
✗ cannot read settings/team/settings.json at cd91e33a2bddb67988805af8ec3bb045f88c4377
```

`apply` and `update` refuse an unreadable pinned fragment before writing its
outputs or project metadata. `status` reports the error instead of a healthy
fragment row. Restore the missing Git objects from a healthy data-repo clone,
then retry.

### A file that the data repo ignores

`share`, `promote`, adopt, and the marketplace commands write files into the
data repo and then commit them. Git does not commit a file that the data repo
ignores, and it gives no error for a file inside a directory. So before the
commit, capshelf asks Git which written files it will skip. The rules come
from the data repo's `.gitignore` files, `.git/info/exclude`, and
`core.excludesFile`. A file that the data repo already tracks is not skipped,
even when a rule matches it.

If Git will skip a file, the command refuses with exit 3 and names the rule:

```text
✗ the data repo ignores files that this commit must contain

    skills/hello/scripts/__pycache__/x.pyc
      ignored by .gitignore:1  __pycache__/

  remove the rule from the data repo, or, if the item supplies the file,
  delete it from the item
  the data repo was restored; nothing was published
```

To fix it, do one of these:

- Delete the file from the item in the project, then retry. For `--local`
  scope, a `.gitignore` inside the item also works, because the selection
  reads it. For project scope it does not work for a file that project Git
  tracks, so delete the file or untrack it.
- Remove or change the rule in the data repo, then retry.

When the rule is in a `.gitignore` that the commit writes, the message says
so. Then the rule comes from the item itself, or from a canonical skill that
a Codex projection copies, and the fix belongs there.

The `.capshelf.yml` that `promote` writes back unchanged is not checked. An
ignored upstream sidecar stays unpublished, as before.

After the commit, `promote` and a `share` of a skill, Pi extension, plugin, or
subagent still compare the committed tree with the selected files. A `share`
of a settings, MCP, or codex-config fragment does not run this comparison.
When a file is absent from the commit, that refusal names
an ignore rule if one matches. It also lists the other causes: a pre-commit
hook, a clean filter, or a `.gitattributes` rule.

### Interrupted initialization

`init` writes `.capshelf/local.json` last, so the file the "already
initialized" guard keys on is also the completion marker. Any interruption —
ENOSPC, a read-only `.capshelf/`, `Ctrl-C`, a concurrent process — leaves no
`local.json`, and a plain `capshelf init` re-run is the recovery. There is no
repair subcommand and no state to reason about.

If you are looking at a project where `init` refuses with "already
initialized" while `apply` reports `(no items tracked)`, the lock is missing
under a `local.json` that an older capshelf wrote first. Delete
`.capshelf/local.json` and re-run `init`. The re-run adopts a leftover system
item whose content matches the running binary exactly; if it does not — the
leftover came from a different capshelf version, or the write was torn — `init`
refuses and names the path, and deleting that directory is safe because `init`
reinstalls the system items from the binary.
