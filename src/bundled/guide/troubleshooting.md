# Troubleshooting

- `no data repo configured`: with a declared `dataRepoUpstream`, capshelf clones it itself. The error then shows Git's clone error, usually network or access. Without one, ask the user for the URL and run `capshelf data upstream <url>`.
- `capshelf is already initialized for this machine`: use `capshelf data upstream <url>`, `capshelf data migrate`, or `capshelf update`. Do not delete
  `.capshelf/local.json` to route around the state boundary. The one exception
  is a genuinely half-initialized project: `init` refuses while `apply` reports
  `(no items tracked)`. `local.json` is init's last write, so a current
  capshelf never leaves that state; if an older one did, delete
  `.capshelf/local.json` and re-run `capshelf init`. The re-run adopts a
  leftover system item only when its content matches the running binary
  exactly; otherwise it refuses and names the path, and deleting that directory
  is safe because `init` reinstalls system items from the binary.
- `could not determine a portable data repo upstream`: the deprecated path binding has a clone with no usable `origin`. Use `capshelf init --new local` or `capshelf init --data <url>` instead.
- `data repo at <path> is bound to the wrong upstream`: the project now names another data repo. Following it is the user's trust decision: `capshelf data migrate` asks. Or change committed state with `capshelf data upstream <url>`.
- `the capshelf data repo clone has changes that no command made`: someone edited capshelf's own clone. Show the user the named paths. The hint prints the Git commands that drop them.
- `not pushing ... without consent`: your session has no terminal. Show the user the change, and pass `--yes` only after they agree.
- `data repo has uncommitted metadata changes: <item>/.capshelf.yml` — commit the sidecar in the data repo; no item content is at risk.
- `missing_source_commit` in `status`: the locked `sourceCommit` is unreachable in the data repo (unpushed in another clone, or squash-orphaned after a merged proposal). With the capshelf-owned clone, `status` and `apply` already fetched. Fix a squash-orphaned pin with `capshelf update <item>`. If the commit only exists in another clone from an older capshelf, run `capshelf data migrate` there.
- `this project's lock is version <n>; <verb> writes lock version 5`: the
  project predates lock version 5. Run `capshelf lock migrate --dry-run`, then
  `capshelf lock migrate`. Never hand-edit the lock's `version` field to route
  around it.
- `lock version 5 is newer than this capshelf supports`: the binary is older
  than the project's lock. Upgrade it (`capshelf self-update`, or
  `brew upgrade capshelf`). Never downgrade the lock.
- `this project's skills/capshelf is from an older capshelf`: the binary is
  newer than the skill that the project committed. Tell the user. Run
  `capshelf update skills/capshelf` when they agree, and tell them to commit
  the changed files.
- `updated skills/capshelf to match this capshelf`: a write command replaced
  an older skill. Tell the user to commit the files that the message names.
- `this project's skills/capshelf is from an older capshelf and has local
  edits`: show the user the edits with the command that the message names.
  Do not pass `--discard-local` without their permission.
- `this project's skills/capshelf is newer than this capshelf`, or `not
  replacing skills/capshelf with an older version`: the binary is older than
  the project. Ask the user to upgrade capshelf. Do not pass `--yes` to
  restore the older skill.
- `declares "shelves": this project uses multi-shelf federation`: an older
  capshelf read a project that holds a plugin. Upgrade capshelf. Do not
  remove the `shelves` key.
- `not installing plugins/<name> without consent`, `not moving plugins/<name>
  to project scope without consent`, or `not updating plugins/<name> without
  consent`: a plugin consent point. Show the `runs` block to the user and ask
  before you pass `--yes`.
- `.agents/skills/<name> is already installed by <owner>`: a skill and a
  plugin with one name cannot share a project. Show the printed switch to the
  user. Do not delete the folder.
- `not installing skills/<name> without consent` — the run has no terminal, or
  it is `--json`. Do not add `--yes` yourself. Show the user
  `capshelf add <url> --list` and the skill's text, then ask.
- `not <verb> skills/<name> — it is a remote skill` — the verb owns shelf
  items only. Offer `capshelf share skills/<name> --adopt` or
  `capshelf rm skills/<name>`; there is no third answer.
- `skills/<name> is already pulled from a different repository` — remove it
  first, or install the new one under another name with `--as`.
- `the URL carries a credential` — take the token out of the URL and let the
  git credential helper supply it. Capshelf refuses rather than write it into
  the cache clone's config.
- `no clone cache on this machine` under a `remote/` row — the machine lost the
  clone, so the installed files cannot be compared with the pin. Re-create it
  with `capshelf status --check-upstream`.
- `⚠ also tracked in your shelf as data/skills/<name>` — an adopt did not
  finish and the skill has two owners. Complete it:
  `capshelf share skills/<name> --adopt`.
- `git is required but was not found on PATH` — install Git or fix `PATH`.
- `not a git repository: <path>` — data repos must be git repos (`sourceCommit` provenance); `git init` it first.
- `⚠ <item>: invalid .capshelf.yml … — metadata ignored` — the item still works; fix the sidecar in the data repo when convenient.
