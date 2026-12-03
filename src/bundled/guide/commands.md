# Command reference

Always check the current surface with `capshelf --help` and `capshelf <verb> --help`. Most item arguments accept a bare unique name (`hello`) or a kind-qualified ref (`skills/hello`).

| verb | purpose |
|---|---|
| `init` | initialize a new project or onboard a fresh clone without `.capshelf/local.json`; never use it to reinstall or rebind an initialized machine |
| `data bind` / `data upstream` / `data path` | inspect or change the explicit data-repo binding |
| `ls` / `show` / `search` / `status` | inspect and discover (all support `--json`; `ls` and `status` include user-level runtime skills by default, `--user` narrows to them only) |
| `add` / `rm` / `apply` / `update` / `revert` | converge the project on its locks |
| `lock migrate` | one-time conversion of this project's locks to version 5; required before any lock-writing command works on an older project |
| `share` / `move` / `promote` / `keep-local` | flow content and intent between project and data repo |
| `data sync [--json]` | explicitly fetch the bound data repo's origin and fast-forward when safe. Run it to see teammates' changes before an update, then `capshelf status` to see `update_available`. It exits 3 if the project's own files can select the data repo. If you trust that repository, pass `--data <path>` |
| `add <url>` / `status --check-upstream` | pull a skill or a whole plugin from a repository outside your shelf, and check tracked repositories for movement. See `capshelf agent-guide remote-skills` |
| `get-path` | print the editable path for an item; use `--target claude|codex` for multi-target subagents |
| `validate [<item>] [--here] [--strict] [--json]` | lint skills and write nothing. Without `--here`, it checks the skills in the data repo working tree. With `--here`, it checks the copies installed in this project. A failed check exits 4. With `--strict`, a warning also exits 4 |
| `ui [--port <n>] [--no-open] [--json]` | serve a read-only dashboard of every registered project on localhost until Ctrl-C. It changes no item. It adds the current project to the machine's project registry |
| `agent-guide [topic]` | print this guide: the index and safety rules, or one topic. It reads no project and writes nothing |
| `self-update` | update the Homebrew-installed binary (not project pins) |
| `marketplace ...` | author, validate, sync, and package data-repo Claude/Cowork or Codex plugin catalogs; never installs runtime plugins |

Six surfaces touch the network and no others: the `init` bootstrap clone,
`data sync`, the fetch at the start of `update`, `self-update`,
`capshelf add <url>` (including `--list`), and `capshelf status
--check-upstream`. A URL on the command line is the only thing that makes `add`
networked. `update` does not fetch a data repo that the project's own files can
select.
`apply`, `rm`, `promote`, and a bare `status` never open a connection,
whatever the project holds.
