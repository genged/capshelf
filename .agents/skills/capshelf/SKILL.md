---
name: capshelf
description: Use the capshelf CLI to manage shared skills, Claude Code plugins, Pi extensions, subagents, settings, and MCP configs across multiple projects from a user-owned data repo.
---

# capshelf

This project uses **capshelf** to track shared coding-agent config. This file
is only a pointer. The guide is in the CLI, so it matches the installed
version.

## Start here

1. Run `capshelf agent-guide`. It prints the safety rules and the list of
   topics.
2. Run `capshelf agent-guide workflow` before you add, edit, update, share,
   promote, or remove an item.
3. Run `capshelf agent-guide <topic>` for each other topic that the task needs.

## Rules that always apply

- Do not hand-edit `.capshelf/capshelf.json` or `.capshelf/capshelf.lock.json`.
- Do not pass `--yes`, `--discard-local`, or `--stale-ok` without the user's
  permission. First show the user what the command will change or run.
- Exit code 3 is a refusal. Show it to the user. Do not work around it.

## Troubleshooting

| Failure | Fix |
|---|---|
| `capshelf: command not found` | Ask the user, then run one of the install commands below. |
| `unknown command 'agent-guide'` | The binary is older than this file. Ask the user to upgrade it with `capshelf self-update` or an install command below. Do not run `capshelf update` with the old binary, because it can restore the old skill. |

```bash
brew install genged/tap/capshelf
# Without Homebrew. Installs to ~/.local/bin, which must be on PATH.
curl -fsSL https://raw.githubusercontent.com/genged/capshelf/main/scripts/install.sh | sh
```
