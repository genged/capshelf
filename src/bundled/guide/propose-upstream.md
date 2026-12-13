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
`status` shows `proposed on propose/<kind>-<name>`. After the pull request:

```bash
capshelf update <item>     # merged: takes the merged version, also when review changed it
capshelf revert <item>     # rejected: restores the pinned version
```

A new item from `share` in pr mode is not tracked until the merge. After the
merge, run `capshelf add <kind>/<name>`.

`promote` refuses a proposal branch that has commits this machine did not
push, such as a reviewer's suggestion. Tell the user to review them in the
pull request. Forks are not supported: the user needs push access.

With a data repo path that the user chose (deprecated), `promote` commits on
that clone's current branch and never pushes. Suggest `capshelf data migrate`.
