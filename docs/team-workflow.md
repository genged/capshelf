# Team workflow

How a team shares coding-agent capabilities through one data repo: getting
teammates' changes, proposing changes through review, and gating project PRs
in CI. Command-level reference (flags, exit codes, JSON shapes) lives in
[`docs/cli.md`](cli.md).

## The team loop

Alice and Bob share `https://github.com/acme/agent-shared`. Both projects
declare it as `dataRepoUpstream`. Capshelf keeps one clone of it on each
machine and never asks them where it is.

Alice, in `~/code/billing`, edits a skill in her project and proposes it:

```bash
capshelf promote security-review -m "add SQLi checklist"
```

In a terminal, `promote` shows the change and asks before it pushes. It
pushes `propose/skills-security-review`, opens a pull request with `gh`, and
leaves her lock on `main`. Her project keeps the edit, and `status` shows
`proposed on propose/skills-security-review`.

A reviewer merges the pull request. Alice runs:

```bash
capshelf update security-review
```

`update` fetches first. Her local edit equals her proposal branch, so
`update` takes the merged version without a question, also when the review
changed it, and deletes her local branch.

Bob, in `~/code/checkout`, gets the change the same way:

```bash
capshelf update security-review
```

If a fetch cannot run, `update` prints a warning and uses the local clone.
The full network policy is in [`docs/security.md`](security.md).

### When main moved under your edit

If Bob edits an item locally while someone else has already merged a newer
version of it, `promote` refuses instead of silently clobbering:

```text
✗ skills/security-review changed in the data repo since this project last
  updated; promoting would overwrite the newer upstream version.
```

Bob runs `capshelf status security-review --diff` to inspect the installed and
committed upstream branches from their locked base. He then runs `capshelf
update security-review --merge`, which merges into the installed copy and
pins the lock to upstream without changing the data repo. He reviews the
result with `--diff-view installed` and publishes it with a normal
`promote`. The merge rules, supported kinds, and conflict behavior are in
[`docs/cli.md`](cli.md) under Stale-promote protection. A clean Git merge
still requires human review.

Taking upstream is the option that discards work, so a plain `update` never
does it for an edit that was not proposed. See [`docs/cli.md`](cli.md). Bob
reviews the edit, preserves it outside the item, then asks for the overwrite
by name:

```bash
capshelf status security-review --diff-view installed # the edits to lose
capshelf update security-review --discard-local
```

Add `--local` to both commands for a local-scope copy item. Those files are
outside project Git and are not recoverable from its diff.

### When the review rejects the proposal

```bash
capshelf revert security-review       # drop the edit, back to the pinned version
capshelf keep-local security-review   # keep the edit in this project only
```

`revert` also deletes the local proposal branch. The pull request and the
remote branch stay for the reviewers to close.

## Putting a new item on the shelf

A hand-written skill in `.claude/skills/` starts untracked. `capshelf share`
with no item opens a picker over untracked skills, Pi extensions, subagents,
and unmanaged config values, and adopts the rows you mark. After adoption,
`promote` is the verb for later edits, and bare `capshelf promote` opens the
same kind of picker over the tracked items. Each mark runs the same command
a named invocation runs, so the review rules in this document do not change.
Both pickers refuse on a non-TTY, so CI must name items explicitly. Row
rules and scope defaults are in [`docs/cli.md`](cli.md) under The picker.

In pr mode, `share` proposes the new item on `propose/<kind>-<name>`. The
project does not track the item until the merge. After the merge, run
`capshelf add <kind>/<name>`: it fetches first and adopts the files you
already have.

## Review modes

Each user picks the promote mode on each machine:

```bash
capshelf config promote-mode pr       # a branch and a pull request
capshelf config promote-mode direct   # a push to main
```

A hosted data repo defaults to `pr`. A data repo on disk defaults to
`direct`. Capshelf does not enforce review for a team: protect the default
branch on the host. A direct push to a protected branch fails, and the error
names the command that switches to `pr`.

Forks are not supported. A contributor without push access cannot propose
through capshelf. They can ask for push access, or send the change another
way.

## Keep a skill for yourself in a team project

Skills, plugins, and Pi extensions can use local scope. A local item is on
your shelf, but the project's committed lock does not list it. Capshelf adds
its paths to `.git/info/exclude`. A teammate who clones the project does not
install it.

Local scope is not private. The item is committed to the data repo, so anyone
who can read that repo can read the item. Keep private content on a personal
shelf.

```bash
capshelf share skills/my-notes -m "my review notes"   # no --to project: local scope
capshelf add skills/my-notes --local                  # in another project
capshelf move skills/my-notes --to project            # later, give it to the team
```

## CI drift gate

Teams paste this into a project repo to gate PRs on capshelf state:

```yaml
name: capshelf-drift

on:
  pull_request:

permissions:
  contents: read

jobs:
  drift-gate:
    runs-on: ubuntu-latest
    steps:
      - name: Check out project
        uses: actions/checkout@v4

      - name: Install capshelf
        run: |
          curl -fsSL https://raw.githubusercontent.com/genged/capshelf/main/scripts/install.sh | sh
          echo "$HOME/.local/bin" >> "$GITHUB_PATH"

      - name: Drift gate
        run: capshelf status --strict
```

`status` clones `dataRepoUpstream` into the capshelf-owned path, as on a
laptop. A project with no `dataRepoUpstream` cannot pass the gate: record it
with `capshelf data upstream <url>`.

Notes:

- `status --strict` exits 4 when any item is neither `ok` nor `kept-local`,
  and when an `ok` item carries a shadow warning. As a PR gate this enforces
  four things at once:
  1. **Installed files match the lock**, with no unreconciled drift. An edit with
     an open proposal is still a local change, so a project PR that carries
     it fails until the data repo PR is merged and the project runs
     `capshelf update`. That is intended: the project must not merge content
     that the data repo review has not approved.
  2. **Every locked `sourceCommit` is reachable in the declared upstream**,
     via the `missing_source_commit` state. A lock pinning an unpushed or
     squash-orphaned promote commit fails the gate.
  3. **The project is current with upstream** — `update_available` also
     trips `--strict`. Be aware this makes the gate a freshness ratchet:
     when anyone merges to the data repo, open PRs go red until they run
     `capshelf update` (or `keep-local`). Teams that want drift-only gating
     without the freshness ratchet need a future `status` flag; capshelf
     deliberately does not ship one yet.
  4. **No shadowed skill.** A personal `~/.claude/skills/<name>` entry or a
     committed `.pi/skills/<name>` entry that hides a managed skill also
     fails `--strict`.
- Homebrew is preinstalled on GitHub-hosted ubuntu runners, so
  `brew install genged/tap/capshelf` is an alternative install step.
- Private data repos: give Git a credential before the gate, for example
  `git config --global url."https://x-access-token:${{ secrets.CAPSHELF_DATA_TOKEN }}@github.com/".insteadOf "https://github.com/"`.
  Upstream verification still passes because capshelf strips credentials
  from remote URLs before comparing against `dataRepoUpstream`. Every fetch
  and clone runs without a terminal prompt, so a missing credential fails at
  once.
- `CI` is set on runners, so capshelf's self-update startup prompt is
  already suppressed; no extra env needed.

## Fixing `missing_source_commit`

`capshelf status` reports `missing_source_commit` when an item's locked
`sourceCommit` is not present in the data repo clone being checked. With the
capshelf-owned clone, `status` and `apply` fetch first when a pinned commit
is missing, so the state remains only when no remote branch has the commit:

- it was squash- or rebase-merged upstream and the original commit is
  orphaned: re-pin with `capshelf update <item>` (metadata-only when the
  merged content is identical);
- or it only exists in another clone, an unpushed promote from an older
  capshelf. Run `capshelf data migrate` there, which pushes it to
  `propose/migrate-<date>`.

## Fixing `git is not watching <paths>`

The interactive promote picker disables an item when git holds an
`--assume-unchanged` or `--skip-worktree` bit on one of its data-repo paths,
or when an ignore rule hides one. Git skips such a path, so a promote could
overwrite an edit that `git status` cannot report. Clear the bit in the data
repo, review the change it hid, then retry:

```bash
DATA=$(capshelf data path)
git -C "$DATA" update-index --no-assume-unchanged <path>
git -C "$DATA" update-index --no-skip-worktree <path>
```
