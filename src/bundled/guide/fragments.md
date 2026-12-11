# Config fragments

Shared fragments merge into project config outputs: `settings/<name>/settings.json` → `.claude/settings.json`; `mcp/<name>/claude.json` → `.mcp.json`; `mcp/<name>/codex.toml` and `codex/config/<name>/config.toml` → `.codex/config.toml`. Outputs preserve unmanaged project-local values; capshelf refuses unmanaged scalar/shape collisions, and also refuses two fragments that set the same key to conflicting scalar values (naming both) rather than silently letting manifest order decide. JSON outputs are read as JSONC (comments tolerated) but rewritten as plain JSON, and TOML is reserialized. Capshelf detects comment loss during preflight; review the named output and get permission before using `--yes`.

With the capshelf-owned clone, edit the generated output that `get-path` prints (`.claude/settings.json`, `.mcp.json`, or `.codex/config.toml`), then `capshelf promote <fragment> -m "message"`. `promote` sends the values that this fragment alone gives, and keeps every value that no fragment gives in the project. A value that several fragments give stops the promote: show the user the named fragments. `promote --pick <path>` adds a project-only value to the fragment. With a data repo path that the user chose (deprecated), edit the canonical source path that `get-path` prints instead. `share` for fragments always lands in project scope (`--to project` is the default). To share an existing MCP server, `capshelf share mcp/<server>` with no flags is the common case: the pick defaults to the item name and capshelf adopts the server from every output that contains it unmanaged (`.mcp.json` and/or `.codex/config.toml`), in one commit. Other cases use:

- `--from <file>` — an explicit fragment source file (for mcp, requires `--target claude|codex`).
- `--pick <path>` (repeatable) — extract unmanaged values straight from the generated output, no separate file needed. **Prefer this when the values already live in `.claude/settings.json`, `.mcp.json`, or `.codex/config.toml`.** Settings/codex-config picks are dot paths (`--pick permissions.allow`) and are always required for those kinds; mcp picks accept bare server names (`--pick github`, only needed when the item name differs from the server name). Picking a value managed by another fragment fails and names the owner; the output file is unchanged — picked values just become managed by the new fragment.
- `--target claude|codex` — restrict an mcp share to one output instead of every matching one.

```bash
capshelf share mcp/github
capshelf share settings/permissions --pick permissions.allow
```

An `mcp` item can carry a Claude source, a Codex source, or both, so `add`,
`show`, `share`, and `status` report its target coverage — see
`capshelf agent-guide target-coverage` before reporting that a server is available.

Codex only loads `.codex/config.toml` in trusted projects; `status` warns non-fatally when the project appears untrusted. For `mcp` items that warning follows locked coverage: it appears only when the locked commit has a Codex source, or when coverage is unknown.
