<p align="center">
  <img src="docs/logo.png" alt="Capshelf logo" width="200" />
</p>
<h1 align="center">Capshelf</h1>
<h3 align="center">Share Claude Code and Codex skills, subagents, settings, and MCP servers across your repos. Pin a version per project.</h3>
<p align="center">A command-line tool for Claude Code, Codex CLI, and Pi.</p>
<p align="center">
<a href="https://github.com/genged/capshelf/actions/workflows/release.yml">
  <img src="https://github.com/genged/capshelf/actions/workflows/release.yml/badge.svg" alt="Release status"/>
</a>
<a href="https://github.com/genged/capshelf/releases/latest">
<img src="https://img.shields.io/github/v/release/genged/capshelf?sort=semver" alt="Latest release" />
</a>
<img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="MIT license" />
</p>

Capshelf keeps your coding-agent config in one Git repo that you own. Each
project pins the version it uses. An edit in one project changes no other
project until that project runs `capshelf update`.

**No account. No hosted service. Capshelf asks before every push.**

```bash
brew trust --formula genged/tap/capshelf
brew install genged/tap/capshelf
```

Other install methods are in [Install](#install).

As you add projects, you add copies of the same skills, settings, and MCP
servers. Copy them by hand and every project drifts out of date. Symlink the
whole directory and an edit for one project changes all of them. You get no
diff and no local variant.

Capshelf is for a developer who keeps the same skills in many repos. It is
also for a team that reviews agent config in pull requests, the same as code.

One shelf holds every item. Each project pins only the items it uses, at its
own version:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagram-many-dark.svg">
    <img src="docs/diagram-many-light.svg" width="900"
      alt="Left: one shelf, the data repo, holds the latest version of seven example items: five skills, a subagent, and an MCP server. Right: six projects on the same computer. Each project pins only the items it uses, at its own version. Most pins are up to date. Three projects have an update available, and one project has an edit that is not promoted yet. capshelf status shows this for one project, and capshelf ui shows it for all of them." />
  </picture>
</p>

The recording below shows three steps. `other-app` installs a shared skill
from a picker. `my-app` edits its copy and promotes the edit to the shelf.
`other-app` keeps its version until it runs `capshelf update`.

<p align="center">
  <img src="docs/demo/demo.gif" width="900"
    alt="A terminal recording. In other-app, capshelf add opens the picker, the query secrev selects security-review, and Enter installs it. In my-app, an edit to the skill shows as drift in capshelf status --diff, and capshelf promote commits it to the data repo. Back in other-app, capshelf status reports an update available, and capshelf update moves the pin." />
</p>

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagram-flow-dark.svg">
    <img src="docs/diagram-flow-light.svg" width="900"
      alt="The data repo is a Git history that keeps every version of the security-review skill. Step 1: you or your agent creates the skill in my-app. Step 2: my-app runs capshelf share, which puts v1 on the shelf. Step 3: later, other-app runs capshelf add and pins v1. Step 4: you or your agent edits the skill in my-app. Step 5: my-app runs capshelf promote. That puts the edit on the shelf as v2 after you approve the push, and my-app pins v2. In a team, a pull request comes between the two. Step 6: capshelf status in other-app reports update available. Step 7: capshelf update moves the pin of other-app to v2, only when other-app runs it." />
  </picture>
</p>

Capshelf uses four terms:

- A **data repo** is a Git repo that holds your shared items. The CLI calls
  its contents the **shelf**.
- A **pin** is an entry in a project's lock. It records the exact version of
  one shared item.
- **Drift** is a difference between a project's files and its pin.
- To **promote** is to send a local edit back to the data repo, as a pull
  request or as a direct push.

The parts, and what each one reads and writes:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/diagram-architecture-dark.svg">
    <img src="docs/diagram-architecture-light.svg" width="900"
      alt="Three columns. Left: a Git host holds the origin of the data repo. Capshelf fetches from it, and pushes to it only after you approve. Capshelf keeps its own clone of the data repo, which holds skills, plugins, subagents, mcp, settings, codex config, Pi extensions, and bundles. Any other Git repo can give a remote skill or plugin through capshelf add with a URL. Middle: the capshelf binary reads items at pinned commits from the data repo. share and promote commit and push there. status, ls, search, and ui only read. add, apply, and update write agent files and the lock. A bundled capshelf skill lets your agent run the commands. Capshelf reads skills.sh skills, Claude marketplace plugins, personal Claude skills, and Claude Code transcripts, and never changes them. Right: a project holds .capshelf with the committed manifest and lock and the gitignored local files, plus the agent files that Capshelf writes. Claude Code, Codex CLI, and Pi read those agent files." />
  </picture>
</p>

## Try it in two minutes

This trial creates a data repo on this machine, in a folder that Capshelf
manages. It changes only the project you run it in. It needs a project with at least one skill under
`.agents/skills/` or `.claude/skills/`. To create one, see
[`docs/getting-started.md`](docs/getting-started.md).

```bash
cd ~/code/my-app
capshelf init --new local
capshelf share       # mark the skills this project already has, then press enter
capshelf status
```

`init` prints the `file://` URL of the new data repo. In a second project, run
`capshelf init --data <url>` with that URL, then `capshelf add`. The picker
shows the skills that the first project shared. For a data repo on a Git host,
see [`docs/getting-started.md`](docs/getting-started.md).

## Edit in one project. The others stay put.

```bash
$EDITOR "$(capshelf get-path security-review)/SKILL.md"
capshelf status security-review --diff      # the drift against the pin

capshelf promote security-review -m "tighten security review checklist"
# or keep the edit in this project only:
capshelf keep-local security-review --reason "project-specific review rules"
# or discard the edit:
capshelf revert security-review --yes
```

`promote` shows the change and asks before it pushes. Every other project
keeps its pin until it runs `capshelf update`. When a newer version arrives
while you still have an edit, `capshelf update <item> --merge` does a
three-way merge into the installed copy.

## See what each agent loads, and what it uses

`capshelf status` gives one report for the project. Each item shows its
state: up to date, drifted, update available, or kept local. A drifted item
names the kind of change, such as `content-edit` or `line-endings`.

The report also shows:

- How often Claude Code invoked each managed skill. Capshelf reads the
  transcripts that Claude Code already keeps, and adds no hook.
- An estimate of the skill text that each agent loads before the first
  prompt, with a count of the MCP servers that it starts. A long skill description
  gets a warning.
- The skills and plugins that other tools manage, such as `skills.sh` and
  Claude marketplace plugins. Capshelf lists them and does not change them.

Example output, shortened:

```console
$ capshelf status
project/
  ✓   data/skills/review                      b34846678391  up-to-date
      invoked 12 times since 2026-10-29, last 2026-11-25 (agent 9, user 3)
  ✓   data/skills/idle                        5c0a1e9f2d47  up-to-date
      not invoked since 2026-10-29

context/  (always loaded, estimated at 4 characters per token)
  Claude  12 skills ~1340 tokens (9 capshelf, 2 user, 1 project)   MCP servers: 3 (2 project, 1 from plugins)
  Codex   10 skills ~1100 tokens (10 capshelf)   MCP servers: 1
```

## The web UI

`capshelf ui` shows every project on the machine in a read-only dashboard on
localhost. It shows which items are behind, drifted, or missing, the diff, and
the command to run. The Shelf view adds two more:

- Rollouts lists each shelf item that some projects have not taken yet. It
  gives an update command for each project that has no local edit.
- Coverage is a table of shelf items by project.

<p align="center">
  <img src="docs/screenshots/capshelf_ui.png" width="900"
    alt="The capshelf ui dashboard in three panes. The left rail lists All findings and three projects with their attention counts. The middle list shows the billing-api project, with three items that need attention above three that are up to date. The right pane shows the drifted commit-message skill: the recommended command, capshelf promote skills/commit-message, two other ways to resolve it, and the first changed lines of its diff." />
</p>

## Your agent runs it. You approve.

`init` installs a short `capshelf` skill into the project. The skill tells
your agent to run `capshelf agent-guide`, which prints the guide for the
installed version. After you upgrade Capshelf, the next command that writes
to the project replaces an older, unedited skill and tells you to commit it.

> You: "Promote my edit of security-review to the shelf."
>
> Agent: `capshelf promote security-review -m "tighten SQLi check"`

Each command supports `--json` where an agent needs it, and the exit codes are
stable. A destructive change asks for consent in a terminal. Without a
terminal, it refuses unless you add `--yes`.

## Teams review in pull requests. CI fails on drift.

```bash
# Alice, in ~/code/billing: push a branch and open a pull request
capshelf promote security-review -m "add SQLi checklist"

# after the merge, Alice and Bob each run:
capshelf update security-review
```

For a hosted data repo, `promote` pushes `propose/skills-security-review` and
opens a pull request with `gh`. Alice's lock does not move until the merge.
Use `capshelf config promote-mode direct` to push without a pull request.

`promote` refuses when the data repo holds a newer version than the project
pinned, so it does not overwrite a teammate's change. In CI,
`capshelf status --strict` exits 4 when an item is not up to date. The CI job,
private data repos, and personal items in a team project are in
[`docs/team-workflow.md`](docs/team-workflow.md).

## Find skills, and check them before you share

```bash
capshelf add                      # open the picker: type "secrev" to find security-review
capshelf search "sql injection"   # match the name, tags, description, and content
capshelf ls --tag security
capshelf validate                 # lint every skill on the shelf, write nothing
```

A data repo can tag its items and declare relations between them. When an
item `requires` another item, `add` warns and prints the install command.
When an item `conflicts-with` an installed item, `add` refuses.

`validate` checks the frontmatter, the `name`, the description size, the
body length, and relative links. With `--strict`, a warning exits 4, so CI
can stop a bad skill before it reaches the shelf.

## Try a skill from any repo. Adopt it when it earns a place.

```bash
capshelf add https://github.com/acme/pdf-skills --list            # look, install nothing
capshelf add https://github.com/acme/pdf-skills --path skills/pdf
capshelf share skills/pdf --adopt -m "adopt the pdf skill"         # put it on your shelf
```

Before it installs, `add` prints the repository, the commit, the file list,
and the license finding, and asks once. The same command installs a whole
Claude Code plugin. It lists each hook and MCP server command before the
install. See Remote skills and Plugins in [`docs/cli.md`](docs/cli.md).

## What the shelf holds

The data repo has one folder for each item kind:

```text
agent-config/
├── skills/security-review/SKILL.md
├── plugins/deploy-tools/.claude-plugin/plugin.json
├── subagents/code-reviewer/claude.md
├── pi/extensions/git-guard/index.ts
├── settings/team/settings.json
├── mcp/github/claude.json
├── codex/config/team/config.toml
└── bundles/backend.yml
```

Skills, plugins, subagents, and Pi extensions are copied into the project.
Settings, MCP, and Codex config fragments merge into one shared file. The
values that the project set stay in that file.

| Kind | Project output |
|---|---|
| `skills` | `.agents/skills/<name>/` and `.claude/skills/<name>` symlink |
| `plugins` | the same folder as a skill of that name |
| `pi-extensions` | `.pi/extensions/<name>/` |
| `subagents` | `.claude/agents/<name>.md`, `.codex/agents/<name>.toml`, or both |
| `settings` | merged into `.claude/settings.json` |
| `codex-config` | merged into `.codex/config.toml` |
| `mcp` | merged into `.mcp.json`, `.codex/config.toml`, or both |

One MCP server or subagent item can carry a source for Claude and a source
for Codex. `add`, `show`, and `status` name each agent that an item does
not cover. `share --pick` takes one value from a project's merged config,
such as one MCP server. It puts that value on the shelf.

Bundles install a curated set of items, all or none. The data repo can also
hold Claude, Cowork, and Codex plugin catalogs built from your skills. See
[`docs/cli.md`](docs/cli.md) and [`docs/marketplaces.md`](docs/marketplaces.md).

## Works with

| Item kind | Claude Code | Codex CLI | Cowork / claude.ai | Pi |
|---|:---:|:---:|:---:|:---:|
| Skills | ✓ `.claude/skills/` ᵇ | ✓ `.agents/skills/` | ✓ ᵃ | ✓ `.agents/skills/` ᵉ |
| Plugins | ✓ `.claude/skills/` ᶠ | skills only | ✗ | ✗ |
| Subagents | ✓ `.claude/agents/` | ✓ `.codex/agents/` | ✗ | ✗ |
| Settings | ✓ `.claude/settings.json` ᵈ | ✓ `.codex/config.toml` ᵈ | ✗ | ✗ |
| MCP fragments | ✓ `.mcp.json` | ✓ `.codex/config.toml` | ✗ | ✗ |
| Pi extensions | n/a | n/a | n/a | ✓ `.pi/extensions/` |
| Plugin catalogs | ✓ authored ᶜ | ✓ generated projection | ✓ `.plugin` pack upload | ✗ |

- ᵃ Cowork receives skills through a `.plugin` pack from `marketplace plugin
  pack`, not through project files.
- ᵇ In the default layout `.claude/skills/<name>` is a symlink to
  `.agents/skills/<name>`. `init --claude-only` writes real directories there.
- ᶜ Authored directly in the data repo's `.claude-plugin/marketplace.json`.
  See [`docs/marketplaces.md`](docs/marketplaces.md).
- ᵈ Merged into the file. Project-local values are preserved.
- ᵉ Pi reads `.agents/skills/` and ranks a same-name `.pi/skills/` entry above
  it. `status` warns when that hides a managed skill.
- ᶠ Claude Code loads the folder as `<name>@skills-dir`, with its agents,
  hooks, and MCP servers, in a trusted workspace only.

Capshelf runs on macOS and Linux, on arm64 and x64. It needs `git` 2.40 or
newer on your `PATH`.

## What Capshelf never does

- It never pushes without your approval. A script must pass `--yes`.
- It never syncs in the background. Only a command that you run reaches the
  network. [`docs/security.md`](docs/security.md) lists each case.
- It never changes a project that did not ask for the change.
- It never overwrites the values a project set in a merged config file.
- It never edits skills managed by `skills.sh`, Claude marketplace plugins,
  personal `~/.claude/skills/` entries, or Pi project skills under
  `.pi/skills/`.

## Compared with copies, symlinks, and Git submodules

| | Copy by hand | Symlink a shared directory | Git submodule | Capshelf |
|---|:---:|:---:|:---:|:---:|
| Each project stays on its own version | ✓ | ✗ | ✓ | ✓ |
| A project installs only the items it needs | ✓ | ✗ | ✗ | ✓ |
| A local edit shows as a diff | ✗ | ✗ | ✓ | ✓ |
| A project can promote a local edit to the shared copy | by hand | ✓, to every project at once | by hand, with a commit and a push in the submodule | ✓, with `promote` |
| A project can keep a local variant | ✓ | ✗ | on a branch of the shared repo | ✓, with `keep-local` |
| A fresh clone gets the same versions | ✗ | ✗ | ✓, with `--recurse-submodules` | ✓, from the committed lock |
| Settings and MCP merge with local values | ✗ | ✗ | ✗ | ✓ |
| CI can fail on drift | ✗ | ✗ | with your own script | ✓ |

## FAQ

### How do I share Claude Code skills across multiple projects?

Put the skills in one Git repo, the data repo. In each project, run
`capshelf init --data <url>`, then `capshelf add` to pick the skills that
project needs. Each skill installs under `.agents/skills/<name>/`. Claude
Code reads it through a `.claude/skills/<name>` symlink, and Codex CLI and Pi
read `.agents/skills/` directly.

### Can two projects use different versions of the same skill?

Yes. Each project pins its own version in its lock under `.capshelf/`. A
project moves to a newer version only when it runs `capshelf update`.

### Why not use a Git submodule?

A submodule puts the whole shared repo at one path. A project cannot take
one skill from it, and a submodule cannot merge settings or MCP servers into
`.claude/settings.json` or `.mcp.json`. Capshelf pins each item on its own
and merges config fragments next to the values that the project set.

### Does Capshelf replace Claude Code plugins or skills.sh?

No. Capshelf reports skills from `skills.sh` and plugins from Claude
marketplaces, and it does not edit them. It can install a Claude Code plugin
folder as a pinned item. It can also write Claude and Codex plugin catalogs
from your data repo.

### Does Capshelf need an account or a server?

No. The data repo is a Git repo that you own, on your machine or on any Git
host. Capshelf uses your own Git access, and asks before it pushes.

### What does a teammate get after a fresh clone?

The committed lock lists each team item and its pin. The teammate runs
`capshelf apply` and gets the same versions. When the project records its data
repo upstream, `apply` clones that repo. Items in
local scope are not in the committed lock, so a teammate does not get them.

### Which agents and systems does Capshelf support?

Claude Code, Codex CLI, and Pi read the project files that Capshelf writes.
Cowork and claude.ai get skills through a packed plugin. There is no Windows
build. The platforms, the `git` version, and the full matrix are in
[Works with](#works-with).

## Install

```bash
brew trust --formula genged/tap/capshelf
brew install genged/tap/capshelf
```

Without Homebrew, use the install script. It verifies the SHA-256 checksum of
the release and installs to `~/.local/bin/capshelf`:

```bash
curl -fsSL https://raw.githubusercontent.com/genged/capshelf/main/scripts/install.sh | sh
```

The source install, `self-update`, and the setup of a data repo with a
remote are in [`docs/getting-started.md`](docs/getting-started.md).

## Further reading

- [`docs/getting-started.md`](docs/getting-started.md): install, create a data repo, connect and join projects
- [`docs/cli.md`](docs/cli.md): full command reference, flags, exit codes
- [`docs/architecture.md`](docs/architecture.md): data model and rationale
- [`docs/team-workflow.md`](docs/team-workflow.md): team loop, pull requests, CI drift gate
- [`docs/security.md`](docs/security.md): trust model, threat model per item kind, guidance for teams
- [`docs/marketplaces.md`](docs/marketplaces.md): Claude/Cowork and Codex plugin catalogs in the data repo
- [`CONTRIBUTING.md`](CONTRIBUTING.md): build, test, and record the demo

### Release history

The latest release is described in
[`docs/whats-new-0.16.md`](docs/whats-new-0.16.md).

<details>
<summary>All releases</summary>

- [`docs/whats-new-0.16.md`](docs/whats-new-0.16.md): `update` keeps local edits and fetches first, `agent-guide`, `validate`, root plugins, context and invocation facts in `status`, a rebuilt `capshelf ui`
- [`docs/whats-new-0.15.md`](docs/whats-new-0.15.md): `share` defaults a skill that project Git tracks to project scope
- [`docs/whats-new-0.14.md`](docs/whats-new-0.14.md): Claude Code plugins as items, plugin consent, whole plugins from a repository URL, lock version 5
- [`docs/whats-new-0.13.md`](docs/whats-new-0.13.md): remote skills from any repository URL, `--check-upstream`, `share --adopt`, faster status reports
- [`docs/whats-new-0.12.md`](docs/whats-new-0.12.md): the `capshelf ui` dashboard, the project registry, Pi shadow warnings, no more `promote --merge`
- [`docs/whats-new-0.11.md`](docs/whats-new-0.11.md): interactive pickers for setup, sharing, and promotion, plus publication previews
- [`docs/whats-new-0.10.md`](docs/whats-new-0.10.md): `update --merge`, both diff views in `status --diff`, complete file-tree diffs, end-to-end suite
- [`docs/whats-new-0.9.md`](docs/whats-new-0.9.md): runtime target coverage for mcp and subagents, pin-sourced fragment installs, gated Codex trust warning
- [`docs/whats-new-0.8.md`](docs/whats-new-0.8.md): Git-tree source pins, lock version 4 and `lock migrate`, filtered-content refusal, classified drift
- [`docs/whats-new-0.7.md`](docs/whats-new-0.7.md): destructive-change consent, preserved local files, keep-local intent, init recovery
- [`docs/whats-new-0.6.md`](docs/whats-new-0.6.md): subagents, plugin marketplaces, declared needs, stale-promote merges
- [`docs/whats-new-0.5.1.md`](docs/whats-new-0.5.1.md): clone-local reconciliation and recovery fixes
- [`docs/whats-new-0.5.md`](docs/whats-new-0.5.md): Pi extensions, user skill inventory, safer CLI behavior
- [`docs/whats-new-0.4.md`](docs/whats-new-0.4.md): remote bootstrap, metadata + search, team sync, bundles

</details>
