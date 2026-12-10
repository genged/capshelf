# Team workflow

How a team shares coding-agent capabilities through one data repo: syncing
teammates' changes, proposing changes through review, and gating project PRs
in CI. Command-level reference (flags, exit codes, JSON shapes) lives in
[`docs/cli.md`](cli.md).

## The team loop

Alice and Bob share `https://github.com/acme/agent-shared`. Both bootstrapped
their projects against local clones of it; both manifests declare
`dataRepoUpstream`.

Alice, in `~/code/billing`:

```bash
capshelf promote security-review -m "add SQLi checklist"
git -C "$(capshelf data path)" push
```

Bob, in `~/code/checkout`:

```bash
capshelf update security-review
```

`update` fetches `origin` first and fast-forwards the current branch only when
that is safe. If the fetch cannot run or the branch cannot move, `update` prints
a warning and uses the local clone. To see what changed before you update, run
`capshelf data sync`, then `capshelf status`. For diverged history, dirty
worktrees, and a detached HEAD, `data sync` prints the Git commands to run. `promote` never pushes — sharing
upstream is always an explicit `git push` in the data repo. The full network
policy is in [`docs/security.md`](security.md).

If Bob edits an item locally while someone else has already pushed a newer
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
does it. See [`docs/cli.md`](cli.md). Bob reviews the edit, preserves it outside
the item, then asks for the overwrite by name:

```bash
capshelf status security-review --diff-view installed # the edits to lose
capshelf update security-review --discard-local
```

Add `--local` to both commands for a local-scope copy item; those files are
outside project Git and are not recoverable from its diff. Step 4 of the
proposal flow below needs no `--discard-local`: after a promote the installed copy
matches the lock, so re-pinning to merged history is not a destructive change.

## Putting a new item on the shelf

A hand-written skill in `.claude/skills/` starts untracked. `capshelf share`
with no item opens a picker over untracked skills, Pi extensions, subagents,
and unmanaged config values, and adopts the rows you mark. After adoption,
`promote` is the verb for later edits, and bare `capshelf promote` opens the
same kind of picker over the tracked items. Each mark runs the same command
a named invocation runs, so the review rules in this document do not change.
Both pickers refuse on a non-TTY, so CI must name items explicitly. Row
rules and scope defaults are in [`docs/cli.md`](cli.md) under The picker.

## Proposing a change upstream (review required, or branch-protected main)

Capshelf never pushes and never creates branches. The data repo is an
ordinary git clone; branch in it with ordinary git, let `promote` or `share`
commit on your branch, then push and open a PR with `gh`.

Locate the bound data repo clone:

```bash
DATA=$(capshelf data path)
# fallback for older capshelf binaries:
#   DATA=$(jq -r .dataRepo .capshelf/local.json)
```

The examples below assume the data repo's default branch is `main`;
substitute your repo's actual branch name throughout (`git -C "$DATA"
symbolic-ref --short refs/remotes/origin/HEAD | sed 's|^origin/||'`
prints it).

1. Start from current upstream and branch in the data repo:

   ```bash
   capshelf data sync
   git -C "$DATA" switch -c propose/security-review-sqli origin/main
   ```

2. Edit the installed item in your project, then promote. The commit lands
   on your proposal branch; only this project's lock bumps:

   ```bash
   capshelf get-path security-review     # edit files under this path
   capshelf promote security-review -m "add SQLi checklist"
   ```

3. Push the branch and open the PR:

   ```bash
   git -C "$DATA" push -u origin propose/security-review-sqli
   gh pr create --repo acme/agent-shared \
     --head propose/security-review-sqli \
     --title "security-review: add SQLi checklist" \
     --body "Promoted from <project>; see capshelf lock for provenance."
   ```

4. After the PR merges, re-pin to the merged history:

   ```bash
   git -C "$DATA" switch main
   capshelf data sync
   capshelf update security-review
   ```

   This step matters: until then your lock's `sourceCommit` points at the
   proposal-branch commit. With squash or rebase merges that commit is not
   on the default branch and becomes unreachable once the branch is
   deleted, so teammates' clones (and CI) cannot resolve it — `capshelf
   status` reports the item as `missing_source_commit` and `--strict`
   fails. Do not merge a project PR whose lock pins an unmerged proposal
   commit; the CI gate below fails it with exactly that state.

### Read-only consumers (no push access)

Fork variant:

```bash
gh repo fork acme/agent-shared --clone=false
git -C "$DATA" remote add fork git@github.com:bob/agent-shared.git
git -C "$DATA" switch -c propose/security-review-sqli origin/main
capshelf promote security-review -m "add SQLi checklist"
git -C "$DATA" push -u fork propose/security-review-sqli
gh pr create --repo acme/agent-shared --head bob:propose/security-review-sqli
```

Capshelf's upstream verification only checks the `origin` remote, so adding
a `fork` remote is safe, and `data sync` keeps pulling from `origin`.

Patch variant (no GitHub account / air-gapped review):

```bash
capshelf promote security-review -m "add SQLi checklist"
git -C "$DATA" format-patch origin/main --stdout > security-review.patch
# send the patch; the maintainer applies it with `git am`
```

In both variants your local commit keeps working for this project
immediately; the lock pins it until you re-pin after the maintainer merges.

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

      - name: Clone the declared data repo
        run: |
          UPSTREAM=$(jq -r '.dataRepoUpstream // empty' .capshelf/capshelf.json)
          if [ -z "$UPSTREAM" ]; then
            echo "::error::no dataRepoUpstream declared in .capshelf/capshelf.json; the drift gate requires a declared upstream (run: capshelf data upstream <url>)"
            exit 1
          fi
          git clone "$UPSTREAM" "$RUNNER_TEMP/capshelf-data"

      - name: Drift gate
        run: capshelf --data "$RUNNER_TEMP/capshelf-data" status --strict
```

Notes:

- `status --strict` exits 4 when any item is neither `ok` nor `kept-local`,
  and when an `ok` item carries a shadow warning. As a PR gate this enforces
  four things at once:
  1. **Installed files match the lock** — no unreconciled drift.
  2. **Every locked `sourceCommit` is reachable in the declared upstream**,
     via the `missing_source_commit` state. A lock pinning an unpushed or
     squash-orphaned promote commit fails the gate — by design, this
     enforces "push/merge the data repo before merging the project PR".
     (Before this state existed, `status` did not check reachability and a
     squash-orphaned pin with matching content reported `ok`.)
  3. **The project is current with upstream** — `update_available` also
     trips `--strict`. Be aware this makes the gate a freshness ratchet:
     when anyone pushes to the data repo, open PRs go red until they run
     `capshelf update` (or `keep-local`). Teams that want drift-only gating
     without the freshness ratchet need a future `status` flag; capshelf
     deliberately does not ship one yet.
  4. **No shadowed skill.** A personal `~/.claude/skills/<name>` entry or a
     committed `.pi/skills/<name>` entry that hides a managed skill also
     fails `--strict`.
- Homebrew is preinstalled on GitHub-hosted ubuntu runners, so
  `brew install genged/tap/capshelf` is an alternative install step.
- Private data repos: clone with a token
  (`https://x-access-token:${{ secrets.CAPSHELF_DATA_TOKEN }}@github.com/acme/agent-shared`)
  or a deploy key. Upstream verification still passes because capshelf
  strips credentials from remote URLs before comparing against
  `dataRepoUpstream`.
- `CI` is set on runners, so capshelf's self-update startup prompt is
  already suppressed; no extra env needed.
- The gate never needs `data sync`: the clone is fresh. CI is a pure
  read-only consumer.

## Fixing `missing_source_commit`

`capshelf status` reports `missing_source_commit` when an item's locked
`sourceCommit` is not present in the data repo clone being checked:

- it was squash- or rebase-merged upstream and the original commit is
  orphaned — re-pin with `capshelf data sync && capshelf update <item>`
  (metadata-only when the merged content is identical);
- or it only exists in another clone (an unpushed promote) — push that
  clone first, then sync.

## Fixing `git is not watching <paths>`

The interactive promote picker disables an item when git holds an
`--assume-unchanged` or `--skip-worktree` bit on one of its data-repo paths,
or when an ignore rule hides one. Git skips such a path, so a promote could
overwrite an edit that `git status` cannot report. Clear the bit in the data
repo, review the change it hid, then retry:

```bash
git -C "$DATA" update-index --no-assume-unchanged <path>
git -C "$DATA" update-index --no-skip-worktree <path>
```
