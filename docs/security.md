# Security

This page describes capshelf's security position for teams and organizations
deciding whether to adopt shared agent capabilities. The short version:
capshelf deliberately has almost no security machinery of its own. It pins
content, reaches the network only on request (with one Homebrew exception,
described below), and makes drift loud —
and it delegates every trust decision to the git hosting that already owns
your data repo. Whether that is enough depends on how you run that repo.

## Threat model: shared items are code-adjacent

The items capshelf distributes look like configuration, but they should be
reviewed like code. Adding an item from a data repo means trusting its
authors and everyone with write access to that repo, with this blast radius
per kind:

| kind | what a malicious or careless item can do |
|---|---|
| `settings` | merged into `.claude/settings.json`, which can configure hooks — shell commands the agent harness executes on events. A settings fragment can run arbitrary commands on your machine. |
| `mcp` | merged into `.mcp.json` / `.codex/config.toml`, which launch MCP servers. Those servers run as you, with your credentials, filesystem, and network access. A fragment can point at a hostile server binary or pass it hostile arguments. |
| `codex-config` | merged into `.codex/config.toml`; same class of risk as MCP fragments for anything Codex executes from config. |
| `pi-extensions` | copied into `.pi/extensions/<name>`; after Pi project trust, arbitrary TypeScript runs with the user's full system permissions and can register tools, intercept calls, or execute commands. |
| `subagents` | copied into Claude/Codex agent configuration. Prompt instructions combine with runtime controls such as tools, models, permissions, MCP servers, and sandbox behavior; review them as privileged runtime policy. |
| `plugins` | copied whole into the skill folder, where Claude Code loads it in a trusted workspace. Its hooks run shell commands on Claude Code events, and its MCP servers start with the session. Neither asks first. In project scope, they run in every teammate's session after the teammate trusts the workspace. Its skills and agents steer the agent the way a skill does. |
| `skills` | prose, not executables — but prose that steers an agent which *does* have execution tools. A skill can instruct an agent to exfiltrate data, weaken reviews, or run commands. Subtler than a hook, not safer. |
| plugin marketplaces | group skills into runtime install units. Claude root-source catalogs may expose repository metadata to the host, while generated Codex roots and standalone packages contain copied skill bytes. Review the selected skills and generated diff like release artifacts. |

There is no meaningful "config-only, therefore safe" tier. Treat
`capshelf add` the way you treat adding a dependency, and treat write access
to the data repo the way you treat commit access to a shared library.

What capshelf itself does on your machine is narrow: it reads its own clone
of the data repo, writes managed files inside the current project, and commits
to the data repo only on explicit `share`, `promote`, and `marketplace`
catalog mutations. With the capshelf-owned clone, each of these pushes after
a question that a terminal answers, or after `--yes`. With a data repo path
that you chose (deprecated), each commits locally and never pushes. Capshelf
also writes these places outside the project:

- **Project registry:** `$XDG_CONFIG_HOME/capshelf/projects.json`, or
  `~/.config/capshelf/projects.json`. `init` and `ui` write it. It holds
  project paths and dates, and no command removes an entry.
- **User config:** `$XDG_CONFIG_HOME/capshelf/config.json`, or
  `~/.config/capshelf/config.json`. `config promote-mode <mode>` writes it.
  `init --new`, `init --mode`, and a `data upstream` that moves a local data
  repo also write it. It holds the promote mode of each data repo, by
  upstream URL.
- **Update-check cache:** `$XDG_CACHE_HOME/capshelf/self-update.json`, or
  `~/.cache/capshelf/self-update.json`. The startup update check writes it.
  Any command in an interactive terminal can run that check, except `help`,
  `self-update`, and `agent-guide`. The cache holds the check time, the
  current and latest versions, whether an update is available, and the
  installer type. After a failed check, it holds only the check time and a
  failure mark.
- **Skill invocation cache:** `$XDG_CACHE_HOME/capshelf/skill-invocations/`,
  or `~/.cache/capshelf/skill-invocations/`. `status` writes it. It holds
  facts from the Claude Code transcripts. See
  [Skill invocation counts](#skill-invocation-counts).
- **Owned clone:** `$XDG_DATA_HOME/capshelf/data/<host>/<path>`, or
  `~/.local/share/capshelf/data/<host>/<path>`. A `file://` upstream uses
  `data/local/<name>-<hash>`. `init` makes it. A command that needs the data
  repo makes it when it is absent. `data migrate` and `data upstream` can also
  make it. It is a full Git clone, with the item files and their history.
  These commands change it:
  - `update` and `add` fetch and fast-forward it. `apply`, `status`, and
    `data migrate` do the same when the lock pins a commit that the clone does
    not have. The deprecated `data sync` also fetches and fast-forwards it.
  - `init` makes the first commit and pushes it when the upstream is empty.
    If you refuse, `init` deletes the clone that it made in that run.
  - `share`, `promote`, and the `marketplace` catalog commands fetch and
    fast-forward it, then push from it. In pr mode they write two refs per
    project and item: `refs/capshelf/proposals/<project-id>/<kind>-<name>/pending`
    before a push, and `.../pushed` after it. A refused push puts `pending`
    back. No command deletes these refs. In direct mode they fast-forward the
    clone again after the push.
  - `promote` of a fragment moves an edit of the fragment source in the clone
    into the proposal. Then it restores that file in the clone.
  - Earlier versions kept a local `propose/*` branch and a
    `capshelf.<branch>.retired` Git config key. This version does not read,
    write, or delete them.
  - The commands that fetch or push through capshelf hold the lock file
    `.git/capshelf.lock` while they work. `data sync` does not. A command
    that removes the lock of a stopped process first makes
    `.git/capshelf.lock.break`, and removes it again.
- **Project locks:** `$XDG_DATA_HOME/capshelf/locks/<hash>.lock`, or
  `~/.local/share/capshelf/locks/<hash>.lock`. The hash is of the real path
  of the project. A command makes the lock file while it saves the lock
  files, the manifest, or `local.json`, and removes it after the save. The
  file holds the process ID. A `<hash>.lock.break` file is made for a moment when a command removes
  the lock of a stopped process.
- **Proposal worktrees:** `$XDG_DATA_HOME/capshelf/work/promote-*`, or
  `~/.local/share/capshelf/work/promote-*`. `share`, `promote`, and the
  `marketplace` catalog commands write one for the owned clone. It is a Git
  worktree at the tip of the default branch. The command writes and commits
  the changed item files in it. Capshelf removes it when the command ends. A
  stopped process can leave one behind.
- **Local bare repo:** `$XDG_DATA_HOME/capshelf/repos/<name>.git`, or
  `~/.local/share/capshelf/repos/<name>.git`. `init --new local` makes it.
  `--repo-dir` selects a different folder. `data migrate` makes one when the
  old data repo has no remote. It is the upstream data repo itself, with the
  full history. A push from the owned clone writes to it.
- **Remote clone cache:** `$XDG_DATA_HOME/capshelf/remote/<host>/<path>`, or
  `~/.local/share/capshelf/remote/<host>/<path>`. `add <url>` makes the
  clone, or fetches into it when it exists. This includes `--list`.
  `status --check-upstream` fetches into it, and makes it again when it is
  absent. It is a full Git clone of the repository that holds the remote skill
  or plugin.
- **Data repo that you chose (deprecated):** the clone that you bound, in any
  folder. A clone that `init --data-dir` makes is one of these. `share`,
  `promote`, and the `marketplace` catalog commands write item or catalog
  files and make commits. `update` and `data sync` fetch from `origin` and can
  fast-forward the checked-out branch. `data migrate` fetches into it, and
  pushes unpushed promote commits from it after consent.
- **Data repo index:** a command that runs `git status` in either clone can
  make Git rewrite its index. Examples are `status`, `ui`, `add`, and
  `update`. That rewrite updates the saved file metadata. It does not change
  staged content.
- **Git exclude file:** the `info/exclude` file in the Git directory of the
  project. A worktree or a submodule puts it outside the project folder.
  `add --local`, `add <url>`, `share`, `move`, and `rm` can change it. It holds
  the install paths of local items.
- **Scratch folders:** folders named `capshelf-*` in the system temp folder.
  Capshelf deletes each folder when its operation ends. A stopped process can
  leave one behind.
  - `capshelf-attrs-*`: commands that check Git attributes at a commit write
    it. Examples are `status`, `ui`, `add`, and `update`. It holds a small Git
    repository that points to the objects of the source clone. It holds no
    item content.
  - `capshelf-diff-*`: `status --diff`, the `promote` picker, and `ui` write
    it to show a diff. It holds the two versions of the compared file.
  - `capshelf-merge-*`: `update --merge` writes it. It holds a temporary Git
    repository with the base, local, and upstream item files.
  - `capshelf-commit-*` and `capshelf-marketplace-*`: commands that commit to
    the data repo write them. These are `share`, `promote`, and the
    `marketplace` catalog commands. Each folder holds a backup of the data
    repo's Git index. If the operation fails, capshelf can restore the index
    from it.
- **Package output:** the `--output` path of `marketplace plugin pack`. It
  holds a `.plugin` file for Claude or a folder for Codex, with the packaged
  skills and metadata. The command first writes a temporary folder beside the
  output path.

A push writes to the upstream repository. A `file://` upstream is a folder
on this machine. `data upstream` can push the full history of a local data
repo to a new URL. Programs that capshelf starts can write their own files.
Examples are Git hooks, Git credential helpers, `gh`, Homebrew, and the
browser that `ui` opens. This list does not include those files.

`capshelf ui` starts a local HTTP server and runs until Ctrl-C. The server
binds 127.0.0.1 only, so no other machine can connect to it. It serves GET
only and refuses a request whose `Host` header is not its own address. Every
`/api/` request must carry the random token printed in the URL. The server
sends no CORS headers and marks every response `no-store`. It reads the
project registry, each project's manifest, locks, and managed files, and the
data repo. It also reads the Claude Code transcripts for each project, to show
skill invocation counts, and keeps what it found in memory. It runs Git read
queries in the data repo, including `git status`. The first of these reads run
when the command starts, before a page asks for them. The server changes no
project file, and it does not write the skill invocation cache. Its reads can
write scratch folders and make Git rewrite the data repo index, as the list
above describes. The dashboard shows item text from the data repo. The page
renders that text as text, not as HTML. The `Content-Security-Policy` header
allows script from the server only. See [the web UI](cli.md#the-web-ui) for
the routes it answers.

Capshelf does not execute item content. Execution happens later, in Claude,
Codex, or Pi, when the agent loads what capshelf materialized. That is why
review must happen before content reaches the data repo's default branch.
For Pi extensions that boundary is explicit. Capshelf warns, Pi asks for
project trust, and then the extension runs without a capshelf sandbox or
reviewed/trusted marker.

The one thing capshelf does run is your data repo's own commit hooks, on every
commit it makes there — your code, in a repository you control, and no
command picks a mechanism that skips them. Read-only commands run nothing:
`status`, `ls`, `show`, `search`, and `get-path` execute no hook, no
`diff.external` helper, no textconv driver, no clean filter, and no
`core.fsmonitor` program.

## Skill invocation counts

`status` and `capshelf ui` show how often Claude Code invoked each managed
skill. The facts come from the session transcripts that Claude Code already
writes on this machine. capshelf installs no hook and runs no logger. This is
always on, and nothing leaves the machine. No command sends these facts over
the network.

What capshelf reads:

- The transcript files under `$CLAUDE_CONFIG_DIR/projects`, or
  `~/.claude/projects`. It reads only the folders whose name matches the
  project path. It reads the session files and their subagent files.
- These files hold the full conversation, which includes prompts, code, and
  tool output. capshelf searches them for two markers: a call of the `Skill`
  tool, and a typed slash command. It parses only the lines that hold a marker.
  It keeps nothing else from a file, except the time and working folder of
  the file's first records.

What capshelf saves, in `$XDG_CACHE_HOME/capshelf/skill-invocations/`, or
`~/.cache/capshelf/skill-invocations/`:

- For each transcript file: its name, size, inode, modification time, and
  the byte offset already read.
- The time and working folder of the file's first record.
- For each invocation: the time, the skill or command name, and the working
  folder. It also records whether the agent or the user started it. An agent
  call also keeps its tool call ID.

The cache holds no prompt text, no command arguments, no tool input other than
the skill name, no tool output, and no file contents. A typed slash command is
saved by name even when it is not a skill, for example `/clear`. Status then
shows only the names of managed skills. When capshelf creates the cache
folder, it uses mode `0700`.

Retention follows Claude Code. When Claude Code deletes a transcript, the next
`status` run drops that file's facts from the cache. Claude Code deletes
transcripts after 30 days by default (`cleanupPeriodDays`). You can delete the
cache folder at any time. The next `status` run rebuilds it from the
transcripts.

`capshelf ui` reads the cache and the transcripts, and writes neither.

## The control plane is your git host

This is a deliberate architecture, not a gap: capshelf delegates
authentication, authorization, and review entirely to git hosting.

- **Who can publish** is the data repo's write permissions.
- **What gets published** is branch protection plus PR review on the data
  repo. A reviewed default branch is the trust boundary; capshelf adds no
  second one.
- **Who can consume** is the data repo's read permissions (private repos are
  the access-control story; capshelf reads through your authenticated local
  clone and never manages credentials).

Capshelf's own contribution is reproducibility and tamper-evidence around
that boundary:

- **Every selected version is pinned.** The relevant lock records a content
  hash (`sha`) and the data-repo commit that produced it (`sourceCommit`).
  `apply` and `revert` restore content via `git show <sourceCommit>:<path>`, so
  the converged version is auditable back to a specific reviewed commit, and a
  moved data-repo HEAD changes nothing until a project opts in with `update`.
  `keep-local` is an explicit exception: it preserves the pin as a recovery
  point while allowing installed copy-item bytes to differ.
- **Network I/O only for named reasons, with one exception.** Capshelf talks
  to the data repo's `origin` in these cases:
  - `init` clones the upstream, or creates it with `init --new`.
  - A command that needs the data repo clones the declared upstream when no
    clone is at the owned path.
  - `update` and `add` fetch and fast-forward the owned clone first.
  - `apply` and `status` fetch only when the lock pins a commit that the clone
    does not have. The lock never changes.
  - `status --check-upstream` fetches and fast-forwards the owned clone. In
    pr mode it also runs `gh pr list` to read the state of each pull request
    that the project sent.
  - `promote`, `share`, and the `marketplace` mutations fetch, then push after
    consent. In pr mode they also run `gh` to open a pull request.
  - `data upstream` pushes the history of a data repo on this machine to a
    new URL, and `data migrate` pushes unpushed promote commits, each after
    consent.
  - The deprecated `data sync` fetches on request.

  Other network use: the Homebrew `self-update` command,
  `capshelf add <url>` including `--list`, and
  `capshelf status --check-upstream`. `apply --offline`, `status --offline`,
  `update --offline`, and `update --dry-run` do not fetch. `capshelf ui`
  listens on 127.0.0.1 and makes no outbound connection. Every fetch, clone,
  and push that runs inside another command sets `GIT_TERMINAL_PROMPT=0`, so
  a missing credential fails and does not wait.

  `git fetch` can run a program that the repository's config names, for
  example `core.sshCommand`. The owned clone is made by capshelf from a URL,
  so no project file selects its config. For a recorded binding, neither
  `update` nor `data sync` fetches when the project's own files can select
  the data repo: a relative binding, a binding that the project's Git tracks,
  or a data repo inside the project. `update` prints a warning and uses the
  local copy. `data sync` exits 3. To fetch that repository on purpose, pass
  its path with `--data`. A URL on the command line is the only way `add`
  reaches a repository outside the shelf. The exception is the startup update
  check of an interactive Homebrew install. Any command can first run
  `brew outdated` to offer an update, and Homebrew can update its own data
  over the network before it answers. A check is cached for 24 hours, also
  when it fails. `CI`, `--json`, and `CAPSHELF_NO_SELF_UPDATE=1` turn the
  check off.
- **A push is a question, not a side effect.** Before every push, capshelf
  prints `git diff --stat` of the change and asks. Without a terminal, or with
  `--json`, only `--yes` answers. Review the diff for secrets before you
  answer: a pushed commit leaves the machine. An agent may run a pushing
  command only with the user's permission, as the agent guide says.
- **A changed upstream is a trust decision.** The owned clone's path comes
  from `dataRepoUpstream`, which a project PR can change. On a machine that
  already uses the project, a clone whose `origin` differs from the manifest
  is refused with exit 4, and `capshelf data migrate` switches only after a
  question. A fresh clone of the project uses the URL that its manifest
  names, so review a change to `dataRepoUpstream` like a change to a
  dependency source.
- **A remote skill or plugin carries no review.** `capshelf add <url>`
  installs code from a repository nobody on your team reviewed. There is no registry, no signing,
  and no scanning. Before the install, capshelf prints the repository, the
  commit, the subpath, the install path, the file list with sizes, the
  description, and whether it found a license, and then asks once. A named
  `capshelf update` asks again before it accepts new content from that
  repository. Repository-controlled text in that prompt — file names and the
  item's description — has its control characters stripped, so a repository
  cannot repaint the question it is being asked about. That prompt is the whole
  control. Credentials stay with Git: for a remote item, capshelf shells out
  to `git clone` and inherits your credential helper, reads no token, calls no
  `gh`, and stores nothing. A URL that carries its own credential is refused rather than cloned,
  because `git clone` would write it into the cache clone's `.git/config`.
- **A plugin's commands get a consent question, not a review.** A plugin can
  run hooks, MCP servers, background monitors, and LSP servers with no
  request from the agent. Capshelf lists the hooks and the MCP servers from
  the pinned tree, with each command. It does not list monitors, LSP
  servers, or a manifest key that it does not know. It reports each of them
  as unknown. A declaration that capshelf cannot read is also unknown.
  Capshelf asks before an install, before a pin move that adds an entry, and
  before a write to project scope. An unknown entry always asks. With no
  terminal, `--yes` is the only answer. Capshelf does not judge a command. A hook script can change
  while its hook line stays the same, and a shelf `update` then does not ask.
  Review the diff of a plugin update like a dependency bump.
- **Declared needs are metadata, not enforcement.** Capshelf can pin and
  display expected network hosts, environment variables, and commands, but it
  does not inspect or change runtime policy and does not claim those
  requirements are satisfied.
- **Drift is loud unless explicitly accepted.** `status` reports divergence
  between locked content and on-disk files, and it checks that every locked
  `sourceCommit` is reachable in the bound data repo, reporting
  `missing_source_commit` when one is not. `status --strict` fails on both,
  with exit code 4. A copy item marked with `keep-local` instead reports
  `kept-local` and passes strict status; that marker is a visible waiver, not a
  security boundary. Run in CI, strict status catches unaccepted tampering and
  locks that pin commits not reachable in the declared upstream.
- **Wrong-repo binding fails hard.** When the committed manifest declares
  `dataRepoUpstream`, capshelf refuses to use a clone whose `origin` does not
  normalize to that URL (exit 4). A contributor cannot be silently pointed at
  a look-alike repo with the same item names.
- **Copy inputs are regular files only.** Data-repo bindings must name the Git
  worktree root. Copy-item ingestion rejects symlinks, Git links, and special
  objects in both the working tree and pinned commits, so a catalog item cannot
  follow a link outside the repository during hashing or materialization. An
  item from a repository URL can hold a link to a path inside the item.
  Capshelf replaces that link with the target blob from the same commit. It
  never follows the link on disk. A link that leaves the item is refused.
- **Untrusted text is checked before your terminal sees it.** Item names come
  from the manifest, the lock, and the data-repo catalog. Names of every kind
  reject path escapes, a leading `-`, and all C0, DEL, and C1 control codes,
  because C1 bytes can carry escape sequences that drive a terminal. The
  interactive picker also blanks control codes from catalog warnings and row
  text. Printed copy-paste commands quote every untrusted argument, because a
  legal name may still contain a space or `$`.
- **One known blind spot: hidden index bits in the data repo.** Commands that
  need a clean data repo read `git status`. Git skips a path marked
  `--assume-unchanged` or `--skip-worktree`, so an edit there is invisible to
  that check. The interactive `promote` picker detects these paths and
  disables the item with `git is not watching <paths>`. A named
  `capshelf promote <item>` runs the same check before it writes. It
  refuses with the same message and leaves the hidden file unchanged.

## What capshelf does not do

Explicitly out of scope, with the reasoning:

- **Content signing.** Provenance is the data repo's git history and your
  host's commit/PR audit trail. A capshelf-layer signature scheme would
  duplicate that with weaker key management than your git host already has.
- **Sandboxing or execution control.** Capshelf never executes item content;
  Claude, Codex, or Pi do. Sandboxing agent execution is the agent harness's job
  (and its permission system's), not a file-syncing CLI's.
- **Vetting, capability scanning, or malware analysis.** Capshelf cannot
  judge whether a hook command or an MCP server is benign. Pretending to
  (a scanner, an allowlist) would convert human review into false confidence.
  Review on the data repo is the real control.
- **Registries or central distribution.** There is no hosted capshelf
  service to compromise and no namespace to typosquat. A data repo is a git
  repo you chose, with the access controls you configured. The `capshelf ui`
  server is a local process on your machine. It distributes nothing and
  shows what is already there.
- **Runtime plugin installation.** Marketplace commands do not register a
  marketplace, upload a package, install or refresh a plugin, or edit Claude
  or Codex caches. Those actions remain explicit runtime operations.

## Managed writes stay inside the project

Capshelf writes, moves, and deletes managed files only inside the current
project. One rule covers every managed path. This includes installed items,
the alias in `.claude/skills`, fragment outputs such as `.claude/settings.json`,
`.codex/config.toml`, and `.mcp.json`, subagent files, and the metadata in
`.capshelf`.

The rule: each real path that a managed path resolves to must stay inside the
real path of the project root. Capshelf checks this before it creates, writes,
moves, or deletes anything. It walks the path one component at a time. It
resolves each symlink it meets and checks the result.

A command that breaks the rule stops with exit 3. The message names the path
relative to the project and the real path it resolves to. The command writes
nothing, deletes nothing, and leaves the lock unchanged. The rule applies to
`add`, `apply`, `update`, `revert`, `rm`, `share`, `promote`, `init`, `lock`,
and `set-data`.

Capshelf refuses these cases:

- A parent folder is a symlink to a place outside the project. Example:
  `.agents`, `.claude`, `.codex`, `.pi`, or `.capshelf` linked to another
  folder.
- The final component is a symlink to a place outside the project. Example:
  `.mcp.json` linked to a file in your home folder.
- A symlink on the path points nowhere (a dangling link).
- A symlink on the path leads to a second symlink that leaves the project.

Capshelf refuses these cases even if you made the link on purpose, for example
to keep `.claude` in a dotfiles repository. Move the folder into the project,
or link a path inside the project.

Capshelf allows these cases:

- A symlink whose real target is inside the project. The codex-compatible
  alias `.claude/skills/<name> -> ../../.agents/skills/<name>` is one case. A
  `.codex` link to a folder in the project is another.
- A project root that you reach through a symlink. Capshelf compares real
  paths, so the project path itself can be a link.

Copy-up reads use the same rule. `share` and `promote` read an item from the
project and write it to the data repo. They resolve the item folder first. A
symlinked parent that leaves the project is refused, so content from outside
the project does not reach the data repo.

Paths in the data repo use a stricter form of the rule: no component of the
path may be a symlink. A data repo that holds a committed symlinked folder at
a path that capshelf writes is refused.

Known limits:

- The check and the write are two steps. A process that swaps a folder for a
  symlink between them can still redirect one write. The check does not hold a
  lock and does not open files with `O_NOFOLLOW`.
- Capshelf does not apply the rule to the Git directory. `git rev-parse`
  decides where `.git/info/exclude` lives. A worktree or a submodule puts it
  outside the project folder on purpose. Capshelf backs up the Git index of
  the data repo before a commit. A restore from that backup writes the index
  in the Git directory, so it follows the same exception.
- Capshelf does not apply the rule to places outside any project. The list in
  [the threat model](#threat-model-shared-items-are-code-adjacent) gives the
  command and the contents for each place. The places are:
  - the project registry and the user config, in `$XDG_CONFIG_HOME/capshelf`
  - the update-check cache and the skill invocation cache, in
    `$XDG_CACHE_HOME/capshelf`
  - the owned clone, in `$XDG_DATA_HOME/capshelf/data`
  - the clone that `init --data-dir` makes, in that folder
  - the project locks, in `$XDG_DATA_HOME/capshelf/locks`
  - the proposal worktrees, in `$XDG_DATA_HOME/capshelf/work`
  - the local bare repo that `init --new local` and `data migrate` make, in
    `$XDG_DATA_HOME/capshelf/repos` or the `--repo-dir` folder
  - the remote clone cache that `add <url>` and `status --check-upstream`
    write, in `$XDG_DATA_HOME/capshelf/remote`
  - the scratch folders, in the system temp folder
  - the `--output` path of `marketplace plugin pack`, and the temporary folder
    beside it

  The pack command has its own check: the output path must be outside the data
  repo. Item and catalog writes in the data repo or a proposal worktree use
  the stricter rule above. Git applies its own rules when it clones, fetches,
  fast-forwards, commits, pushes, adds a worktree, or rewrites the index.

## Marketplace package boundary

Claude managed entries use the data-repo root as their official Git source,
although their explicit `skills` list controls loaded components. Do not keep
secrets or files inappropriate for marketplace consumers in a hosted data
repo.

The native Codex projection and both package formats contain regular files
only: packaging copies only Git-visible selected skill files, refuses
private dotenv files and all symlinks, and validates that generated paths
stay inside the artifact. The full packaging and containment rules are in
[`docs/marketplaces.md`](marketplaces.md). Generated Codex files are derived
state: review and commit them with their source changes, and gate CI with
`capshelf marketplace validate --target codex`.

The common thread: at this layer, delegation beats reinvention. Git hosting
already has identity, permissions, protected branches, required review, and
audit logs that your organization operates and trusts. Capshelf's job is to
make consumption of that reviewed content pinned, explicit, and verifiable —
not to build a parallel, weaker trust system.

## Guidance for teams

Concretely, for a team or org data repo:

1. **Protect the default branch** of the data repo and require PR review for
   all changes. The default branch is what teammates' `update` pulls in; it
   should never be writable without review.
2. **Treat `settings/*`, `mcp/*`, `codex/config/*`, `subagents/*`,
   `plugins/*`, and `pi/extensions/*` changes as privileged.** They configure or contain things
   that execute. Pi extension changes should be reviewed as application code;
   capshelf does not install their dependencies, validate TypeScript, or reload
   Pi. Inspect source before `add`/`promote`, then use `/reload` or restart Pi.
   `keep-local` can intentionally waive pin convergence for an extension but
   does not prevent or sandbox execution; teams requiring exact executable
   provenance should disallow that marker in review. Consider a stricter
   reviewer set (e.g. CODEOWNERS) for those paths than for `skills/*`.
3. **Gate project PRs in CI** with `capshelf status --strict`, which clones
   the declared upstream. This blocks unreconciled drift,
   locks pinning unpushed or orphaned data-repo commits (reported as
   `missing_source_commit`), and stale pins; any of these fails the gate
   with exit code 4.
4. **Review `update` like a dependency bump.** Before bumping pins, inspect
   what changed: `capshelf status` shows update availability,
   `capshelf status <item> --diff` shows content differences, and
   `git log <sourceCommit>..HEAD -- <kind>/<name>` in the data repo shows the
   reviewed commits you are about to adopt. Lock changes land in the project
   PR, where they get a second review.
5. **Mind the Codex trust boundary.** Codex only loads a project's
   `.codex/config.toml` in trusted projects; capshelf surfaces a warning in
   `status` when Codex appears likely to ignore the file. The check runs
   only when the `codex` binary is on `PATH`, and `status --strict`
   deliberately does not fail on it — it is advisory, not a drift state.
   Marking a project trusted in Codex is the moment shared codex/MCP
   fragments become live — do it consciously.
6. **Keep `promote` flowing through review.** The promote mode is a setting
   of each user on each machine, so capshelf cannot enforce `pr` for a team.
   Branch protection on the data repo is the control: a direct push to a
   protected branch fails, and the error names `capshelf config promote-mode
   pr`.

## Reporting vulnerabilities in capshelf

If you find a security issue in capshelf itself (the CLI, its file handling,
its git invocations, or the local `capshelf ui` server), please report it
privately rather than opening a public issue. Use GitHub's private
vulnerability reporting on
[github.com/genged/capshelf](https://github.com/genged/capshelf)
(Security tab → "Report a vulnerability"). That is the only reporting
channel.

Please include the capshelf version (`capshelf --version`), your platform,
and a minimal reproduction. Fixes ship through the normal release channel
(Homebrew tap), and `capshelf self-update` picks them up. The repo-root
[`SECURITY.md`](../SECURITY.md) carries the GitHub-standard policy summary.

Issues in shared item *content* (a malicious skill or fragment in some data
repo) are not capshelf vulnerabilities — report those to the owners of that
data repo, through the same review channel that should have caught them.
