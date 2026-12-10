# Getting started

This page sets up a data repo with a remote that your team can push to. For a two-minute local trial with no remote, see the
[README](../README.md#try-it-in-two-minutes).

## 1. Install Capshelf

```bash
brew trust --formula genged/tap/capshelf
brew install genged/tap/capshelf
```

Homebrew requires trust for formulae from third-party taps. Run the trust
command once per machine. Without that entry, `brew upgrade` skips Capshelf
and says nothing about it.

Without Homebrew, use the install script. It downloads the latest GitHub
release for your platform, verifies its SHA-256 checksum, and installs to
`~/.local/bin/capshelf`:

```bash
curl -fsSL https://raw.githubusercontent.com/genged/capshelf/main/scripts/install.sh | sh
```

To build from this repo instead:

```bash
bun install
make install     # builds dist/capshelf and copies it to ~/.local/bin/capshelf
```

Make sure `~/.local/bin` is on your `PATH` when you use the install script or
the source install.

Homebrew installs can check for and apply binary updates:

```bash
capshelf self-update --check
capshelf self-update
```

Source installs update manually with `git pull && make install`. Startup
self-update prompts are best-effort, cached, and only shown for interactive
Homebrew installs. Set `CAPSHELF_NO_SELF_UPDATE=1` to disable them.

## 2. Create the data repo

The data repo is a second Git repo, separate from every project that uses it.
Create it once. Every project you connect later reads from it. In the
commands, replace `YOUR_ACCOUNT` with your account or organization.

Put the data repo in a folder that you can see. In a container or a sandbox,
`~` is often a folder that is not on your machine.

```bash
DATA=~/code/agent-config    # a folder you choose and can see
mkdir -p "$DATA"
cd "$DATA"
git init
git remote add origin https://github.com/YOUR_ACCOUNT/agent-config
git commit --allow-empty -m "initialize shared agent config"
```

`init` reads `origin` and
records it as `dataRepoUpstream`, so later clones find the same source. Point
it at a repo you can push to. For a local sandbox with no remote, add
`--no-upstream` to the `init` command in the next step.

## 3. Connect a project

Bind the project, then look at the shelf:

```bash
cd ~/code/my-app
capshelf init --data "$DATA"
capshelf ls
```

A new shelf is empty. Move a skill that this project already has into the
data repo. Capshelf commits it there and tracks it here:

```bash
capshelf share skills/security-review --to project \
  -m "share existing security-review skill"
capshelf status
```

That works for any skill under `.agents/skills/<name>/` or
`.claude/skills/<name>/`. Repeat it in each repository that holds skills you
want to share.

If you have no skills yet, create one so the loop has something to carry:

```bash
mkdir -p .agents/skills/hello
cat > .agents/skills/hello/SKILL.md <<'EOF'
---
name: hello
description: Smoke test. Confirms capshelf is installed and a data repo is bound.
---

Reply with "capshelf is working".
EOF
capshelf share skills/hello --to project -m "add hello skill"
capshelf status
```

By default, skills install under `.agents/skills/<name>/`, and Claude sees
them through `.claude/skills/<name>` symlinks. Use `capshelf init
--claude-only --data <repo>` to write real skill directories directly under
`.claude/skills/`.

## Two repos, side by side

After step 3 you have both. A data repo holds items at the top level. A
project holds `.capshelf/` pins and the installed copies:

```text
~/code/agent-config/                 the data repo
  skills/security-review/SKILL.md
  mcp/github/claude.json

~/code/my-app/                       a project that uses it
  .capshelf/                         manifest and lock
  .agents/skills/security-review/    installed copy
```

Capshelf accepts a project's own path as `--data` and reports success. That
makes the project its own shelf, private to itself. Keep the two separate.

One data repo serves many projects. You can keep more than one, for example
a work shelf and a personal shelf. Bind each project to the one it needs.

## Join a data repo that already has items

If your team already has one, skip step 2 and bind to your clone of it:

```bash
cd ~/code/my-app
capshelf init --data <path-to-your-clone>
capshelf status
```

`init` ends by showing you the shelf. Type to filter it, press `tab` to mark
each item you want, and press `enter` to install them. Press `esc` to skip.
The project is initialized either way. Run `capshelf add` with no arguments to
open the same list again.

The picker matches loose subsequences, not only substrings: `secrev` finds
`security-review`. A menu across the top selects the item kind, and `left`
and `right` move between kinds.

Use `add` for an item the data repo already holds. Use `share` to put an item
there for the first time. `capshelf share` with no item finds untracked
skills, Pi extensions, subagents, and unmanaged config values. `capshelf
promote` with no item opens the same kind of picker over the tracked items.

`capshelf init --data <url>` starts a project directly from a data repo URL.
Plain `capshelf init` connects a fresh clone through its committed
`dataRepoUpstream`. Both are in Getting started in
[`docs/cli.md`](cli.md).

## The `.capshelf/` directory

```text
.capshelf/
  capshelf.json        committed manifest: install mode, upstream, declared items
  capshelf.lock.json   committed lock: committed-tree digest and source commit
  local.json           gitignored: data repo path plus clone-local copy-item intent
  local.lock.json      gitignored: clone-local item pins
  .gitignore           written by capshelf: the rule that ignores those two files
```

The lock is the safety boundary. A data item's identity is its committed Git
tree. The pin is a SHA-256 digest over the sorted `(name, mode, blobId)`
entries that the data repo holds at the pinned commit. This calculation reads
no file content. Working-tree state, Git configuration, and checkout filters
cannot change what a pin means. System items bundled in the CLI are pinned by
content hash plus CLI version.

