# Getting started

This page sets up a data repo on a Git host that your team can push to. For a
two-minute trial on this machine only, see the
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
Create it once. Every project you connect later reads from it.

Create an empty private repository on your Git host, for example
`agent-config`. Use a repository that you can push to. With `gh` installed,
you can skip this: `capshelf init --new github` in the next step creates the
repository and connects the project.

## 3. Connect a project

Connect the project, then look at the shelf. Replace `YOUR_ACCOUNT` with your
account or organization:

```bash
cd ~/code/my-app
capshelf init --data https://github.com/YOUR_ACCOUNT/agent-config
capshelf ls
```

`init` clones the data repo into a folder that Capshelf manages, and prints
the path. It records the URL as `dataRepoUpstream`, so later clones find the
same source. An empty repository needs a first commit. `init` asks before it
makes and pushes that commit.

A new shelf is empty. While you fill it alone, push without a pull request:

```bash
capshelf config promote-mode direct
```

This setting applies to you, on this machine. The default for a hosted data
repo is `pr`: `share` and `promote` push a branch and open a pull request.
See Publishing changes in [`cli.md`](cli.md).

Now move a skill that this project already has into the data repo. Capshelf
shows the change, asks before it pushes, and tracks the skill here:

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
--claude-only --data <url>` to write real skill directories directly under
`.claude/skills/`.

## Two repos, side by side

After step 3 you have both. A data repo holds items at the top level. A
project holds `.capshelf/` pins and the installed copies:

```text
agent-config on your Git host         the data repo
  skills/security-review/SKILL.md
  mcp/github/claude.json

~/code/my-app/                       a project that uses it
  .capshelf/                         manifest and lock
  .agents/skills/security-review/    installed copy
```

Capshelf keeps a clone of the data repo under
`~/.local/share/capshelf/data/`. Do not edit files there. Edit in the project,
and `promote` sends the change back.

One data repo serves many projects. You can keep more than one, for example
a work shelf and a personal shelf. Connect each project to the one it needs.

## Join a data repo that already has items

If your team already has one, skip step 2 and use its URL:

```bash
cd ~/code/my-app
capshelf init --data <data-repo-url>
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

A fresh clone of a project that already uses Capshelf needs no `init`. Run
`capshelf apply`. It clones the data repo that the project's
`dataRepoUpstream` names. See A cloned project in [`docs/cli.md`](cli.md).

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

