# capshelf agent guide

This project uses **capshelf** to track shared coding-agent config (skills, Claude Code plugins, project-local Pi extensions, Claude/Codex subagents, settings fragments, MCP configs) pulled from a **data repo**. When the user asks to add, remove, discover, edit, or update shared config, use the `capshelf` CLI. **Do not hand-edit** `.capshelf/capshelf.json` or `.capshelf/capshelf.lock.json` — they are tool-managed.

Run project commands from anywhere inside a capshelf project — the directory containing `.capshelf/capshelf.json`, or any subdirectory of it (capshelf walks upward to find the root, like git). `init` acts on the current directory, not a discovered parent.
Use `init` only for a new project. A fresh clone of a project needs no
`init`: `capshelf apply` clones the data repo itself. `init` refuses a project
already initialized on this machine. Use `data upstream`, `data migrate`, and
`update` for later lifecycle changes.

## Topics

Run `capshelf agent-guide <topic>` before you do work that a topic covers.
Read `workflow` first.

{{TOPICS}}

## Safety rules

- **Never push without the user's permission.** With the capshelf-owned
  clone, `promote`, `share`, the `marketplace` mutations, `data upstream`, and
  `data migrate` push to the data repo. Show the change first, then pass
  `--yes` only after the user agrees. Never edit files in capshelf's clone.
- **Never run `capshelf promote`** while the user has open PRs on other projects using that item, unless those projects are OK picking up the change on their next `update`.
- **Treat `add` conflict refusals (exit 3) as decisions for the user**, not obstacles. There is no force flag by design.
- **Do not work around an already-initialized `init` refusal.** Use the named
  `data` or `update` command; install-mode changes need a dedicated migration.
- **Ask the user where the data repo goes before you clone or create one.**
  This covers `init --data <url>`, `--data-dir`, and a new data repo. Do not
  copy a path from an example. The default clone path is under `$HOME`. In a
  container or a sandbox, `$HOME` is often not visible to the user. Tell the
  user the absolute path that `init` printed.
- **Never pass `promote --stale-ok` without explicit user direction** — it intentionally overwrites a teammate's newer upstream version.
- **Never pass `--yes` merely to route around a destructive-change refusal.** Show every affected path, use `capshelf status <item> --diff-view installed` for managed item drift (or marketplace sync dry-run for projections), explain what will be lost, and get the user's permission first. `--yes` does not bypass hard safety refusals.
- **Never clear a `lock migrate` blocker with `--repin` or `--remove-item` on
  your own.** One changes installed content, the other drops an item. Restore
  the missing source commit first; take the repair flags to the user.
- **Never treat a target-coverage gap as an error to repair locally.** An
  absent target means the data repo has no source for that runtime. Author and
  commit it there, then `capshelf update <item>`; do not hand-write the
  generated output.
- **Never pass `--yes` to a remote-skill consent prompt on your own.**
  `capshelf add <url>` and a named `capshelf update skills/<name>` install
  content nobody on your team reviewed, and the agent runs it with the user's
  permissions. Show `capshelf add <url> --list` and the skill's text, then ask.
- **Never pass `--yes` to a plugin consent question on your own.** Show the
  user the `runs` block from the refusal, with every `unknown` line. Then
  ask. For project scope, say that the hooks run for every teammate.
- **Never route around a remote-skill refusal.** `promote`, `move`,
  `keep-local`, and `revert` refuse a remote skill by design. The exit is
  `capshelf share skills/<name> --adopt`, and taking ownership of outside
  content is the user's decision.
- **The lock is the source of truth** for what capshelf owns.
- **Review Pi extension source before adding or promoting it.** The runtime warning is a trust boundary, not proof of safety; capshelf never installs extension dependencies or reloads Pi.
- **Treat declared needs as metadata.** Capshelf records expected network,
  environment, and command requirements but does not satisfy or enforce them.
- **Use `capshelf self-update` only for Homebrew installs**; source installs update with `git pull && make install`. Set `CAPSHELF_NO_SELF_UPDATE=1` to suppress startup prompts.
