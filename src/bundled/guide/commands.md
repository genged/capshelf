# Command reference

Always check the current surface with `capshelf --help` and `capshelf <verb> --help`. Most item arguments accept a bare unique name (`hello`) or a kind-qualified ref (`skills/hello`).

| verb | purpose |
|---|---|
| `init` | initialize a new project: `--new local\|github` creates the data repo, `--data <url>` connects an existing one. A fresh clone of a project needs only `apply`. Never use `init` to reinstall or rebind an initialized machine |
| `data upstream` / `data path` / `data migrate` | change the committed upstream (a repo on this machine moves with its history), print the clone path, or move a project from a path the user chose to the capshelf-owned clone |
| `config promote-mode [pr\|direct]` | show or set how `promote` publishes for this data repo, for this user on this machine |
| `ls` / `show` / `search` / `status` | inspect and discover (all support `--json`; `ls` and `status` include user-level runtime skills by default, `--user` narrows to them only) |
| `add` / `rm` / `apply` / `update` / `revert` | converge the project on its locks |
| `lock migrate` | one-time conversion of this project's locks to version 5; required before any lock-writing command works on an older project |
| `share` / `move` / `promote` / `keep-local` | flow content and intent between project and data repo |
| `data bind` / `data sync` | deprecated: bind a clone that the user chose, and fetch it. `update` fetches first instead |
| `add <url>` / `status --check-upstream` | pull a skill or a whole plugin from a repository outside your shelf, and check tracked repositories for movement. See `capshelf agent-guide remote-skills` |
| `get-path` | print the editable path for an item; use `--target claude|codex` for multi-target subagents |
| `validate [<item>] [--here] [--strict] [--json]` | lint skills and write nothing. Without `--here`, it checks the skills in the data repo working tree. With `--here`, it checks the copies installed in this project. A failed check exits 4. With `--strict`, a warning also exits 4 |
| `ui [--port <n>] [--no-open] [--json]` | serve a read-only dashboard of every registered project on localhost until Ctrl-C. It changes no item. It adds the current project to the machine's project registry |
| `agent-guide [topic]` | print this guide: the index and safety rules, or one topic. It reads no project and writes nothing |
| `self-update` | update the Homebrew-installed binary (not project pins) |
| `marketplace ...` | author, validate, sync, and package data-repo Claude/Cowork or Codex plugin catalogs; never installs runtime plugins |

Network use with the capshelf-owned clone:

- `init` clones or creates the data repo.
- Any command that needs the data repo clones it when it is missing.
- `update` and `add` fetch first.
- `apply` and `status` fetch only a pinned commit that the clone lacks.
- `promote`, `share`, and the `marketplace` mutations fetch, then push after
  consent.

Other network use: `self-update`,
`capshelf add <url>` (including `--list`), and `capshelf status
--check-upstream`. `apply --offline`, `status --offline`, and
`update --offline` do not fetch. `rm` never opens a connection.
