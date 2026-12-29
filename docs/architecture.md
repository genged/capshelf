# Architecture

## Problem

Multiple repos accumulate their own `.claude/`, `.agents/`, `.pi/`,
`.mcp.json`, and `.codex/` config. Some is project-specific, some is generic.
There's no clean
way to share it. Whole-directory symlink schemes are fragile, so capshelf keeps
real managed copies per project for copy items and reconciles shared JSON/TOML
fragments into project config outputs.

Requirements:
1. Share skills, plugins, Pi extensions, subagents, settings, and MCPs across repos
   from one or more user-owned **data repos**.
2. Updates can stay local or be pushed up to the data repo.
3. A change to a data repo **must not** disturb in-flight PRs on other projects.
4. Some items are generic, some are project-specific. Both must coexist.
5. The CLI is a generic tool — installed once, usable against any data repo.

## Shape

```
   ┌─────────────────────┐         ┌────────────────────────┐
   │ capshelf binary   │         │ ~/code/work-skills/    │   data repo (git)
   │ (installed once at  │ ──uses─►│   skills/              │
   │  ~/.local/bin/)     │         │   settings/ mcp/ ...   │
   │ + bundled system    │         └────────────────────────┘
   │   items (bootstrap  │
   │   skill, etc.)      │         ┌────────────────────────┐
   └──────────┬──────────┘ ──uses─►│ ~/code/personal-stuff/ │   another data repo
              │                    │   skills/ ...          │
              │                    └────────────────────────┘
              ▼
       ┌──────────┐ ┌──────────┐ ┌──────────┐
       │ proj-A   │ │ proj-B   │ │ proj-C   │
       │ .capshelf│ │ .capshelf│ │ .capshelf│
       │ .agents/ │ │ .agents/ │ │ .agents/ │
       └──────────┘ └──────────┘ └──────────┘
              ▲
              │  share/promote [item]
              └─────────► the data repo this project is bound to
```

Each project binds to **exactly one** data repo, named by the URL in
`dataRepoUpstream`. Capshelf keeps its own clone of it, at a path derived from
that URL, so every project and command on one machine find the same clone.
Portable project intent is recorded in `.capshelf/capshelf.json`; the
machine-specific clone path and clone-local item intent live in
`.capshelf/local.json`, which is ignored by `.capshelf/.gitignore`. The binary is shared by all projects. Each project
pins committed managed items to a content hash + source commit in
`.capshelf/capshelf.lock.json`; clone-local pins live in
`.capshelf/local.lock.json`. Default-mode `.claude/skills/<name>` symlinks
point at the real `.agents/skills/<name>` managed directories; data-repo
updates don't propagate until a project runs `capshelf update`.

## Mental model: declarative reconciler, not an installer

Two camps of tools manage on-disk state from a manifest:

| | imperative installers | declarative reconcilers |
|---|---|---|
| examples | `npm install`, `pnpm install`, `cargo install`, `apt install` | `terraform apply`, `kubectl apply`, `nix-env`, `ansible-playbook` |
| verb shape | "fetch this, put it there" | "converge on-disk state to match the spec" |
| drift | a bug — mutated artifacts get wiped on next run | a first-class state — diffed against the spec, surfaced to the user |
| user edits to outputs | unsupported / discouraged | expected; the loop is edit → reconcile back |

capshelf lives firmly in the second camp. The lock is the spec, `apply` is the
reconciler, `status` is the plan. This is why drift is reported rather than
silently overwritten, why `keep-local` exists, and why the round-trip verb is
`promote` rather than `publish` — you're moving an edited piece of state back
into the source of truth, not shipping a new artifact.

Verbs map to this model:

- **`apply`** — converge project files and generated config outputs to match
  manifest + lock after destructive-change preflight.
- **`add`** — add a new data-repo item to the spec and materialize it; an
  already-installed item is a stable no-op. With no item, `add` opens the
  interactive picker over the shelf; `--json` and `--target` then require an
  item.
- **`status`** — show the diff between desired (lock) and actual project
  files. Read-only.
- **`update`** — bump the spec (lock pointer → data repo HEAD), then apply.
- **`revert`** — discard local edits to one item by reapplying its locked
  content.
- **`share`** — adopt not-yet-shared on-disk content into the data repo, then
  track it in local or project scope. A fragment share can extract an
  unmanaged config value from a generated output with `--pick`. With no
  item, `share` opens the picker over unmanaged config values and untracked
  on-disk items.
- **`move`** — change an already-tracked item's scope between local and
  project metadata without changing data-repo content.
- **`promote`** — flow edits for an already-tracked item the other direction:
  project → data repo, then update the spec. With no item, `promote` opens
  the picker over the tracked items. `--json` and `--stale-ok` then require an
  item.
- **`keep-local`** — explicitly mark an item as intentionally diverged so
  reconciliation tolerates the drift.

Naming `apply` rather than `install` is deliberate: the verb describes
*converging to a spec*, not *fetching a package*. Documentation, `--help`, and
error messages should reinforce this framing.

## The data model

### Two kinds of items, on two axes

An item answers two questions, and they are separate.

**Content source** says where the bytes come from. **Ownership** says who owns
the content and who owns the record.

| population | content source | ownership | promotable? |
|---|---|---|---|
| **system** | `bundled` — the CLI binary | the binary owns both | no — submit a PR to the capshelf repo |
| **data** | `git-tree` — a repository, a commit, and an item root | the data repo owns the content, capshelf owns the record | yes — `share` and `promote` commit to the data repo |
| **remote** | `git-tree`: a clone cache, a commit, and the subpath the URL named | an outside repository owns the content, capshelf owns a gitignored record | no. `share --adopt` vendors it into the shelf first |

The first two populations live in the same lockfile with different entry
schemas (see Lock below), and they differ on both axes at once, so one field
could answer both questions. The third separates them: a remote skill is
git-tree sourced like a data item and unpublishable like a system item.

A remote skill or plugin is pinned by the same committed-tree digest every
other item uses. Its record is `.capshelf/remotes.lock.json`, which is
gitignored. Every row is local scope, and a teammate who clones the project
gets none of them. A file with skill rows only is schema version 1. A file
with a `plugins` row is version 2, which capshelf 0.13 refuses. The project
lock is untouched by a remote row. `share --adopt` is the one exit.

Both values are derived in memory when a lock entry is read
(`src/item-source.ts`). Ownership comes from two facts already on disk: which
document holds the record, and the record's own `source` field. Nothing new is
written, no lock format changes, and identity is untouched.

A code path that asks *where are the bytes* uses `isGitTree(source)`. A path
that asks *may the user publish this* reads the entry. The item root travels in
the content source rather than being derived from the kind and the name, and a
remote skill is its first non-canonical producer: its bytes live at whatever
subpath the URL named.

### Data repo layout

A data repo is any directory matching this layout, with its own git history:

```
~/code/<your-data-repo>/
├── skills/                     copy-whole-dir items
│   └── <name>/
│       ├── SKILL.md
│       └── assets/…
├── plugins/                    whole Claude Code plugin directories
│   └── <name>/
│       ├── .claude-plugin/
│       │   └── plugin.json     required. Its "name" is the item name
│       └── skills/ agents/ hooks/ …
├── pi/
│   └── extensions/             project-local Pi extension copy items
│       └── <name>/
│           ├── index.ts        required entry point
│           └── src/…
├── subagents/
│   └── <name>/
│       ├── claude.md           (→ .claude/agents/<name>.md)
│       └── codex.toml          (→ .codex/agents/<name>.toml)
├── settings/                   mergeable fragments (→ settings.json)
│   └── <name>/
│       └── settings.json
├── mcp/                        mergeable Claude/Codex MCP fragments
│   └── <name>/
│       ├── claude.json         (→ <project>/.mcp.json)
│       └── codex.toml          (→ <project>/.codex/config.toml)
├── codex/
│   ├── config/
│   │   └── <name>/
│   │       └── config.toml     (→ <project>/.codex/config.toml)
│   ├── plugin-definitions/     authored Codex plugin composition
│   └── generated/              committed native Codex plugin projection
├── .claude-plugin/
│   └── marketplace.json        authored Claude marketplace
├── .agents/plugins/
│   └── marketplace.json        generated native Codex marketplace
├── bundles/                    optional named item sets (manifest macros)
│   └── <name>.yml
└── .git/                       required: a data repo MUST be a git repo
```

The bound directory must canonicalize to the Git worktree root; a nested
directory is not a data repo binding. Copy-item trees contain regular files
only. Working-tree ingestion rejects symlinks and special objects, and
commit-based reads accept only blob modes `100644` and `100755`.

Items may carry an optional `.capshelf.yml` metadata sidecar at their
directory root (see Item Metadata below). The CLI discovers installable
items only from `skills/`, `plugins/`, `pi/extensions/`, `subagents/`,
`settings/`, `mcp/`, and
`codex/config/`; `bundles/*.yml` files are catalog data, not items (see
Bundles below). A directory under `plugins/` is an item only when it holds
`.claude-plugin/plugin.json` as a regular file. The manifest `name` must also
equal the directory name, because Claude Code names a plugin from that field.

Multiple data repos can coexist on a single machine. Projects pick one in
their manifest.

### Per-project files

```
<project>/
├── .capshelf/
│   ├── .gitignore            contains local.json, local.lock.json, remotes.lock.json
│   ├── capshelf.json         committed manifest: install mode, items, optional dataRepoUpstream
│   ├── local.json            gitignored binding plus clone-local copy-item intent
│   ├── capshelf.lock.json    committed lock: pinned sha + sourceCommit, tool-managed
│   ├── local.lock.json       gitignored lock for local-only items
│   └── remotes.lock.json     gitignored record of skills and plugins pulled from outside repos
├── .agents/skills/<name>/      default real skill and plugin directories
├── .claude/skills/<name>       default per-skill symlink to .agents/skills/<name>
├── .pi/extensions/<name>/      project-local Pi extension directories
├── .claude/settings.json       Claude settings output, with local values preserved
├── .mcp.json                   Claude shared project MCP output
└── .codex/config.toml          Codex project config output
```

`capshelf init --claude-only` stores real skill directories directly under
`.claude/skills/<name>/` and does not create `.agents` compatibility symlinks.

Machine state lives outside the project. A skill pulled from a repository URL
is read from a clone under
`$XDG_DATA_HOME/capshelf/remote/<host>/<owner…>/<repo>`, beside the `data/`
bootstrap clone and built by the same segment rule. The path is derived from
the recorded upstream on every read and is never stored, so a stale absolute
path can never decide which objects a pin reads.

Manifest:
```json
{
  "installMode": "codex-compatible",
  "dataRepoUpstream": "https://github.com/acme/work-skills",
  "skills":   ["security-review"],
  "plugins":  [],
  "settings": [],
  "mcp":      [],
  "codexConfig": [],
  "piExtensions": [],
  "subagents": []
}
```

Local manifest:
```json
{
  "dataRepo": "~/code/work-skills",
  "skills": [],
  "piExtensions": [],
  "settings": [],
  "mcp": []
}
```

Local scope is available to copy-directory items: skills, plugins, and Pi
extensions.
Subagents are project-scope only.
Fragment kinds preserve project-local values inside generated outputs instead
of using clone-local manifest entries. In Git projects, local-scope copy items
add their install paths to `.git/info/exclude`; non-Git projects skip that step
because local ownership is already recorded in `.capshelf/local.json` and
`.capshelf/local.lock.json`.

`dataRepo` resolution order:
1. `--data <path>` CLI flag (one-shot override, deprecated)
2. `dataRepo` field in `.capshelf/local.json`
3. `$CAPSHELF_HOME` env var (deprecated)
4. the capshelf-owned clone of `dataRepoUpstream`, at
   `$XDG_DATA_HOME/capshelf/data/<host>/<path>`, or
   `$XDG_DATA_HOME/capshelf/data/local/<name>-<hash>` for a `file://` URL.
   A command that needs the data repo clones it there when it is missing.
5. fail with a clear message

`.capshelf/capshelf.json` must not store per-machine absolute paths.
`.capshelf/local.json` is written by `init`, `set-data`, and `data migrate`,
and those commands ensure it appears in `.capshelf/.gitignore`. A clone at the
owned path is the owned clone, whichever entry selected it. A recorded binding
whose clone is gone falls back to the owned clone.

When `dataRepoUpstream` is present, capshelf verifies that the resolved local
clone's `origin` remote normalizes to the same URL before using the data repo.
This check runs for every binding. A changed upstream therefore stops an
initialized machine until `data migrate` gets consent to follow it.

### The capshelf-owned clone

```
 main worktree      fast-forward only, never edited
 .git/capshelf.lock serializes fetch, fast-forward, worktree, and push
 .git/capshelf.lock.break  guards the removal of a stale lock
 detached worktree  under $XDG_DATA_HOME/capshelf/work/, one per publish,
                    removed when the command ends
 propose/<kind>-<name>  local branch, one per proposed item
```

The main worktree stays at the tip of the default branch and clean, so every
read that walks from `HEAD` reads the default branch. No read needs to move to
a remote-tracking ref. A change in the main worktree that no command made
stops every publish.

Publication (`promote`, `share`, `marketplace`) runs the existing commit code
against a detached worktree at the tip of the default branch. In pr mode a new
commit goes on top of `propose/<kind>-<name>` with a plain push. Its parents
are the branch tip and, when the default branch moved, the default branch, so
the pull request diff stays the proposed change. On an open branch its tree is
`git merge-tree` of the default branch and the tip, with the item replaced by
the project's copy, so changes outside the item stay. In direct mode the
commit is pushed to the default branch, and the main worktree fast-forwards to
it.

In pr mode the project lock never pins a proposal commit. The project keeps
the edit as local drift. `src/owned-proposals.ts` records which commits this
project sent: refs `pending` and `pushed` under
`refs/capshelf/proposals/<project-id>/<kind>-<name>/`, and a
`Capshelf-Project:` trailer on each pushed commit. Open and merged come from
the remote, the default branch, and `gh`, read when a command needs them.
`update` replaces an edit without a hold only when the default branch holds it,
or when it is what this project sent and that was merged. The TLA+ model is
`tla/OwnedProposal.tla`.

Remote URL normalization is intentionally git-specific. Supported forms such as
`git@github.com:org/repo.git`, `ssh://git@github.com/org/repo`,
`https://token@github.com/org/repo.git`, `github:org/repo`, and mixed-case
scheme/host URLs all canonicalize to `https://github.com/org/repo`. The scheme
and host are lowercased, credentials and one trailing `.git` are stripped, and
path case is preserved.

### Lock schema (v5)

Each entry is a discriminated union on `source`:

```ts
data:   { source: "data",   sourcePinDigest, sourceCommit, needs, needsSourceCommit, appliedAt, label?, local?, localReason? }
system: { source: "system", sha,             cliVersion,   appliedAt }
```

The lock version describes **every entry in the file**: version 4 has no
legacy data-entry variant, because a union would keep two identity models
alive in every consumer. Version 5 is version 4 plus the `plugins` kind, with
the same entry shapes. Every writer requires version 5. `capshelf lock
migrate` builds a complete version-5 candidate for both locks, or writes
nothing. From version 4 it changes only the version number.

Lock keys are prefixed, for example `data/skills/<name>`,
`data/plugins/<name>`, `data/pi-extensions/<name>`, `data/settings/<name>`, `data/mcp/<name>`,
`data/codex-config/<name>`, `data/subagents/<name>`, or
`system/skills/<name>`. This avoids collisions and makes the source obvious.

- `sourcePinDigest` — the item's identity: sha-256 over its committed tree
  entries, sorted by item-relative name, each contributing `(name, mode,
  blobId)`. Computing it reads no file content, so nothing outside the commit
  can change it. See *Identity is the Git tree* below.
- `sourceCommit` — for data items, the **last-touching commit** in the data
  repo (`git log -1 --format=%H -- <path>`). Fragment items use only canonical
  source files such as `settings/<name>/settings.json`,
  `mcp/<name>/claude.json`, `mcp/<name>/codex.toml`, and
  `codex/config/<name>/config.toml`. Subagents watch both canonical target
  pathspecs so a target deletion is pinned while metadata-only commits remain
  invisible. Lets `apply`/`revert` retrieve historical content via `git show
  <commit>:<path>` even if the data repo's HEAD has moved past the locked
  version.
- `needs` / `needsSourceCommit` — a normalized snapshot of the item's declared
  runtime requirements and the data-repo commit it came from. This provenance
  is independent of the sidecar-blind content pin. Version 2 locks load with
  both fields set to `null` (unknown); only `lock migrate` writes them
  forward.
- `cliVersion` — for system items, the capshelf binary version that last
  changed the pinned content. `update` and `init` keep the entry when the
  content hash is the same. The hash, not this field, decides whether an
  update is available.
  Provenance only, never a retrieval handle: the binary carries one copy of
  the bundled tree, so superseded bundled content is unrecoverable by
  design. `update` re-pins a system item to the running binary's bundle;
  `apply` refuses an entry whose bundled content the binary no longer has.

- `label` — an optional human tag such as `"v3"`. Decoration, not identity:
  nothing reads it back.
- `local` / `localReason` — the `keep-local` marker and its recorded reason.
  `promote` reads them to refuse publishing an intentionally diverged item.

Unrelated changes in the data repo do not bump `sourceCommit` for unaffected
data items. An edit to another item or to a top-level README is such a
change. `lastTouchingCommit` is path-scoped.

### The shelves fence

Capshelf 0.13 parses the manifest with a schema that keeps only the fields it
knows. Its next save drops the rest. A project with a plugin holds a
`plugins` array that 0.13 would delete with no error.

Lock version 5 stops every 0.13 command that reads the lock. One 0.13 writer,
`data upstream`, saves the manifest without a read of the lock. The fence
covers that writer. 0.13 refuses any manifest or local config that holds a
`shelves` key, before the schema strips fields. That key is reserved for
multi-shelf federation. So a manifest with a non-empty `plugins` array also
holds:

```json
"shelves": "plugin items: this project needs a capshelf release that supports plugins"
```

`.capshelf/local.json` holds the same fence when its own `plugins` array is
not empty. The fence and the array are in one file, and one atomic write
saves both. When the last plugin leaves the file, the fence goes with it.
This capshelf accepts the exact fence string only, and only beside a
non-empty `plugins` array. Any other `shelves` value is still refused with
the federation message. A future federation release must accept the fence or
replace it.

0.13 prints a federation message for a plugin project. That reason is wrong,
but its advice, "upgrade capshelf", is correct. `scripts/smoke-older-binary.sh`
runs the 0.13 source against a plugin project and checks that each writer
refuses and leaves the manifest and both locks unchanged.

### Item metadata

Items carry catalog metadata from two sources:

1. An optional `.capshelf.yml` sidecar at the **item directory root** in the
   data repo (`skills/<name>/.capshelf.yml`,
   `pi/extensions/<name>/.capshelf.yml`, `codex/config/<name>/.capshelf.yml`,
   …), for all seven kinds:

   ```yaml
   description: Deep multi-pass security audit of changed files.
   tags: [security, review]
   requires: [settings/permissions-base]
   conflicts-with: [skills/quick-review]
   needs:
     network: [api.example.com]
     env: [EXAMPLE_TOKEN]
     bin: [example-cli]
   ```

   Unknown fields (e.g. a future `targets`) are ignored for forward
   compatibility; malformed metadata warns on stderr and degrades to
   no-metadata — it never blocks reading or installing content.

2. SKILL.md YAML frontmatter (skills only), read for a fallback
   `description`. The merge is per-field with the sidecar winning;
   `tags`/`requires`/`conflicts-with`/`needs` are sidecar-only.

   The sidecar keeps its own `description` field despite the overlap:
   fragment kinds have no frontmatter (one schema covers all kinds), the
   two surfaces have different change costs (frontmatter is delivered and
   hashed, so editing it is content drift; a sidecar edit is drift-free),
   and they address different readers (frontmatter is Claude's runtime
   invocation trigger, the sidecar is catalog copy for shelf browsers).
   Skills with good frontmatter need no sidecar `description` at all.

This metadata feeds `ls` (descriptions, `#tags`, `--tag` filtering),
`show` (relations with install state), `search`, the interactive picker
(row description, tags, and match ranking), and `add` enforcement
(`requires` warns and exits 0; `conflicts-with` refuses symmetrically with
exit 3 and no force flag).

**The sidecar is not item content.** The lock pins what the agent runtime
sees, and the sidecar is never delivered: it is excluded from every hashing
path and from materialization, so a tag or description edit never flashes a
content update across consuming projects. Declared `needs` are the exception
to live-only catalog metadata: the selected declaration is lock-pinned, and
`status` reports requirements freshness separately from content state. A
needs-only `update` changes the lock without rewriting installed bytes. The
deliberate asymmetry: a
description edit in SKILL.md frontmatter *does* bump the sha, because
frontmatter ships to Claude and genuinely changes runtime behavior — hashed
iff delivered. `promote` and `share` cache and restore the data-repo sidecar
around their directory replaces so promoting content never deletes upstream
metadata.

`sourceCommit` is sidecar-blind too: copy-item pins are computed by
`lastTouchingContentCommit` (`git log -1` with a
`:(exclude)<item>/.capshelf.yml` pathspec, falling back to the unfiltered
commit for sidecar-only histories), so ordinary catalog-only data-repo
changes leave `update` a true no-op. A changed `needs` declaration refreshes
`needs` and `needsSourceCommit` without moving this content pin. Fragment
items are immune by construction: their `sourceCommit` is computed from
canonical source paths only. `ls`/`show`/`search` read metadata from the
data repo **working tree** — a catalog view of the shelf as it is now, not a
pinned view per `sourceCommit`.

### Declared needs

Every item kind may declare normalized `network`, `env`, and `bin` needs in
its sidecar. `add`, bundle expansion, `update`, `share`, and `promote` capture
the committed declaration in the selected lock; `apply`, `revert`, `move`,
and `keep-local` preserve it.

Capshelf displays declarations and reports their lock freshness, but does not
probe the host, inspect an external runtime's configuration, enforce access,
or satisfy requirements. Runtime policy and environment state remain owned by
the runtime in which the item executes.

### Bundles

A bundle is a **manifest macro, not a versioning unit**: `capshelf add
bundles/<name>` expands a named set into the project manifest, and after
expansion every member is locked independently — exactly as if it had been
added one `capshelf add` at a time.

```yaml
# bundles/go-backend.yml
description: Everything a Go backend service needs.
tags: [go, backend]
includes:
  skills:   [security-review, go-test-writer]
  settings: [permissions-base, permissions-go]
  mcp:      [github, postgres-local]
```

Properties of the implemented model:

- **Traceless.** A bundle has no lock entry, no sha, no project-side state.
  `status`, `update`, `rm`, and `promote` see only items; the bundle name is
  echoed only in `add` output (human and `--json`) for the agent's commit
  message. The bundle file itself is never hashed, pinned, or materialized —
  it is read fresh from the data repo working tree (and may be uncommitted),
  while member items still go through the standard clean-path checks.
- **All-or-nothing preflight.** Every deterministic refusal — missing
  members, symmetric `conflicts-with` (vs installed items and vs sibling
  members), cross-scope ownership, untracked targets, dirty data-repo paths,
  and fragment unmanaged collisions (via a dry-run merge plan against the
  full post-bundle fragment set) — is caught read-only before any write. A
  failure yields a per-member report, zero writes, exit 3. Manifest and lock
  are persisted after each member during install, so the one failure
  preflight cannot rule out (mid-install I/O) leaves a consistent prefix
  that a re-run converges past.
- **Skip already-installed members.** Re-running either bundle or standalone
  add never re-applies or pin-bumps installed items. Re-run is both the
  recovery path and the upgrade path after the team grows the bundle.
- **Flat composition.** Bundles cannot include bundles; `show
  bundles/<name>` always displays the complete literal member list with
  per-member availability and install state.
- **Discovery.** `ls` appends a `bundles/` section, `search` ranks bundles
  alongside items (member refs score as content), and all bundle JSON
  surfaces are append-only sibling keys. The picker lists bundles in a
  leading tab, always markable, and a picked bundle expands through the same
  all-or-nothing path as `add bundles/<name>`.

## Identity is the Git tree

Every consumer of a data lock entry depends on one claim: the identity it
records is what the commit it names holds. Before version 4 nothing verified
that where entries were written — identity came from the data repo's *working
tree* and the commit from `git log -1`, with a clean `git status` treated as
proof the two agreed. Git's cleanliness is not byte equality, so a clean
filter, an index bit, or a sparse checkout produced a lock that reported
`up-to-date` forever and that no later command could apply.

Version 4 removes the second input set instead of policing it:

```
sourcePinDigest = sha256 over sorted (name, mode, blobId)     from one ls-tree
```

- `add` materializes from the commit's blobs, exactly as `apply` does. The
  asymmetry that made the original defect invisible from inside a project is
  gone: both routes read the same objects.
- Mode is inside identity, where it used to sit outside. An executable-bit flip
  is a real content change, and `ls-tree` already carries the mode.
- Hash width is inferred from the object names `ls-tree` returns — 40 hex for
  SHA-1, 64 for SHA-256 — so a SHA-256 repository needs no configuration.
- The working tree is an identity input in exactly one command, `promote`,
  which is the only place a human can act on the answer. There it is proved:
  the project snapshot `A` is compared against the tree the commit produced
  (`B`) *inside the transaction*, so a `pre-commit` hook or a clean filter that
  rewrote the content between the copy and the commit unwinds the promotion
  rather than publishing bytes the project never held.
- Before that commit, every data-repo commit transaction asks Git which
  written files `git add` will skip. The query is `git ls-files --others
  --ignored --exclude-standard` over the owned roots. `git add -- <directory>`
  skips an ignored file and exits 0. Without this check, the commit would
  hold fewer files than the selection, and only the proof above would see it.
  Git computes the set with its own rules, so capshelf parses no ignore
  pattern. A match refuses with exit 3 and names the rule. The proof stays as
  the backstop for causes that the check cannot see.
- A managed path that declares an external filter driver is refused at pin
  time, in every clone. Git stores a placeholder for such a path, so faithful
  delivery would deliver the placeholder.

One porcelain blind spot remains on the publishing side. A path that carries
the `--assume-unchanged` or `--skip-worktree` index bit produces empty
`git status` output, so a cleanliness check alone treats a hidden data-repo
edit as no change. The interactive promote picker reads those bits and
disables the affected item with `git is not watching <paths>`. The named
`promote` command runs the same check before it writes. It refuses with the
same message and leaves the hidden file unchanged.

### Git execution profiles

Every Git call names one execution profile, because a repository path is not a
complete safety policy:

| profile | binding | policy |
|---|---|---|
| `source-read` | `-C <dataRepo>` | replacement refs disabled; repository-selecting environment stripped |
| `source-write` | `-C <dataRepo>` | fixed binding; index and hook policy owned by the caller's transaction |
| `project-policy` | `-C <project>` | fixed binding; project ignore and tracking configuration retained |
| `repository-free` | explicit cwd | repository-selecting environment stripped; transport configuration retained |
| `isolated-diff` | disposable directory | neutral attributes and line endings; no external diff or textconv |
| `isolated-merge` | disposable repository | neutral config, hooks, attributes, and environment |

There is no default and no fallback to the process working directory: a
nullable repository argument meant both "no repository needed" and "use the
current directory's repository", which once let `status --diff` render under
the user's own `core.autocrlf` and report nothing for the very difference
being investigated.

Git 2.40.0 is a runtime dependency, because filter attributes are read from the
pinned commit with `check-attr --source`. The query is additionally bound to a
throwaway bare repository that reaches the real objects through
`objects/info/alternates`, because `$GIT_DIR/info/attributes` still outranks a
commit's own `.gitattributes` and would otherwise let a machine-local file
decide whether a pin is portable.

### A read-only command runs no user program

`status`, `ls`, `show`, `search`, and `get-path` execute no program the
repository names: no `diff.external`, no textconv driver, no clean filter, no
hook, no `core.fsmonitor` program. Every data-repo read passes
`-c core.fsmonitor=false`, which overrides the value in the repository's
configuration. Beyond the plain objection to a look-only command running configured
code, such a program decides what a diff *says*, so its answer can disagree
with the bytes — the same failure as the `core.autocrlf` case above, by a
different route.

That rules out asking Git for a working-tree diff at all. Git converts the
working-tree file before comparing it, so a `filter` attribute always applies,
and no per-invocation flag disables a driver whose name is unknown. Both sides
are read as bytes instead — the commit through `cat-file`, which applies no
filter, and the working tree from the filesystem — and compared under
`isolated-diff`.

### Project Git never defines managed content

The consuming project may be a plain directory, and managed paths may be
untracked, gitignored, or deliberately excluded. Project Git therefore may not
decide an item's identity, whether an install has drifted, or which bytes a
write reconciles to. Those are filesystem work over the pinned path set.

It keeps four jobs, all of them about what the *author* can see and publish:
refusing a `--local` install that would shadow a tracked file, writing
`.git/info/exclude`, classifying **unpinned** extras inside a project-scope
item with the complete ignore stack, and gating `promote` on a file the project
ignores.

## Reconciliation

### Apply strategies

| kind | strategy | output |
|---|---|---|
| skills | copy whole directory | default: `.agents/skills/<name>/` plus `.claude/skills/<name>` symlink; `--claude-only`: `.claude/skills/<name>/` |
| plugins | copy whole directory, with a required `.claude-plugin/plugin.json` | the same folder as a skill of that name |
| pi-extensions | copy whole directory | `.pi/extensions/<name>/`; requires `index.ts`, no aliases or settings edits |
| subagents | copy every present canonical target file | `.claude/agents/<name>.md` and/or `.codex/agents/<name>.toml` |
| settings | merge `settings/<name>/settings.json` fragments in manifest order | `.claude/settings.json` |
| mcp | merge `mcp/<name>/claude.json` and/or `mcp/<name>/codex.toml` fragments | `.mcp.json` and/or `.codex/config.toml` |
| codex-config | merge `codex/config/<name>/config.toml` fragments | `.codex/config.toml` |

Claude and Codex are the same model with different output paths. One project
manifest can mix them, and one `apply` keeps both toolchains in sync. An `mcp`
or `subagents` item may carry one of its two candidate sources or both, so
`add`, `show`, and `status` report its **target coverage** — every candidate
runtime target, marked present or absent, with the output path it feeds — read
at the commit the project pinned, never at the data repo's working tree.

Skills and plugins share one install folder per name. The shelf can hold
`skills/<name>` and `plugins/<name>` together, so a project can switch from
one to the other on its own schedule. A project can install only one of them.
A write that creates, replaces, or deletes that folder first checks every
owner of it. The owners are both locks, the remote rows, skills.sh, and an
unmanaged folder. It compares folders, with case and Unicode folding, not lock
keys. Claude Code loads a plugin folder as `<name>@skills-dir` in a trusted
workspace, and Codex sees its skills only.

Apply, revert, update, and `init` write managed files into a replacement
copy-item tree in a temporary sibling directory. The old folder then moves
aside. Ignored local state (row 4 below) moves from the old folder into the
replacement with renames, so capshelf never reads its bytes. A whole folder
moves with one rename when nothing in it is managed, Git-visible, or mounted.
A read-only folder of ignored state stays in place, like a mount point. Linux
refuses a rename that gives a read-only folder a new parent, and the Go module
cache, for example, makes its folders read-only.
The replacement then moves into place, and capshelf checks the managed bytes
and modes and the type of each kept path. The previous installation remains
available as a backup through alias creation. A read, write, chmod,
publication, or alias failure moves the kept entries back first, then restores
the old folder.

A mount point inside an installed item stays in place. A container can attach
a volume on a folder in an item, for example a skill's `node_modules`. A rename
of the item folder would move the volume with it. Then the delete of the old
copy would empty the volume. So when an item holds a mount point, the swap
keeps each folder that holds a mount and moves the other entries one at a time.
Capshelf does not move, copy, or delete files on the volume. A failure part way
moves the old entries back. These cases refuse before the first write:

- A managed path on a mount point, or one that replaces a folder that holds a
  mount point.
- A path on a mount point that the write must delete, because Git can see it
  or the previous version managed it.
- An item folder that is itself a mount point.

`rm`, adopt, and `init` keep a mounted volume too. They delete everything else
in the item folder and report each kept mount point. `add` treats a folder that
holds only mounted volumes as an empty target. Capshelf does not delete a
temporary folder that holds a mount point. It reports the mount point instead.

A delete of a tree first gives the owner write access to each folder in it, so
a read-only tree can be deleted. After the swap, a failure to delete the
temporary folder is a warning and not an error, because the new files are in
place and the lock is written.

Pi extensions are loaded by Pi only after project trust. Project and
clone-local Capshelf scope both materialize to the same Pi project path;
Capshelf scope controls intent and lock ownership, not Pi runtime scope.
Capshelf does not sandbox their arbitrary TypeScript execution, install
`package.json` dependencies, edit `.pi/settings.json`, or signal a running Pi
process. Review source before adding or promoting an extension, then run
`/reload` or restart Pi after materialization.

### Merge rules

Deterministic, boring:

| shape | strategy |
|---|---|
| objects/tables | recursive merge |
| arrays | concat in manifest order with deterministic dedupe |
| scalars | identical across fragments merges; a genuine conflict is refused |

The existing generated output is the local base. On `add`, `apply`, `update`,
`rm`, and `revert`, capshelf removes the old managed contribution, keeps local
values that were not contributed by the old fragment set, then merges the newly
locked managed contribution on top. It refuses unmanaged scalar or shape
collisions instead of overwriting project-local values, and refuses two
fragments that set the same key to conflicting scalar values instead of
resolving them silently by manifest order.

An array in the output has one order. The local elements come first, in their
local order and with their duplicates. The managed elements come after them,
in manifest order and without duplicates. A local element that is equal to a
managed element is not kept twice. So a second `apply` with an unchanged lock
writes nothing.

The output does not record who wrote a value. A local value that is equal to a
managed value at the same path cannot be told apart from it. Removal of the
managed contribution removes both. For example, a project with a local
`"y": 1` adds a fragment that also sets `"y": 1`. After `rm` of that fragment,
`y` is gone. A local value that is different from every managed value survives.
Removal also prunes an object or array that it makes empty.

`tests/fragment-merge-properties.test.ts` checks these rules on generated
outputs and fragment sets:

- A second `apply` with an unchanged lock writes nothing.
- The output holds every local value and every managed value, and no other
  value.
- `rm` after `add` keeps exactly the local values that no fragment also sets.
- Fragment order changes only the order of array elements.

Multi-target reconciliation separates planning from publication: every
fragment target must pass collision and current-output checks before the first
write. Publication retains the old text for rollback, and lock state advances
only after all target writes succeed. Configuration maps use own data
properties throughout merge and serialization so valid keys such as
`__proto__` and `constructor` are not lost or mistaken for inherited values.

### Read reuse within one command

A command used to read the same Git object once per row that needed it. It now
reuses reads, under a boundary narrow enough that reuse can never change an
answer. Four rules hold it:

- **One memo per invocation.** `status`, `apply`, `update`, and `add` each
  create one and share it across planning, consent revalidation, and
  execution. A later command starts an empty one, so no command answers from
  the previous command's view of the repository.
- **Immutable reads only.** A read enters the memo only when a full SHA-1 or
  SHA-256 object name identifies it. The key carries the repository and the
  arguments as well, so two repositories and two pathspecs never share an
  entry. Anything named by a ref, a branch, or a path is not eligible.
- **Failures are never reused.** A failed read leaves nothing behind, so the
  next caller asks Git again. An object deleted between two commands is
  therefore still refused by the second one.
- **Anything that must see current state stays outside.** Repository
  cleanliness, the current bytes of a generated output during planning and
  again before the first write, and installed bytes before a copy transaction
  commits are all read live, every time.

`update` reads data-repo `HEAD` once at the start of each preflight pass. Every
item in that pass selects its commit with a walk from that commit id, not from
the live `HEAD`. The history from a fixed commit cannot change, so the memo
keeps the answer of that walk. The next pass reads `HEAD` again, so a commit
made while the consent prompt is open still changes the revalidation plan.

One history walk selects the commit of every item. `log --name-only` over the
paths of all items lists each commit that changes one of them, newest first.
The first commit that changes a path of an item is the commit that item's own
`log -1` selects. `status` reads `HEAD` once for this walk, and `update` uses
the `HEAD` of its pass. The walk is used only when no merge lies between `HEAD` and
the oldest commit it reads. At a merge, `log` follows one parent, and the path
set can change which parent. An item with no commit makes the walk read the
whole history, so then the whole history must have no merge. An item
with one path is also left out, because `log.follow` applies to one path. In
those cases, and when the walk fails, each item runs its own `log -1`. The walk
lists gitlink changes even when a submodule `ignore` setting hides them. If
the walk shows a commit with no listed path, no answer of the walk is used.
The walk stops when every item has its commit, so a long, active history costs
no more than the separate walks.

Items that share a data-repo commit share its reads. Before the item loop,
`status`, `apply`, and `update` register each commit that two or more items
use, with the paths of those items. One `ls-tree` over those paths then answers
the tree read of each item at that commit. One `check-attr` over their files
answers each attribute query. The answer for one path does not depend on the
other paths in the query. Only item paths are read, never a whole commit, so
the cost follows the items and not the size of the repository. `update` reads
every item at the one `HEAD` of its pass, so all its items share that commit.
A pin is the last commit that touched its item, so pins are often different
commits. An item at a commit of its own keeps its own reads. The command also
reads the blobs of all items in one `cat-file` process. A blob id names its
bytes, so that answer cannot change. The memo keeps those bytes until the
command ends, so it keeps no blob larger than 1 MiB. A larger blob, such as an
image in a skill, is read again when a command needs it twice. The prefetch
reads the blob sizes first and leaves out the large blobs. It reads nothing
when the small ones come to more than 32 MiB. A failed batch read is not kept, and each
item then asks Git with its own arguments and gets its own error. Remote clones
are never registered.

`status --diff` renders its diffs in a second pass with a memo of its own. It
registers the pinned commits of the rows and reads the bytes of every row with
one `cat-file`, not one `git show` per file. Bytes that a row reads itself are
not kept, because each row is read once. `git show <commit>:<path>` prints
a blob raw, with no textconv driver and no smudge filter, so the bytes are the
same.

`ls` hashes the working-tree files of each copy item. It lists the files of
all items with one `ls-files`, and each item takes the files under its own
path. If that call fails, each item lists its own files as before.

The status report adds narrower reuse of its own. It merges each shared
fragment output once per report rather than once per item. It runs one
`git status` of the data repo per report and answers the dirty check of each
row from it. It reads the committed sidecars of all rows with one listing at
the observed `HEAD`. A failed repository observation leaves its slot empty, so
later rows retry it.

### The object model

Git visibility is the line between drift and local state. Every call site that
walks a managed directory classifies what it finds against these five rows;
the same table is repeated in `src/master.ts` next to the sidecar invariant.

| # | Population | Policy |
|---|---|---|
| 1 | Item content in the data-repo working tree | Regular files only, Git modes. Symlinks refused — trust boundary |
| 2 | Item content at a commit | Regular blobs only, sidecar filtered. For a remote item, a link inside the item first becomes its target blob from the same commit. All other links are refused |
| 3 | Git-visible content inside an installed directory that is not managed | Drift. Reconciled away under consent as `extra_local_path`; Git modes apply, so `executable_mode` is a real change. `status` lists these paths, and they fail `status --strict` |
| 4 | Ignored local state under an installed directory | Carried across as-is by rename: real `stat` modes, symlinks preserved by target, never read, hashed, or published. Non-recreatable objects (fifo, socket, device) refused on write, listed on remove |
| 5 | `.capshelf.yml` | Excluded from hashing and materialization everywhere; for reconciliation, treated as row 4 regardless of Git visibility |

One rule decides whether Git can see an installed path, so row 3 and row 4
are the same for `status`, the consent preflight, and the check after a write:

| Destination | Rule |
| --- | --- |
| Project scope in a Git work tree | Project Git, with the full ignore stack |
| Local scope in a Git work tree | Project Git without the `.git/info/exclude` lines that capshelf wrote for the item |
| Outside Git | The item's own `.gitignore` files |

A write also applies the `.gitignore` files it is about to install. A visible
symlink is a row-3 path, not an error.

Rows 1 and 2 are the trust boundary: item content crossing into or out of the
data repo is Git's object model, and nothing below may widen it. Row 4 never
crosses that boundary — an ignored `node_modules/.bin/*` symlink or an
owner-only `.env.local` came from the user's filesystem and goes back to the
same path, so capshelf never dereferences, hashes, or publishes it, and Git's
two-mode model does not apply to it.

### Destructive reconciliation boundary

The lock defines reproducible managed state, but installed trees and generated
outputs may also contain unique local state. Before `add`, `apply`, `update`,
`rm`, `revert`, or Codex marketplace sync overwrites that state, a shared
planner completes the full read-only operation, emits deterministic typed
change records, asks once, and revalidates the reviewed snapshot before the
first write. JSON and non-TTY invocations require `--yes`; dry runs report the
same plan without prompting. `--yes` authorizes only enumerated loss and never
bypasses hard path, source, collision, or transaction checks.

Copy-item reconciliation carries forward ignored local-only files that do not
collide with selected managed paths. The snapshot records only the type of
such a file, so a program that writes it during the command does not fail the
revalidation. A failed revalidation names up to five changed paths. Removal
inventories the complete physical tree, including ignored files, except the
files on a mounted volume, which removal keeps. Fragment planning preserves unmanaged values and
separately identifies managed contribution drift and JSONC/TOML comment loss.
Missing managed content is reproducible and safe to recreate.

## Interactive selection

`init`, `add`, `share`, and `promote` open a full-screen picker when they
get no item. The picker code splits a pure core from the terminal shell:
`src/pick-core.ts` holds the row model, filtering, and ranking, and
`src/pick.ts` owns the terminal. Frames draw on stderr, so stdout stays
reserved for `--json` and command output. A run without a usable terminal
(no TTY, or an unset, empty, or `dumb` `TERM`) never opens the prompt.

Each verb builds its own rows. `src/pick-catalog.ts` reads the shelf for
`init` and `add`. `src/share-catalog.ts` and `src/share-scan.ts` collect
unmanaged config values and untracked on-disk items for `share`.
`src/promote-catalog.ts` derives promotability for the tracked items.

Matching is fzf's FuzzyMatchV1 (`src/fuzzy.ts`), ported from the published
description in `src/algo/algo.go` of junegunn/fzf, and keeps that
algorithm's scoring: a match at the start of a word scores higher,
consecutive characters beat scattered ones, a wide gap cancels the
word-start bonus, and equal scores prefer the shorter ref. Each field is
scored on its own and then weighted, and a term takes the best weighted
field it hits. The fields are deliberately not joined into one string: fzf
scores a match after a space above one after a delimiter, so every word of
a description would outrank the item name, which follows the `/` in its
ref. The picker is deliberately not `search`: `search` is a scriptable
command whose results a user cites and reruns, while the picker is a live
filter that one more keystroke corrects. The `All` tab's kind headings
disappear once a query ranks the list, because a heading between two
results would put the best match in the middle.

Every flow follows the same order: read, prompt, then re-read and revalidate
before acting, because the picker holds the terminal for an unbounded time.
Each marked row then runs the same code path as the named command,
best-effort per row. A failed row reports its retry command, and the other
rows' writes stand. Key bindings and per-verb behavior are in
[`docs/cli.md`](cli.md) under The picker.

## Publication and parallel-PR safety

Three rules together guarantee that an edit in one project never disturbs
another:

1. **Per-project materialization.** Project A's real managed files are frozen
   at the sha in its lock. Default-mode `.claude/skills/<name>` symlinks are
   only local compatibility surfaces for those same files.
2. **Data-repo writes only touch the calling project's metadata.** When A
   promotes, only A's lock bumps to the new `sourceCommit`; when A shares,
   only A records the new item.
3. **`update` is opt-in per-project.** Other projects remain pinned to their
   old sha; their `status` reports "update available" but files don't change.

For a recorded binding, two commands fetch the data repo's `origin`:
`data sync` and `update`. Their only branch change is a safe fast-forward.
Without `--data`, they fetch only a data repo that the project's own files
cannot select, because `git fetch` can run a program that the repository's
config names. The owned clone is made by capshelf from a URL, so no project
file selects its config, and the fetch rules in
[`docs/cli.md`](cli.md) under The capshelf-owned clone apply. A dry run and `--offline` do not
fetch. A failed fetch prints a warning, and `update` continues from the local
clone. In the other direction, a stale promote is a conflict (exit 3): `promote`
refuses to overwrite data-repo content newer than the calling project's
lock, and uncommitted data-repo edits under the item's path always block.
The reconciliation options are in [`docs/cli.md`](cli.md) under
Stale-promote protection.

The merge engine reconstructs raw-byte trees and executable modes for the
locked base, installed local snapshot, and current upstream commit, then
runs standard Git merge behavior in a disposable synthetic repository that
inherits no system or global Git configuration, templates, hooks, filters,
merge drivers, fsmonitor, or signing commands. Before writing, update
revalidates data-repo HEAD and cleanliness, the upstream pin and needs, the
selected lock entry, and the installed snapshot and sidecar. A lock-save
failure restores the installed copy. Other projects remain unchanged.

### Two commit operations, one hook policy

Capshelf publishes to the data repo in exactly two shapes, and both run the
repository's normal commit hooks:

| operation | used by | owns | restores on failure |
|---|---|---|---|
| generated commit | share and promote of copy items and subagents, marketplace | the files it wrote | `HEAD`, those files, the index |
| existing-worktree commit | fragment promote | nothing | `HEAD` and the index only |

With the owned clone, both run in the detached publish worktree. A fragment
promote there commits the source that `promote` derived from the project's
output file, or an edit carried over from the main worktree.

The difference is who authored the content. A generated commit builds a tree
from the project, so restoring its files on failure restores what capshelf
itself put there. A fragment promote commits the user's own edit where they
made it, so restoring the file would throw their work away — the index is put
back, the working tree is not.

An interactive selection is N of these operations run in sequence, each
committing independently. A failed row is reported with its retry command,
and the earlier commits stand.

A hook is trusted user code, but it does not get to change what is published
silently: wherever a validated candidate exists, the committed tree is compared
against it, and a rewrite unwinds the operation.

See `docs/team-workflow.md` for the team loop built on these guarantees.

## Local overrides

1. **Project-local settings values** — values already present in
   `.claude/settings.json` and not contributed by a locked settings fragment
   are preserved when a fragment is added, applied, removed, or updated.
2. **Local-only files in managed copy trees** — ignored regular files are
   preserved across reconciliation when they do not collide with selected
   managed paths. Visible extras that replacement would remove require
   consent; `rm` inventories both visible and ignored extras. Separate
   unlocked item directories remain outside Capshelf ownership and can later
   be adopted with `share`.

## Coexistence with peer tools

`skills.sh` can manage read-only third-party skills and records them in
`<project>/skills-lock.json`. capshelf reads that file only to avoid
co-managing the same path, and follows `.claude/skills/<name>` symlinks to
the real managed directory when a skill is capshelf-owned.

| population | source of truth | editability | tracked by |
|---|---|---|---|
| user-owned | data repo | share + edit + promote | `.capshelf/capshelf.lock.json` or `.capshelf/local.lock.json` |
| 3rd-party | github via skills.sh | read-only | `skills-lock.json` |
| Claude plugins | Claude plugin marketplaces/settings | read-only | Claude `enabledPlugins` settings |
| project-only | this project | edit freely | nothing |

A plugin that capshelf installs as a `plugins/<name>` item is in the first
row, not the third. Its record is a capshelf lock, and no other tool owns it.
Claude Code loads it from the skill folder with no `enabledPlugins` entry.
The external Claude plugin rows print as `claude-plugins/<id>`, so they do not
look like a `plugins/<name>` item.

Everything outside the first row is external state: capshelf reports or
warns, refuses to co-manage the paths, and never mutates the other tool's
files or caches. Personal Claude skills under `~/.claude/skills/<name>` can
shadow a project-managed skill at runtime; capshelf treats that as a
warning, not a filesystem conflict. The command surface — which verbs
refuse, which `status` groups appear, and the user-level skill inventory —
is in [`docs/cli.md`](cli.md) under Coexisting with other tools.

Claude Code session transcripts are also external state. `status` reads them
to count skill invocations (`src/skill-invocations.ts`) and never edits them.
It saves what it found in its own cache under `$XDG_CACHE_HOME/capshelf`.
The web UI uses the same reader in memory mode, so it writes nothing. See
[`docs/security.md`](security.md) under Skill invocation counts.

## Plugin marketplaces

Marketplace definitions are data-repo catalog state, not Capshelf items.
They never appear in a project manifest or lock and are never materialized
into a consuming project. Claude composition is authored directly in the
official `.claude-plugin/marketplace.json`. Codex composition is authored in
`codex/plugin-definitions/` and projected into a committed native catalog,
so the data repo can be registered directly with
`codex plugin marketplace add <data-repo>`.

Generated plugin versions are logical hashes: JSON object keys are sorted
recursively, array order is preserved, and tracked files use Git executable
intent, so unrelated commits, host chmod drift, and object-key ordering do
not rotate cachebusters. Canonical skill identity is independent of plugin
identity, and a dangling plugin reference blocks every marketplace
operation. The command surface, entry rules, packaging, and containment
checks are in [`docs/marketplaces.md`](marketplaces.md).

## The web UI

`capshelf ui` is a second reader over the same functions the CLI runs, not a
second implementation. The command starts a `Bun.serve` server on 127.0.0.1
(`src/ui/server.ts`) and answers GET requests from `src/ui/api.ts`:

| route | reads | CLI equivalent |
|---|---|---|
| `/api/overview` | the project registry | none |
| `/api/project/status` | `buildStatusReport` (`src/status-report.ts`) | `status --json` |
| `/api/project/diff` | `buildStatusDiff` (`src/status-diff.ts`) | `status --diff` |
| `/api/shelf` | `listMasterItems`, `listBundles`, the locks of every bound project | `ls`, `show` |
| `/api/shelf/item` | `findMasterItemByRef`, the item's files | `show` |

`/api/shelf/item` gives HTTP 400 with an `exitCode` for an invalid item ref.

`status` and the dashboard call one function for the rows, so a row in the
browser is the row `status --json` prints. Each status response carries a
`snapshot` id. A diff request names it, and the server builds the comparison
from the rows of that read. Two reads of one project can overlap, so the
read that finished last is not always the read on screen. The server adds display labels
(`src/ui/shared/state-label.ts`) and the commands a state can be resolved
with (`src/status-actions.ts`). It computes no new fact and writes no file.
The client groups a project's rows by state and names their kind with
`src/ui/shared/kind-label.ts`. That file repeats the order of `ITEM_KINDS`
in `src/master.ts`, because the browser bundle cannot import that module. A
unit test holds the two lists equal. External state travels in the same
status response. skills.sh skills, Claude plugins, and user-level skills
become read-only rows in the project view.

Some views combine responses the client already has. They are pure
functions in `src/ui/shared/view-model.ts`, each with a unit test. All
findings (`#/findings`) and This machine (`#/machine`) read the project
statuses already loaded, so neither has an API route. Rollouts and Coverage
in the shelf view join the shelf's per-project usage with each project's
status row. The status row decides the state, because the usage only says
whether a pin names the item's latest shelf commit. Route shapes live in
`src/ui/shared/route.ts`, apart from the Preact hook, so tests import them
without the DOM types.

The dashboard gives each refresh a new id and sends it with the overview
request and every status request. Requests with one id share one observation
of each data repo (`RepoReads` in `src/repo-reads.ts`). The observation holds
`HEAD`, the changed paths, the binding, and which commits and blobs are
readable. So all projects of one refresh describe the same shelf state. A
project with the same pins as another and a clean install adds no Git process.
Other pins, or extra or edited installed files, can add some. The next refresh
observes everything again. Each project's own files are read for each status
request.

The server also keeps answers that cannot change between refreshes
(`GitReadCache` in the same file):

- Tree listings and filter attributes are kept by full commit id.
- The last commit of each item is kept for one `HEAD`. It is dropped when the
  shallow boundary or the grafts file changes.
- The presence of a commit and the content of a blob are never kept, because
  `git gc` and disk damage can change them.

The server builds every report on one thread. Reports that run together all
finish late. So the client reads the project on screen alone first, and then
the others. The overview request starts the shared Git reads, so they run
beside each other before the reports need them.

When `capshelf ui` starts, it also reads the projects once while the browser
opens. This fills the kept answers and the parsed transcripts. It keeps no
status, so each request still makes its own observation. It stops before the
next project when a page makes its first request.

The last commit of each item comes from one `git log` walk. Git gets only the
top folders of the items, because hundreds of pathspecs make the walk slow.
capshelf applies the paths and the exclusions of each item to the listed
files.

`status` and the dashboard read pinned commits in batches
(`src/git-prefetch.ts`). One process checks every commit. Each further process
reads one more folder level of all commits, and a tree that two commits share
is read once. A path with no `.gitattributes` file in its folders has no
filter. Other paths share one `check-attr` query when their `.gitattributes`
files are equal. A failed batch keeps nothing. Each row then makes its own
read and reports its own error.

Projects come from a registry, `$XDG_CONFIG_HOME/capshelf/projects.json`
(`src/project-registry.ts`), because no project discovery exists on the
machine otherwise. `init` and `ui` add entries. Nothing removes one.

The client is a Preact application under `src/ui/client/`. `bun run
build:ui` bundles it into `src/ui/generated/`. `src/ui/assets.ts` inlines
the bundle and the logo into the binary with import attributes. The compiled
executable therefore serves the dashboard from memory. Diff text is parsed in
the browser (`src/ui/shared/diff-parse.ts`). Three-way mode aligns the
installed and shelf comparisons on the pinned line numbers they share.

The server trusts only the local user. It binds 127.0.0.1 and serves GET
only. Every API request must carry the random token the command printed as
a bearer header. The server checks the `Host` header and marks every
response `no-store`. Version one is read-only. A future confirmed action would reuse
the destructive-change planner (`src/destructive-change.ts`) and show its
records before anything runs.

## Why no MCP server in v1

An MCP server would let agents call `capshelf_add`, `capshelf_status`, and
the rest as first-class tools without shelling out. It is a better
interface long-term. For v1 the bundled skill points an agent to
`capshelf agent-guide`, which prints the guide that the binary carries. Agents
already have a shell tool, and
adding MCP later is the same operations over a different transport. Defer
until the CLI is stable.
