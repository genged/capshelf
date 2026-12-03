# Target coverage (mcp and subagents)

`mcp/<name>` and `subagents/<name>` each have two candidate runtime targets, so
an item covers Claude, Codex, or both. `add`, `show`, `share`, and `status`
report which. Read that report before telling the user an MCP server or
subagent is available: `.mcp.json` is Claude Code's project MCP file, so writing
it says nothing about Codex.

`add`, `show`, and `share` print the block whether or not there is a gap:

```text
  targets:
    Claude  written  /abs/path/.claude/agents/claude-only.md
    Codex   absent   no codex source in this item
  Codex reads subagents/claude-only/codex.toml in your data repo.
  Once it is committed there: capshelf update subagents/claude-only
```

`status` is a whole-project overview, so it stays silent on full coverage and
prints one sub-line per item that has a gap:

```text
  ✓   data/mcp/github                         2b7041f66a52  up-to-date
      targets: Claude ✓  Codex ✗ — no codex source at the locked commit
        Codex reads mcp/github/codex.toml; once it is committed there: capshelf update mcp/github
```

- **A gap is a fact, not a fault.** capshelf does not know which harnesses the
  project uses, so a one-target item is a valid install: exit stays 0, there is
  no `⚠` glyph, and `--strict` is unaffected. Report the gap; never route around
  it by editing a generated output or re-running `add`.
- **Closing a gap is a data-repo change, then a per-project update.** Author the
  canonical source the message names, commit it in the data repo, then run
  `capshelf update <item>` in each project that wants it. `update` prints no
  coverage block, so confirm with `capshelf status <item>`.
- **`targets: unknown (<reason>)` is not a gap.** Coverage is read at the locked
  commit, so an unbound data repo or an unreachable commit means capshelf can
  say nothing about coverage. Resolve that first (see `missing_source_commit`
  in `capshelf agent-guide troubleshooting`),
  then re-read; do not report an unknown as a missing target.
- **`show --target <t>` for an absent target exits 3** and prints the same
  guidance. That is the answer to "does this item support Codex?", not a failure
  to work around.
- `settings/<name>` and `codex-config/<name>` have one candidate target each and
  print no block. `add bundles/<name>` reports no per-member coverage — its
  members' gaps appear in `status`.
- `rm` reports every output it reconciled, so a two-target item names both.
- `--json` adds `targetCoverage` to `add`, `show`, `share`, and each `status`
  row: one entry per candidate with `present: true | false | null`, plus
  `coverageState: "unknown"` when null. Filter on `present` instead of reading
  `sources`, which stays present-only.
