# The agent decision loop

Work the shelf in this order instead of pattern-matching on bare item names:

## 1. Survey the project

Run `capshelf status` at session start to see drift and available updates before changing anything. `capshelf ls --here` lists what is already installed (with descriptions and `#tags` when the data repo declares them).

## 2. Discover on the shelf

Reach for `capshelf search <task words>` first — it matches names, tags, descriptions, and item content across the bound data repo plus bundled system items, ranked by relevance:

```
capshelf search "sql injection"
capshelf search security --json
```

Zero matches exit 0 — an empty answer is a valid answer, not an error. To browse instead, use `capshelf ls --tag <tag>` (repeatable, AND) or `ls --kind <kind>`. Descriptions and tags are the selection signal.

Results with a `bundles/` prefix are **bundles** — curated item sets. Prefer them when setting up a project: `capshelf show bundles/<name>` to preview members and install state, then `capshelf add bundles/<name>` to expand. Expansion is traceless (members become ordinary independent items); the `bundle` field in `add --json` is the only echo and is what belongs in a commit message.

## 3. Evaluate before installing

`capshelf show <item>` prints the full description, `requires`, `conflicts-with`, and whether each relation is already installed. Use it before committing to an `add`. For `pi-extensions/*`, read **all extension source** shown before adding: Pi executes it as arbitrary code with full user permissions after project trust. For `plugins/*`, read the hooks and MCP servers it runs before adding. See `capshelf agent-guide plugins`.

## 4. Install

`capshelf add <item>`. Always name the item. `capshelf add` with no argument
opens an interactive picker for a human at a terminal, and it exits 3 in your
session because there is none; `capshelf add --json` with no item is refused
for the same reason. Use `search` and `ls` to choose, then add by ref. For
`mcp/*` and `subagents/*`, read the `targets:` block add prints and tell the
user which runtimes the item covers — see `capshelf agent-guide target-coverage`. Repeating add for an installed item is a stable no-op; use the printed `status --diff`, `update`, and `apply` guidance instead of trying to make add reapply it. If the output lists missing required items, install them with the exact `capshelf add <ref>` commands it prints. If `add` refuses with exit 3 because of a `conflicts-with` declaration, that is a curated incompatibility — surface the decision to the user (remove the conflicting item, or fix a stale declaration in the data repo); never work around it. A bundle preflight refusal (exit 3) is the same kind of decision: nothing was installed and the per-member report says why — surface it, don't install members one by one to route around it.

A **URL** in place of an item ref is a different install. `capshelf add <url>`
pulls a skill from a repository outside your shelf. It uses the network, it
asks for consent, and nobody on your team reviewed the content — see
`capshelf agent-guide remote-skills`.

## 5. Verify

`capshelf status --strict` — exit 0 means the project has converged on its locks.

## 6. Edit / promote loop

When the user asks you to improve a shared (data) item:

1. `capshelf get-path <item>` for the absolute editable path. With the capshelf-owned clone, a fragment or subagent returns the file the agent runtime reads, such as `.claude/settings.json`. Never edit files in capshelf's clone of the data repo.
2. Edit with your Edit/Write tools.
3. `capshelf status <item>` reports `drifted_local`, or for a fragment `changed in the project: ...`.
4. Decide with the user:
   - `capshelf promote <item> -m "why"` — send the edit to the data repo. With the capshelf-owned clone this **pushes**: in pr mode a `propose/<kind>-<name>` branch and a pull request, in direct mode the default branch. Show the user `capshelf status <item> --diff` and get permission first, then pass `--yes`, because your session has no terminal to answer the question. In pr mode the lock stays on the default branch: after the merge, run `capshelf update <item>`; after a rejection, `capshelf revert <item>`. Other projects see `update available` next time they check; nothing auto-changes.
   - For a fragment, `promote` sends only the values that this fragment alone gives. A value that several fragments give stops it with exit 3: show the user the named fragments. `--pick <path>` adds a project-only value.
   - `capshelf keep-local <item> --reason "why"` — intentional project-specific divergence for a copy item (skill or Pi extension).
   - `capshelf revert <item>` — discard the edit, restore from the recorded `sourceCommit`; first show `capshelf status <item> --diff-view installed` and get permission before using `--yes` in a non-interactive run.

For Pi extensions, inspect the changed source before promoting and tell the user to run `/reload` or restart Pi after materialization. Never imply that capshelf reviewed, trusted, sandboxed, or dependency-installed the extension.

If `promote` fails with "changed in the data repo since this project last updated" (exit 3), run `capshelf status <item> --diff` to inspect both the installed and committed upstream branches. Use `--diff-view installed` to review local state that a command can replace. Use `--diff-view upstream` to review incoming committed content. For a skill, plugin, or Pi extension in either scope, offer `capshelf update <item> --merge`. It changes only the installed copy and selected lock. A normal `promote <item> -m "why"` is the separate publication step. Review a clean Git merge before publication; Git does not prove semantic correctness. A merge conflict lists paths and writes nothing. A plain `update` keeps local edits: an edited item reports `kept-edits` or `held`, and `--yes` does not replace it. **Do not choose `--discard-local` or `--stale-ok` without user permission.** For a local-scope item, preserve `--local` on review, update, and promote commands.

To change **metadata** (tags, description, `requires`/`conflicts-with`, or declared `needs`), edit the item's canonical data-repo sidecar (`skills/<name>/.capshelf.yml`, `pi/extensions/<name>/.capshelf.yml`, or the fragment path shown by `capshelf show`) and commit it in the data repo. Metadata is never hashed into item content. Tags, descriptions, and relations are live catalog data and need no project update; needs are lock-pinned, so consuming projects run `capshelf update <item>` to select a changed declaration without reinstalling unchanged content. **Commit the sidecar before returning to project work**: an uncommitted sidecar edit blocks `capshelf update` entirely (dirty data repo) and blocks `add` of that item.

For a skill's **description**, prefer SKILL.md frontmatter — it doubles as the catalog fallback. Know the trade-off when choosing where to edit: a frontmatter edit is content drift (shipped to Claude, hashed — consuming projects see `update available`), while a sidecar edit is drift-free. Add a sidecar `description` only when the catalog blurb should differ from the frontmatter's invocation-trigger phrasing, or when tuning copy must not ship a content change; sidecar wins when both exist. Fragment items (settings/mcp/codex-config) have no frontmatter — the sidecar is their only description source.

For system items (the bundled `capshelf` skill), the edit loop doesn't apply — to change them, edit the CLI source under `src/bundled/` and rebuild.
