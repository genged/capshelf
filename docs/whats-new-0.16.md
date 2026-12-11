# What's new in capshelf 0.16

## Summary

- Capshelf now keeps its own clone of the data repo. The path comes from the
  URL in `dataRepoUpstream`, so a project needs no recorded path.
- A fresh clone of a project needs only `capshelf apply`. It clones the data
  repo itself.
- `capshelf init --new` creates the data repo: a bare repo on this machine, or
  a GitHub repository through `gh`.
- `promote` and `share` push after a question. In pr mode they push a
  `propose/<kind>-<name>` branch and open a pull request. The lock stays on
  the default branch until the merge.
- Settings, MCP, and Codex config are now edited in the project's own output
  file. `promote` finds which fragment owns each changed value.
- `capshelf data migrate` moves a project from a data repo path that you
  chose to the capshelf-owned clone.

```
 TEAM DATA REPO
        ▲ pull request or push      │ fetch
        │                           ▼
 CAPSHELF'S CLONE   capshelf owns it. You never open it.
        ▲ promote, share            │ apply, update, add
        │                           ▼
 THE PROJECT        you edit here, and only here
```

## Do I need to do anything?

| If you | Then |
|---|---|
| used `init --data <url>` | Nothing. Your clone is already at the owned path |
| bound a clone with `data bind`, `set-data`, `--data`, or `$CAPSHELF_HOME` | Run `capshelf data migrate` in each project. It pushes promotes that were never pushed, after a question |
| used `init --no-upstream` | Run `capshelf data migrate`. It copies the repo to a bare repo on this machine |
| run `promote` or `share` in a script | Pass `--yes`, or the command exits 3 and pushes nothing |
| read `promote --json` | Read the new `push` object. In pr mode, `action` is `proposed` |
| edit fragment sources with `get-path` | Edit the file that `get-path` now prints, such as `.claude/settings.json` |
| gate PRs in CI | Remove the clone step and `--data`. `capshelf status --strict` clones the upstream |
| want direct pushes to `main` | Run `capshelf config promote-mode direct` |

## The capshelf-owned clone

Before 0.16, you chose a folder for the data repo and bound each project to
it. You could edit in that folder, and then capshelf refused to work in it
because it was not clean. `promote` committed on whatever branch was checked
out there, usually `main`, and the next `git push` skipped review.

In 0.16, capshelf owns the clone. Its main worktree only moves by
fast-forward. Every write happens in a separate worktree. A change in the
main worktree that no command made stops `promote`, `share`, and
`marketplace`.

Commands fetch for a named reason only:

| Command | Network use |
|---|---|
| `update`, `add` | Fetch first |
| `apply`, `status` | Clone when missing. Fetch only when the lock pins a commit that the clone lacks |
| `promote`, `share`, `marketplace` | Fetch first, then push after consent |

`apply --offline` and `status --offline` turn the clone and the fetch off.

## Promote through a pull request

```console
$ capshelf promote security-review -m "add SQLi checklist"
 skills/security-review/SKILL.md | 14 +++++++++++++-
push skills/security-review to propose/skills-security-review on https://github.com/acme/agent-shared and open a pull request? [y/N] y
✓ proposed data/skills/security-review on propose/skills-security-review
  commit 7a1f2e3, pushed
  pull request https://github.com/acme/agent-shared/pull/42
```

The project keeps the edit, and `status` shows `proposed on
propose/skills-security-review`. After the merge, `capshelf update` takes
the merged version without a question, also when the review changed it, and
deletes the local branch. After a rejection, `capshelf revert` restores the
pinned version.

The promote mode is a setting of each user on each machine:

- A hosted data repo defaults to `pr`.
- A `file://` data repo defaults to `direct`.

`capshelf config promote-mode` shows or changes the mode. Capshelf does not
enforce review for a team: protect the default branch on the host.

A new item from `share` in pr mode is not tracked until the merge. After the
merge, `capshelf add <kind>/<name>` adopts the files you already have.

## Edit settings in the project file

```bash
$EDITOR .claude/settings.json
capshelf status
capshelf promote settings/tools
```

`promote` compares the file with each fragment at its locked commit:

- A value that one fragment gives belongs to that fragment.
- A value that no fragment gives stays in the project. `promote --pick
  <path>` adds it to the fragment.
- A value that several fragments give stops the promote. The error names
  every fragment.

List order is not a change. `status` names the changed values.

## Create a data repo

```bash
capshelf init --new local     # a bare repo under ~/.local/share/capshelf/repos
capshelf init --new github    # a private GitHub repository, made with gh
```

Capshelf makes the first commit. `init --data <url>` on an empty repository
asks before it makes the first commit. `capshelf data upstream <url>` moves
a repo on this machine to a host with its whole history.

## Breaking changes

- `promote` and `share` with the capshelf-owned clone push. Without a
  terminal, they need `--yes`.
- In pr mode, `promote` does not move the lock.
- With the capshelf-owned clone, `get-path` on a fragment or subagent prints
  the runtime output file. `--source` prints the data repo file.
- A data repo can be a `file://` URL. `init` and `data upstream` record it.
  Before 0.16, they refused it.
- A project with a `dataRepoUpstream` and no usable binding now clones the
  upstream. A failed clone exits 6 and prints Git's error.

## Deprecated

These still work in 0.16 and print a warning without `--json`. The next
release removes them.

| Deprecated | Replacement |
|---|---|
| `data bind`, `set-data` | The capshelf-owned clone, or `data migrate` |
| `--data <path>` | The capshelf-owned clone |
| `$CAPSHELF_HOME` | The capshelf-owned clone |
| `init --no-upstream` | `init --new local` |
| `data sync`, `sync-data` | `update`, which fetches first |

The lock version, the lock format, and the manifest format did not change.
