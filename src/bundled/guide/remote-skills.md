# Remote skills (`capshelf add <url>`)

`capshelf add <url>` installs a skill from any Git repository, not only from
your shelf. Nobody on your team reviewed that content. Treat a remote skill as
third-party code. Treat the install like adding a dependency.

```text
  ┌────────────────────┐        ┌────────────────────┐      ┌────────────────────┐
  │ owner/repo         │ ─────► │ clone cache        │ ───► │ .agents/skills/pdf │
  │   skills/pdf/      │        │ one per repository │      │ + remotes.lock.json│
  └────────────────────┘        └────────────────────┘      └────────────────────┘
   outside repository            machine state               this project
   nobody reviewed it            add <url> fetches here      local scope, gitignored
                                                                      │
                                                       share --adopt  │
                                                                      ▼
                                                             your shelf: skills/pdf
```

The record is `.capshelf/remotes.lock.json`. It is gitignored, and `add <url>`
also writes the install path into `.git/info/exclude`. A teammate who clones
the project gets neither the files nor the record. The project lock is
untouched, so a remote skill never migrates a project.

| command | effect |
|---|---|
| `add <url> [--as <name>] [--ref <ref>] [--path <subpath>]` | resolve, print the facts, ask once, install, record |
| `add <url> --plugin` | install the repository root as a whole plugin |
| `add <url> --list` | print the repository's skills and exit 0; write nothing |
| `status` | a `remote/` group, one row per remote skill, with the upstream, the ref, the pin, and the date of the last check |
| `status --check-upstream` | fetch every tracked repository, record the check, and report which pins moved |
| `update skills/<name>` | move the pin to what the cache already holds, then apply. No network |
| `share skills/<name> --adopt` | transfer ownership into your shelf and release the remote row |
| `rm skills/<name>` | remove the install and the record |

Supported URL forms are `https://host/owner/repo`,
`ssh://git@host/owner/repo`, `git@host:owner/repo`, and
`file:///path/to/repo.git`. A browser URL with `/tree/<ref>/<path>` or
`/blob/<ref>/<path>` also works — capshelf splits the ref from the subpath. A
bare `owner/repo` shorthand is refused, and so is a URL that carries a
credential: `git clone` would write it into the cache clone's config.

**Consent covers a commit, not a row.** The prompt prints the repository, the
commit, the subpath, the install path, the file list with sizes, the
description, and the license finding. Then it asks once. Without a terminal —
which includes every `--json` run — `add` refuses with exit 3, and `--yes` is
the only thing that answers the question. **Read `add <url> --list` and the
skill's own text to the user before you pass `--yes`.**

**A named `capshelf update skills/<name>` asks again** before it accepts new
upstream content. A bare `capshelf update` moves no remote pin at all. It
lists the rows it left alone, because a routine sweep must not accept
third-party content. `rm` of a remote skill goes through the same
destructive-change consent as any other removal.

Discovery reads at the resolved commit. Capshelf looks for `SKILL.md` at the
repository root and under `skills/`, `.claude/skills/`, and `.agents/skills/`.
A repository that holds a root `SKILL.md` **and** subdirectory skills is
ambiguous. Capshelf prefers neither. It offers both. Without a terminal the
command refuses and names `--list` and `--path`. Answer it with `--path
<subpath>`, not with a guess. A catalog of plugins that each hold
`.claude-plugin/plugin.json` offers whole plugins, so the refusal counts
plugins, for example `3 plugins found`. Name a plugin directory with
`--path` to install that plugin.

A plugin repository groups skills under a plugin directory. `add <url>
--list --json` reports `usesPluginParts` for each plugin skill: the parts
outside the skill directory it reads or calls. Read this before you install.
A skill-only install never copies those parts. The skill can fail, or run
with less than it expects, without them. Tell the user which parts it
leaves out before you pass `--yes`.

To install the whole plugin instead, name the plugin directory:
`capshelf add <url> --path plugins/<plugin>`. The directory must hold
`.claude-plugin/plugin.json`. The prompt adds the `runs` block. See
`capshelf agent-guide plugins`.
`share plugins/<name> --adopt` moves it onto the shelf, in local scope by
default. A license at the repository root stays behind, and the adopt
warns about it.

After any adopt, of a skill or a plugin, capshelf does not follow the
upstream. `status --check-upstream` no longer lists the item. To take a newer
upstream version, the user copies it into the installed item by hand and
promotes it.

Each repository is cloned once, to
`$XDG_DATA_HOME/capshelf/remote/<host>/<owner>/<repo>`. A later `add <url>`
against a repository the machine already holds fetches it first. The commit in
the prompt is therefore the one the upstream has now. A fetch that fails warns
and pins from the cache, which keeps `add` usable offline. `apply` and
`update` refuse when the cache is absent and name `capshelf status
--check-upstream`, which re-creates it. That re-created clone uses the
normalized `https` identity, because that is the only form the record holds.
Re-cache a repository that needs SSH by running `capshelf add <ssh-url>` again.

**A remote skill cannot be promoted.** Its upstream is a repository nobody on
your team can publish to. `promote`, `move`, `keep-local`, `revert`, and a
`share` without `--adopt` each refuse it and name `capshelf share
skills/<name> --adopt`. That flag copies the installed bytes into your shelf,
records `upstream`, `upstreamCommit`, and `upstreamPath` in the item's
`.capshelf.yml`, and releases the remote row last. After the adopt the item is
an ordinary data item. The adopt lands in local scope, like every other skill
share without `--to`. `--to project` commits the item to the project as well,
so it drops the `.git/info/exclude` line that `add <url>` wrote.

Capshelf does not review a remote skill. There is no registry, no signing, and
no scanning. The prompt prints the facts and asks once. That is the whole
control.
