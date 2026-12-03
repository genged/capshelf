# Plugins

`plugins/<name>` is a whole Claude Code plugin directory. It holds
`.claude-plugin/plugin.json`, and it can hold skills, agents, hooks, MCP
servers, and scripts. It installs into the same folder as a skill:
`.agents/skills/<name>/` with the `.claude/skills/<name>` symlink. Claude
Code loads it as `<name>@skills-dir` in a trusted workspace, and calls its
skills `<name>:<skill>` and its agents `<name>:<agent>`. Codex sees the
skills only. Plugins have the same lifecycle as skills, in project or local
scope.

**A plugin runs commands without your request.** Its hooks run on Claude
Code events, and its MCP servers start with the session. Before a write puts
those commands in reach of Claude Code, capshelf prints a `runs` block and
asks:

```text
  runs      1 hook, with no request from the agent
              SessionStart   bash hooks/setup.sh
            These hooks run in every Claude Code session in this project.
```

It asks at three points: an install, an update that adds a hook or a server,
and a write to project scope (`add plugins/<name>`, `move --to project`,
`share --adopt --to project`). Project scope means the hooks run in every
teammate's session after they trust the workspace. In your session there is
no terminal, so each point refuses with exit 3 and prints the `runs` block.
**Read the `runs` facts to the user, and get their permission, before you
pass `--yes`.** An `unknown: <path> could not be read` line means capshelf
could not read a declaration. It is not proof that the plugin runs nothing.
Show it to the user too. To read the hook scripts, run `capshelf show
plugins/<name>`.

A shelf `update` asks only when an entry is new. A script can change behind
an unchanged hook line, and then `update` does not ask. Before you update a
plugin, show `capshelf status plugins/<name> --diff-view upstream`.

`status` ends a plugin row with `hooks: <n>`, `MCP: <n>`, or `runs: unknown`.
`status --json` adds `runs` and `claudeTrust` to a plugin row. With
`claudeTrust: "untrusted"`, Claude Code does not load the plugin. Tell the
user to open the project in Claude Code and trust it. Capshelf never writes
Claude's trust setting.

The shelf can hold `skills/<name>` and `plugins/<name>` together, but a
project can install only one of them. A bare name that matches both is
ambiguous, so write the kind. A refusal that names the folder owner prints
the switch: `rm` the first, then `add` the second. That switch changes the
name Claude Code uses, so tell the user.

The item name is the `name` in `plugin.json`. Capshelf does not rename a
plugin. `add <url> --as` refuses for a plugin, and an update, promote, or
adopt whose new tree names the plugin differently refuses. The user removes
the old item and adds the new one.

A manifest with a plugin also holds a `shelves` key with a fixed string.
This fence stops capshelf 0.13 from deleting the `plugins` array. Never edit
or remove it by hand. Capshelf removes it when the last plugin goes.
