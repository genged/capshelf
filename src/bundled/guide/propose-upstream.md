# Proposing changes upstream (review required)

With the capshelf-owned clone, `promote` and `share` do the whole proposal.
In pr mode they commit in a separate worktree, push `propose/<kind>-<name>`,
and open a pull request with `gh`. Without `gh`, the output prints the
`pull/new/<branch>` URL. Check the mode with `capshelf config promote-mode`.

```bash
capshelf status <item> --diff               # show the user the change first
capshelf promote <item> -m "why" --yes      # only with the user's permission
```

The project keeps the edit, and its lock stays on the default branch.
`status` shows "sent for review". To learn whether the pull request is still
open, was merged, or was closed, fetch first:

```bash
capshelf status <item> --check-upstream
```

It also says when another person changed the item on the review branch.
After the pull request:

```bash
capshelf update <item>     # merged: takes the merged version, and says so
capshelf revert <item>     # rejected: restores the pinned version
```

`update` takes the merged version without a question when the merge is
proven. When it cannot prove it, for example a squash merge without `gh`, it
holds the item with exit 3. Show the user the choices it prints.

A new item from `share` in pr mode is not tracked until the merge. After the
merge, run `capshelf add <kind>/<name>`.

When another person changed the item on the proposal branch, `promote` lists
their commits and stops with exit 3. Show the list to the user and ask which
answer they want. Do not choose for them, and do not pass `--yes` for it:

```bash
capshelf promote <item> --include-theirs --yes   # merge their change into the copy, then send
capshelf promote <item> --send-mine --yes        # send the copy; their commits stay in history
```

Capshelf never force-pushes or deletes a proposal branch. To cancel a
proposal, close its pull request with `gh pr close <number>` after the user
agrees. Forks are not supported: the user needs push access.

What the user says, and what to run:

| The user says | Run |
|---|---|
| "share this with the team" | `promote <item>`, or `share <kind>/<name>` for a new item |
| "is my change accepted?" | `status`, then `gh pr view` |
| "take the reviewer's fix" | `promote <item> --include-theirs`, after the user agrees |
| "take the team's version" | `update <item>`; if held, `update <item> --discard-local` after the user agrees |
| "keep mine" | `keep-local <item>`, after the user agrees |
| "cancel my change" | `gh pr close <number>`, after the user agrees |

With a data repo path that the user chose (deprecated), `promote` commits on
that clone's current branch and never pushes. Suggest `capshelf data migrate`.
