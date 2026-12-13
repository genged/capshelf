Capshelf 0.16.0 changed `update` so that it fetches the data repo first and
keeps local edits. It moved the agent guide out of the bundled skill and into
the binary. It also added a skill linter, root plugins from a repository URL,
and new facts in `status` and `capshelf ui`. Full examples are in
[What's new in capshelf 0.16](../whats-new-0.16.md).

- Changed `update` to fetch `origin` of the data repo first and to keep local
  edits. An edited item with a newer version asks to merge in a terminal, or
  is held with exit 3.
- Added `update --discard-local` and `update --offline`. `--yes` no longer
  replaces an edit.
- Replaced the bundled `capshelf` skill with a stub of about 1.6 KB. Added
  `capshelf agent-guide [topic]`, which prints the full guide.
- Refreshed an older bundled skill before each write command. The command
  tells the user to commit the change.
- Added `capshelf validate`, a read-only skill linter.
- Added `capshelf add <url> --plugin` for a plugin at the repository root.
  A remote item can now hold a safe link.
- Added a `context/` section to `status` that estimates the always-loaded
  context of each runtime.
- Added skill invocation counts from Claude Code transcripts to `status`.
- Rebuilt `capshelf ui` as a three-pane dashboard with All findings, Jump,
  Rollouts, and Coverage. Cut its Git processes for a first load from 1,233
  to 21 in a measured setup.
- Breaking: `data sync` exits 3 when the project's own files can select the
  data repo. `status --strict` exits 4 for extra files that Git can see.
  Extra positional arguments exit 1.
- Compatibility: no lock, manifest, or data repo change. The lock stays at
  version 5.
- Upgrade: upgrade every teammate before you commit the new stub. The
  `update` command of capshelf 0.15 puts the full skill back.
