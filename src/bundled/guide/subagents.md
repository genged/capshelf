# Subagents

`capshelf add subagents/<name>` installs every available Claude/Codex target
under one lock. Use `show --target` or `get-path --target`; add never accepts a
partial target. `share subagents/<name> --to project` adopts every matching
unmanaged project runtime file, while `--from` requires `--target`.

Subagents are project-scope only. Do not use `--local` or `keep-local`.
The supported stale overwrite escape hatch is
`promote --stale-ok` with explicit user direction. Review subagents like
privileged runtime policy because they can combine instructions with tools,
models, permissions, MCP servers, and sandbox controls.

A subagent may carry a Claude source, a Codex source, or both — read the
`targets:` block before reporting which runtimes can use it. See
`capshelf agent-guide target-coverage`.
