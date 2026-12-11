# Concepts

## How it works

- **Data repo** (a Git repo at a URL, named by `dataRepoUpstream` in the committed manifest) holds canonical versions of every shared item under `skills/`, `pi/extensions/`, `subagents/`, `settings/`, `mcp/`, and `codex/config/`. A repo on this machine is a `file://` URL. Capshelf keeps its own clone under `$XDG_DATA_HOME/capshelf/data/` and finds it from the URL. Nobody edits files in that clone. Deprecated overrides, in order: `--data <path>`, gitignored `.capshelf/local.json`, `$CAPSHELF_HOME`.
- **This project** pins the exact content hash + source commit of each item in `.capshelf/capshelf.lock.json` (clone-local pins in gitignored `.capshelf/local.lock.json`). Data-repo updates do NOT propagate until this project runs `capshelf update`.
- **Installed copies** live under `.agents/skills/<name>/` by default with `.claude/skills/<name>` symlinks (Claude-only projects install directly under `.claude/skills/<name>/`). Pi extensions live under `.pi/extensions/<name>/`. Claude custom commands are modeled as skills.
- **Subagents** are project-scoped logical items. `subagents/<name>/claude.md` installs to `.claude/agents/<name>.md`; `subagents/<name>/codex.toml` installs to `.codex/agents/<name>.toml`. Either target or both may exist under one lock; capshelf reports which as target coverage.
- **Item metadata** (optional `<item>/.capshelf.yml` in the data repo: `description`, `tags`, `requires`, `conflicts-with`, `needs`) feeds discovery and checks. It is never copied into projects. Needs are pinned separately from content so requirements freshness never changes content drift.

## Three kinds of items

- **system** (lock prefix `system/`): bundled into the CLI binary, installed by `init`, read-only from a project's perspective.
- **data** (lock prefix `data/`): live in your data repo. Added via `add`, removed via `rm`, adopted via `share`, sent back via `promote`, which pushes after consent.
- **remote** (in neither capshelf lock. The record is the gitignored
  `.capshelf/remotes.lock.json`): a skill or a whole plugin pulled from a
  repository outside your shelf. Added via `add <url>`, removed via `rm`,
  never promoted. `share <item> --adopt` is the one exit. See
  `capshelf agent-guide remote-skills`.

Mutating commands only touch files tracked in the lockfiles: `add` refuses to overwrite an existing untracked target, and `rm` deletes only locked data items. Copy-directory items can use committed project scope or clone-local scope; subagents are project-only. `share skills/<name>` defaults to local scope, or to project scope when project Git already tracks the skill's files; Pi extensions default to project scope, so pass `--to local` when adopting one as clone-local intent.
