# AGENTS.md

This file gives coding agents the shared project context that should be true
for every task in this repository. Keep it concise; prefer pointers to the
living docs and source over copying long procedures here.

## Writing Style

- Write technical text with the rules of ASD-STE100 Simplified Technical English. STE is the controlled language that aerospace and defense manufacturers use for maintenance documentation. The rules exist so that a tired reader who is not a native English speaker cannot misread an instruction. They remove the usual signs of AI-generated text as a side effect: long sentences, synonym rotation, hedges, filler, and decorative clauses.
- Write for that tired reader. Each sentence must survive one read.
- Technical prose only, be direct
- When the user asks a question, answer it first before making edits or running implementation commands.
- These rules cover every document you write or edit. They are not only for
  conversation. They apply to `docs/`, `README.md`, release notes, commit
  messages, and this file.
- This file beats the prose of an older document. Many pages under `docs/`
  predate these rules. If a task tells you to follow an existing page, copy its
  structure and its section order. Do not copy its prose habits.
- In release notes and What's New pages, use the simple past for a change that
  the release made: "Added `--merge`". Use the simple present for behavior that
  the software now has: "A conflict writes nothing." Do not use the imperative
  for a change. It reads as an instruction to the reader.
- Before you commit a document, check the prose mechanically: count the words
  in each sentence outside a code fence, and grep for `—`, `;`, and hedge
  words.

## Project

`capshelf` is a Bun/TypeScript CLI for managing shared Coding Agent
configuration across projects. It materializes user-owned skills, settings
fragments, and future MCP config from a Git-backed data repo into consuming
projects.

More info: `docs/architecture.md`, `docs/cli.md`, `docs/testing.md`

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Do not rely on search snippets for broad changes.
- No `any` unless absolutely necessary.
- Inline single-line helpers that have only one call site.
- Check node_modules for external API types; don't guess.
- **No inline imports** (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep instead.
- Use only erasable TypeScript syntax (Node strip-only mode) in code checked by the root config (`packages/*/src`, `packages/*/test`, `packages/coding-agent/examples`): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`, or other constructs needing JS emit. Use explicit fields with constructor assignments.
- Always ask before removing functionality or code that appears intentional.
- Do not turn this file into a formatter or style-guide replacement. Let tests, TypeScript, and the existing code shape enforce routine style.
- Prefer zod schemas and existing helpers over ad hoc parsing or string manipulation for manifests, locks, item refs, paths, and settings JSON.
- Parse external documents into `ConfigValue` at the read site and narrow
  with the predicates in `src/config-values.ts`. A type assertion needs a
  `SAFETY:` comment that names the invariant and the code enforcing it.

## Development Commands

- `bun run typecheck` runs `bun check` for the CLI, the web UI client, and
  the two projects under `tools/`. `bun run` and `bun test` do not
  type-check.
- `bun run build:ui` bundles the web UI client into `src/ui/generated/`.
  `bun install`, `bun run build`, and `bun run test` run it first. A source
  run needs the generated files, because `src/ui/assets.ts` imports them.
- `bun run lint` runs the `bun fmt` format check, then `bun lint --no-script`.
  Both tools are built into Bun. `bun run lint:fix` writes the `bun lint`
  fixes and then formats. `bun run format` formats only. `bun run format
  --check` writes nothing and exits 1 if a file needs formatting.
- `bun lint` reads the Oxlint config, `.oxlintrc.json`. The config enables the
  native correctness category, the anti-slop plugin in
  `tools/oxlint/anti-slop/`, the rules that replaced Biome, and type-aware
  rules such as `typescript/no-floating-promises`. `--no-script` is
  necessary, because without it `bun lint` runs the `lint` script.
  `bun run lint:anti-slop` runs only the `bun lint` part. The CI lint job
  runs the format check and this check. `docs/testing.md` lists the rules
  that are off on purpose.
- `bun run test` runs the unit test suite with four worker processes.
- `make smoke` runs all smoke tests with four worker processes.
- `make smoke-modes`, `make smoke-skills`, `make smoke-settings`, and
  `make smoke-ui` run focused smoke suites.
- `bun run e2e` builds `dist/capshelf` and runs the end-to-end scenarios
  against that compiled file; `make e2e` is the same. `bun run e2e:run`
  requires `CAPSHELF_E2E_BIN` and never builds, so a release lane can point it
  at an extracted archive.
- `make check` runs typecheck, lint, the release-docs freeze check, the
  doc-citation check, the TLA+ models, unit tests, all smoke tests, plus the
  end-to-end suite.
  `make check-doc-citations` runs the last one on its own.
- `bun run check:tla` runs the TLA+ models in `tla/` with TLC. It needs Java
  11 or later. `bun scripts/check-tla.ts --changed main` runs only the models
  that cover the files you changed. When you change a covered file, run them,
  and change the spec in the same commit if the steps it describes change.
- `bun run src/cli.ts <verb> [args]` runs the CLI from source.
- `bun run build` or `make build` compiles `dist/capshelf`.
- `make install` builds and copies the binary to `~/.local/bin/capshelf`

For broad CLI behavior changes, run `bun run typecheck`, `bun run test`, and
the relevant smoke suite at minimum. Run `make check` before treating
cross-command or layout work as done. For a docs-only change, `git diff --check` is usually
enough.

The four test layers, the model layer, what each one proves, and the rules
the end-to-end harness follows are in `docs/testing.md`. Read it before you
add a test under `e2e/` or a model under `tla/`.

## Git

Multiple sessions may be running in this cwd at the same time, each modifying different files.
Git operations that touch unstaged, staged, or untracked files outside your own changes will stomp
on other sessions' work. Follow these rules:

Committing:
- Only commit files YOU changed in THIS session.
- Stage explicit paths (`git add <path1> <path2>`); never `git add -A` / `git add .`.
- Before committing, run `git status` and verify you are only staging your files.

Never run (destroys other agents' work or bypasses checks)

If rebase conflicts occur:
- Resolve conflicts only in files you modified.
- If a conflict is in a file you did not modify, abort and ask the user.
- Never force push.

## Project Specific

- Do not hand-edit `capshelf.lock.json` unless the task is explicitly about
  lockfile fixtures or migration behavior. The lock is tool-managed state.
- Keep the system/data distinction intact. System items are bundled in
  `src/bundled/` and versioned by CLI version; data items live in a data repo
  and are pinned by content hash plus `sourceCommit`.
- The bundled `SKILL.md` is a stub that projects commit. Each change to it
  makes every project commit again, so keep it stable and name no version in
  it. Put agent instructions in `src/bundled/guide/`, which `capshelf
  agent-guide` prints.
- The commands and topic names in the stub are permanent, because old stubs
  stay in projects. If you rename one, keep the old name working. Do not
  change the names in the test that checks them.
- Data repos must be Git repos. `add`, `update`, `apply`, `revert`, and
  `promote` rely on `git log`, `git show`, `git ls-tree`, and clean working
  trees so a lock entry can be restored later.
- Preserve opt-in update safety. A promote from one project must not mutate
  another project; other projects only change when they run `capshelf update`.
- Settings fragments merge into `.claude/settings.json` while preserving
  project-local settings. `promote settings/<name>` commits the fragment's
  canonical source file, `settings/<name>/settings.json`, in the data repo; the
  merged output is a product of that source, never the thing promoted.
- Treat skills managed by `skills.sh`, Claude marketplace plugins, and
  personal Claude skills as external state. Report or warn; do not co-manage.
- Keep command output scriptable. Preserve `--json`, dry-run behavior, and
  documented exit codes when extending commands.
- The web UI (`capshelf ui`) reads through the same functions the CLI runs
  and writes nothing. Add a fact to `status` first, then show it.
- When changing command behavior, update the living docs in `docs/` and the
  relevant tests or smoke scripts in the same change.
- Version-specific release documentation is frozen: `docs/release-notes/*` and
  `docs/whats-new-*` describe a version that has shipped, so once committed
  they must never be edited or deleted, restores included. If the edit is not
  pushed, drop it from the commit that made it; if it is, the release is live
  — cover the change in the next version's documents. `make check` enforces
  this; `./scripts/check-release-docs-frozen.sh --audit` lists past breaches.
  What's New pages before 0.6 predate the policy and are grandfathered.

## Claims and Verification

These rules exist because a design document in this repository asserted four
things about the code that were false, each stated as confidently as the claims
that were true. A reader cannot tell the two apart, so the rules make the
difference visible instead of relying on care.

- **A claim about code carries a citation.** Any statement that the code does X
  — in a spec, a plan, a review, a commit message, or a comment — cites
  `file:line`. Anything uncited is a hypothesis and says so ("expected",
  "probably", "unverified"). This applies hardest to claims that *nothing*
  breaks: "deleting this loses nothing" needs the enumeration that shows it.
- **Published documentation carries no line numbers.** The rule above is for
  documents a reviewer acts on once, which live under `local/` or in Git
  history. `docs/` and `README.md` are read by users who cannot act on a line
  number, and the number is wrong as soon as anyone edits the file above it.
  Sixty-seven such citations landed in `docs/` in one release cycle, and ten
  pointed at a blank line, a closing brace, or an unrelated comment before that
  release shipped. State the behavior there, and put the `file:line` in the
  commit message or the record under `local/`. A bare path is fine: it names a
  thing that keeps its name. `make check` enforces this through
  `./scripts/check-doc-citations.sh`.
- **Verify before you depend on it.** Read the file before asserting what it
  does. A grep hit is evidence a string exists, not evidence of behavior; an
  anchored regex that finds nothing is evidence of nothing at all. When a claim
  decides a design, reproduce it — run the command, read the schema, check the
  flag in the right help text.
- **Verify claims about external tools the same way.** Versions change. Confirm
  a CLI's behavior against the installed binary, not from memory, and quote what
  it printed.
- **State the reversal.** When a verified fact overturns an earlier decision,
  record what changed and why in the document itself. Silent correction hides
  the fact that the reasoning was once wrong, which is the part a later reader
  needs most.

## Review of Design Changes

- **An adversarial review of a design needs code access.** A reviewer working
  only from a written summary produces sound abstract reasoning and misses the
  defects that live in the source. Give the reviewer the repository, or treat
  its findings as hypotheses to be checked here.
- **Check every finding against this repository before accepting it.** A
  reviewer can be wrong about the code too, and a confidently wrong finding
  applied without checking is worse than no review.
- **Preserve disagreement.** Record what was accepted, what was rejected, and
  the evidence for each. Do not manufacture consensus.

## Wide Edits

- **After a wide-ranging edit, run mechanical structure checks**, not just a
  read-through. Count section headers for duplicates, verify every relative link
  resolves, confirm code fences balance, and grep for claims the edit was
  supposed to remove. A careful read misses a duplicated section; a header count
  does not.
- **Prefer a rewrite to many overlapping edits** when a change touches most of a
  document. Sequential edits with overlapping boundaries silently leave stale
  fragments behind.

## User Override

If the user's instructions conflict with any rule in this document,
ask for explicit confirmation before overriding. Only then execute their instructions.
