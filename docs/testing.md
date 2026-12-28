# Testing

Capshelf has four test layers and one model layer. Each one owns a
different boundary, and no layer replaces another.

| Layer | Location | What it drives | What it proves |
|---|---|---|---|
| Unit | `tests/` | Pure functions and schemas | Rules, parsing, and edge cases |
| Integration | `tests/` | Modules and the CLI entry point in process | Wiring, fault injection, and coverage |
| Smoke | `scripts/smoke-*.sh` | `bun run src/cli.ts` | Command workflows from source, including `scripts/smoke-remote.sh` for remote skills |
| End-to-end | `e2e/` | One compiled executable | The packaged program a user installs |
| Model | `tla/` | TLC, the TLA+ model checker | Every order of steps of a protocol, inside small bounds |

Every layer needs the web UI bundle, because the CLI entry point imports it.
`bun install` builds it, and `bun run test` and `bun run build` build it
again before they run. `scripts/smoke-ui.sh` and `e2e/scenarios/ui.test.ts`
cover `capshelf ui` with a headless fetch, which proves the served bytes and
the API, not the rendering.

No layer leaves files in the temporary directory after it passes:

- The test preload, `tests/setup.ts`, gives each test file one run
  directory and points `TMPDIR` at it. So the fixtures of the tests and the
  files of the CLI and Git processes they start go there. The directory is
  removed after the file. Set `CAPSHELF_KEEP_TEST_TMP=1` to keep it.
  `KEEP_E2E_TMP=1` keeps it too, because an E2E world lives in it.
- `scripts/smoke-lib.sh` removes the `$TMP` of a smoke script that passes.
  A failing script keeps it and prints its path. Set
  `CAPSHELF_KEEP_SMOKE_TMP=1` to keep it always.
- An E2E world is removed after its test, as described below.

The first three layers run from source. They are fast, and they can inject a
fault at any boundary. They cannot find a build, entry-point, or packaging
fault, because they never run the file the package installs. That is the gap
the E2E layer closes.

Every smoke script sources `scripts/smoke-lib.sh`, which detaches the suite
from terminal input (`exec < /dev/null`). The library passes no flags of its
own: a script that needs consent passes `--yes` at its own destructive call,
and a script written on the assumption that the library supplies it refuses
with exit 3 at the first one. Smoke therefore proves non-interactive behavior
only. Terminal behavior belongs to the E2E pseudo-terminal cells.

`scripts/smoke-older-binary.sh` is the one smoke script that runs a second
capshelf. It extracts the source at tag `v0.13.0` and runs it with this
tree's `node_modules`. This tree's CLI writes a plugin project first. Then
each 0.13 writer must refuse and leave the manifest and both locks byte for
byte. A local clone without the tag skips the script. In CI, a missing tag
fails the script, and the test lane checks out the full history with tags.

## Read reuse regression coverage

Read reuse is the one optimization that can silently change an answer, so
three integration suites count Git reads *and* assert the output and the
failures in the same test. A test that only counted reads would pass while the
command reported the wrong thing.

- `tests/git-read-memo.test.ts` holds the key rules: what is eligible for
  reuse, and what separates two entries.
- `tests/status-read-amplification.test.ts` covers reports and diff
  collections, including injected repository failures and the retry they must
  produce.
- `tests/writer-read-memo.test.ts` covers `apply`, `update`, and `add`, and
  injects faults that reuse could hide: an edit during confirmation, a changed
  HEAD, a blob deleted between invocations, and rollback after a second
  fragment write fails.

Add to these when you move a reuse boundary. The boundary itself is described
in [`docs/architecture.md`](architecture.md).

`tests/git-batch-reads.test.ts` and `tests/git-history-walk.test.ts` compare
each batched read with the read it replaces, on random trees and histories.
To measure a change and to compare the results of two binaries, use the tools
that [`docs/performance.md`](performance.md) describes.

## The end-to-end layer

Every E2E test starts the compiled executable named by `CAPSHELF_E2E_BIN` as a
child process. The harness validates that path before it creates a test world.
There is no fallback: not `bun run src/cli.ts`, not `process.execPath` plus the
entry file, not a `capshelf` on `PATH`, and not an in-process `main()` call. A
run therefore cannot mix packaged and source components.

```bash
bun run e2e          # build dist/capshelf, then run the suite against it
bun run e2e:run      # run the suite against $CAPSHELF_E2E_BIN; never builds
make e2e             # same as bun run e2e
make check           # every layer, with e2e last
```

`bun run e2e:run` never builds, because a release lane points
`CAPSHELF_E2E_BIN` at an extracted release archive. A job that could rebuild
its candidate would no longer be testing the file it publishes.

Both commands run the test files in four worker processes. Set `E2E_JOBS` to
change the number.

### What a test may do

Each test owns one temporary world: its own root, `HOME`, XDG directories,
empty global Git config, repositories, and logs. The child environment is built
from an allowlist rather than copied from `process.env`, so `CAPSHELF_HOME`,
`CODEX_HOME`, `GIT_DIR`, credential helpers, and proxy settings cannot leak in
undeclared.

The allowlist sets `CAPSHELF_NO_SELF_UPDATE=1`. On a terminal, capshelf asks
Homebrew whether an update exists. Each world has a fresh `HOME`, so that check
always misses its cache. It then runs a cold `brew` on every terminal command,
and the result depends on whether the host has Homebrew. The unit tests cover
the startup check.

Four layers stay separate, and every test says which ones it used:

| Layer | Allowed work | What it proves |
|---|---|---|
| Fixture control | Create homes, repositories, remotes, and tool cells | Preconditions only |
| Actor action | Run the compiled CLI, ordinary Git, or a real service | A user or CI workflow |
| Independent observation | Read bytes, modes, links, Git state, and process results | The public result |
| Compatibility action | Use a hosted service or an installed runtime | Provider behavior |

A helper may run an actor's command. It must not write that command's expected
result. A fixture may construct a damaged state for a recovery test, and the
test then says that the state was constructed: it proves recovery, not that an
interruption produces the state.

`e2e/` holds four directories. `e2e/support/` is the harness library: the
world, the command runner, the PTY driver, the network canary, the Git
recorder, and the evidence report. `e2e/harness/` self-tests it, so a harness
fault names the harness instead of surfacing as a scenario that did not prompt.
`e2e/environments/` holds terminal and user-level cells. `e2e/scenarios/`
holds product workflows, including `remote-skill.test.ts`, which drives the
remote-skill workflow against a local bare repository standing in for a host.
It states what stays unproved: GitHub itself, its authentication, and its rate
limits.

Each scenario and environment test prints one `evidence:` line with its labels —
`reproduced-user-workflow`, `modeled-external-step`,
`constructed-recovery-state`, or `real-provider-compatibility` — and names what
stays unproved. Set `CAPSHELF_E2E_REPORT=<path>` to collect those records as
JSON lines.

### Assertions

A test asserts the public contract and independent state: documented exit
codes, semantic `--json` fields, bytes, file types, modes, symlink targets, Git
state, and a final `status --strict` result. It does not rebuild capshelf's
algorithm, and it does not use capshelf's own status or hash output as the only
oracle.

**A test asserts what the documentation promises, not what the binary
currently does.** When the two disagree, the test fails and stays failing until
the product matches. Weakening an assertion to accommodate a known defect —
asserting "it refused" instead of the documented exit code and message —
produces a suite that is green against behavior nobody agreed to, which is the
one outcome worse than having no test. A defect that is not worth fixing is
worth changing the documentation for; either way the assertion tracks the
contract, never the current output.

Two rules apply to every mutating workflow:

- **Safe failure.** A command that refuses must leave an enumerated snapshot of
  owned state byte-identical. The scenario selects which snapshots apply —
  project files, project Git, data repo, bare remote, required absences — and
  there is no catch-all selection.
- **Null second run.** After a successful reconcile, the same command runs
  again. It must exit 0, report `already-current`, write nothing, and leave
  strict status clean.

### Network

The suite uses local bare Git repositories for every fetch, push, and
divergence workflow. It carries no credentials and sets `GIT_TERMINAL_PROMPT=0`,
which stops an interactive prompt but does not stop network access.

A canary measures the real condition and names the lane. When an external
connection fails, the lane is `offline`. When it succeeds, the lane is
`no-credential local-remote` — a weaker, accurate name. Set
`CAPSHELF_E2E_REQUIRE_OFFLINE=1` on a runner that denies non-local egress to
make the denial mandatory instead of measured.

A local bare repository models Git transport and ref advertisement. It proves
nothing about GitHub review, branch protection, or credential helpers. Those
claims need a separate compatibility test against a real provider.

A claim that one command stayed offline needs a different measurement.
`world.git.recordInvocations()` puts a recording `git` on `PATH` for that one
command. The shim logs the argv and then execs the real Git. Exit 0 proves
nothing here, because capshelf reports a failed fetch instead of throwing. A
command that fetched and swallowed the error exits like one that never tried.
`e2e/scenarios/remote-skill.test.ts` measures a bare `update` this way. The run
must record Git, and none of it may be `fetch`, `clone`, or `ls-remote`. A run
that recorded no Git at all measured nothing, so the test fails on that too.

### The README

`e2e/scenarios/readme.test.ts` runs the shell blocks of `README.md` against
the compiled executable. It reads the README when it runs. It does not keep a
copy of the blocks.

- Each scenario runs its blocks in one `bash` session, so `cd` and variables
  carry from block to block. `HOME` is the world home, so `~/code/my-app`
  runs as written.
- A `console` block is a transcript. The test compares the recorded output
  with the real output line by line. Commit IDs, digests, and the home
  directory are wildcards. A digest that the README cuts short with `…`
  matches the full digest.
- A transcript that the README calls shortened must show its lines in order.
  The real output can have more lines. Any other transcript must match the
  whole output.
- A `bash` block has no recorded output. It must exit 0.
- Each scenario names the steps it models. The `share` picker becomes a named
  item, and the edit in `$EDITOR` becomes a script that appends one line.

A separate test fails when a `console` or `bash` block is not run by a
scenario and is not in the skip list. A skipped block has a reason, for
example that it needs the network. So a new README block fails the suite
until a scenario runs it or a reason skips it.

### Debugging a failure

A failed assertion prints the command, working directory, outcome (exit code,
signal, timeout, or spawn failure), stdout, stderr, and a short directory tree.
Known secret values are redacted from every diagnostic field.

By default each world is removed when the test ends. `KEEP_E2E_TMP=1` keeps it
and prints its path:

```bash
KEEP_E2E_TMP=1 CAPSHELF_E2E_BIN="$PWD/dist/capshelf" bun test ./e2e/scenarios/fresh-clone.test.ts
```

Every command has a generous safety deadline. At the deadline the runner sends
`SIGTERM` to the whole process group and waits briefly. It then sends
`SIGKILL`, so a grandchild cannot outlive the test. The deadline is not a
performance assertion.

Some cells need a terminal, because a consent prompt and the pickers behave
differently on one. The picker cells cover the `init`, `add`, `share`, and
`promote` entry points. The consent cells cover two gates. One is the
destructive-change planner. The other is the question a remote skill asks
before it installs content nobody on the team reviewed. Those cells open a
pseudo-terminal through `e2e/support/pty-driver.py`. They need `python3` on
`PATH`, and they fail with that message when it is absent. The captured output
carries terminal echo and CR line endings, so they assert substrings, not exact
bytes.

The driver gives that terminal a window size and turns off carriage-return
translation. A bare pseudo-terminal has neither. Its defaults are not what a
real terminal gives a program.

Without a window size, the terminal reports zero columns. A full-screen prompt
then lays out inside zero columns. It draws one character per line and never
finishes.

With `ICRNL` on, a carriage return arrives as a newline. Node reports those two
as different keys. `Enter` therefore stops being `Enter` for a prompt that
reads raw keys. With the driver's settings, `\r` in an answer means `Enter` for
either kind of prompt. A `\n` still ends a line for a canonical one.

A line-oriented prompt noticed neither default. Both stayed invisible until an
interactive list was tested here.

Each world sets `TERM=dumb`, which keeps line-oriented output deterministic. A
full-screen prompt cannot run on a terminal that declares no capabilities.
capshelf refuses one. A cell that drives such a prompt therefore asks for a
real `TERM` through the command's `env`. One cell keeps the default on purpose,
to hold the refusal.

An answer for a canonical prompt goes into the terminal before the program can
configure it. An answer for a raw-mode prompt cannot. It has no newline, so an
early write leaves it in the terminal's unfinished-line buffer. On macOS the
switch to raw mode discards that buffer. The prompt then draws an empty query
and waits forever. A cell that drives a raw-mode prompt therefore sets
`answerAfterRawMode`, and the driver holds the answer until the program turns
canonical mode off. Either way the keys go in as one burst, so these cells
prove that the keys reach the program and what it does with them. They do not
prove behavior under per-keystroke timing.

An asynchronous pane needs staged input. The PTY helper can wait for one output
substring before it sends the next key group. The promote picker cell uses this
mode to wait for the diff. It then closes the pane and promotes the row.

## Lint

`bun run lint` runs two steps: the format check, and `bun lint --no-script`.
Both tools are built into Bun 1.5. The project has no other linter or
formatter.

### Format

The format check is `bun run format --check`. It writes nothing and exits 1 if
a file needs formatting. `bun run format` runs `bun fmt` on the TypeScript
files under `src/`, `tests/`, `e2e/`, `scripts/`, and `tools/loc-dashboard/`.
`bun fmt` prints what Prettier prints. A `// prettier-ignore` comment keeps the
layout of the statement after it.

### Rules

`bun lint` reads `.oxlintrc.json`, loads the anti-slop plugin in
`tools/oxlint/anti-slop/`, and prints findings in the Oxlint format.
`--no-script` is necessary. Without it, `bun lint` runs the `lint` script of
`package.json`. An error makes the step exit 1. A warning does not.

The config has four groups of rules:

- The Oxlint `correctness` category for the `typescript`, `unicorn`, `oxc`,
  `import`, `react`, and `jsx-a11y` plugins.
- The 15 anti-slop rules. They run in JavaScript. All other rules run
  natively. `bun lint --no-script --doctor` shows the two counts.
- Rules that replace the Biome `recommended` set. Each one has the severity
  that Biome gave it: `error` stays `error`, and `warn` or `info` is `warn`.
- Type-aware rules. `options.typeAware` in the config turns them on. They use
  the type checker of `bun check`. The important ones are
  `typescript/no-floating-promises`, `typescript/no-misused-promises`,
  `typescript/unbound-method`, and `typescript/no-base-to-string`.

To suppress a finding, use `// eslint-disable-next-line <rule> -- <reason>`.

### Rules that are off on purpose

- `typescript/await-thenable` reports `await expect(...).rejects.toThrow()`,
  which is correct code in `bun:test`.
- `typescript/restrict-template-expressions`, `typescript/no-misused-spread`,
  and `typescript/require-array-sort-compare` report code that is correct
  here, such as `[...name]` to read the characters of a string.
- `no-use-before-define` reports a function that is used above its
  definition. TypeScript reports a variable that is used before its
  declaration.
- `prefer-template` reports the multi-line messages that are built with `+`.
- `react/immutability`, `react/purity`, and `react-hooks/exhaustive-deps` are
  for React. The UI is Preact.
- `jsx-a11y/prefer-tag-over-role`, `jsx-a11y/control-has-associated-label`,
  and `jsx-a11y/no-noninteractive-element-interactions` report UI code that
  the Biome accessibility rules accepted.
- `unicorn/prefer-array-flat-map` reports `.filter(...).flatMap(...)`.

### History: Oxlint and Biome

`bun lint` replaced two tools.

It replaced `bun --bun oxlint`. The two were compared on Bun 1.5.0 and Oxlint
1.81.0. They reported the same findings for a file with a known violation of
each anti-slop rule, and for the full tree. The `oxlint` package is not a
devDependency. The `@oxlint/plugins` package stays, because the plugin imports
`defineRule` and `eslintCompatPlugin` from it.

The step has no special memory requirement. This reverses an earlier
conclusion. Oxlint 1.81.0 reserves one anonymous mapping of approximately
6 GiB for each thread when a config has a JS plugin. The default Linux setting
is `vm.overcommit_memory = 0`. With this setting, the kernel refuses that
mapping on a machine with 6 GiB or less of RAM plus swap. Oxlint then stops
before it lints a file. The upstream report is
[oxc issue 20331](https://github.com/oxc-project/oxc/issues/20331). The
workaround was `sudo sysctl vm.overcommit_memory=1`, or more swap. `bun lint`
does not make that reservation. It passes on a machine with 3.9 GB of RAM, no
swap, and `vm.overcommit_memory = 0`, where Oxlint stops.

It also replaced Biome 2.4.16, which ran its `recommended` lint rules and
formatted the same TypeScript files. The move to `bun fmt` changed the layout
of 34 files. The move is not lossless. Biome had 203 active rules. 30 of
them are for CSS or GraphQL, which Biome did not read here. The bad examples
from the Biome documentation for the other 173 rules were linted with the
final config:

- For 151 rules, `bun lint` reports each example. The finding does not always
  come from the equivalent rule.
- For 16 rules, it reports some of the examples.
- For 5 rules, it reports none: `noSvgWithoutTitle`,
  `useFocusableInteractive`, `noFlatMapIdentity`, `useFlatMap`, and
  `useGoogleFontDisplay`.
- `noWith` has no example that is valid in a TypeScript module.

Biome reported nothing on the tree before the move, so no known defect is
without a rule. No rule was added for a problem that the TypeScript compiler reports, such as
a redeclared name or unreachable code. `bun check` reports those. `bun lint` has no language server in Bun 1.5.0, so an editor shows
no lint findings.

## The model layer

`tla/` holds TLA+ models of protocols where the order of steps decides the
result. Examples are locks, saves that merge, file moves that can fail part
way, and Git branches that two processes change. A test runs one order of steps. TLC
runs every order of steps, inside the bounds of a config, such as 3
processes and 2 crashes. A model does not prove that the code matches it. A
test proves that, so a bug that a model finds gets a test that reproduces it
with the real code.

```text
tla/
  CloneLock.tla              one spec per protocol
  configs/CloneLock.code.cfg one config per claim: constants and invariants
  models.json                the claim of each config, and the source
                             files that each spec covers
scripts/check-tla.ts         runs TLC and compares each result with its claim
```

Each check in `tla/models.json` has a role:

| Role | Expect | Meaning |
|---|---|---|
| `code` | `holds` | The model of the code as it is. A violation is a bug |
| `old-code` | `violates` | The code before a fix. The model must still find the bug |
| `open-bug` | `violates` | A bug in the code that is not fixed yet |
| `limit` | `violates` | A documented limit that the code accepts |
| `rejected-design` | `violates` | A design without one of its rules. The rule is needed |
| `candidate-fix` | `holds` | A fix that is not in the code yet |

A check that expects a violation shows that the invariants of the model can
fail. Without one, an edit that makes the invariants always true leaves every
check passing. So every model must have at least one, and the runner refuses
a model without one.

Run the models:

```sh
bun run check:tla                       # every check, about 50 s
bun scripts/check-tla.ts --changed main # the models that cover files changed since main
bun scripts/check-tla.ts --model CloneLock
bun scripts/check-tla.ts --list         # the models and the files they cover
```

TLC needs Java 11 or later. The runner downloads the TLC jar that
`tla/models.json` pins, checks its SHA-256, and keeps it in
`~/.cache/capshelf-dev/`. `CAPSHELF_TLA2TOOLS_JAR` names a jar to use
instead, which must have the same SHA-256. TLC writes its state files to a
temporary folder, which the runner removes. The runner exits 1 when a result
differs from its claim and prints the TLC trace. It exits 2 when Java or the
jar is missing, or when the jar does not have the pinned SHA-256. It also exits 2 when `tla/models.json` and the files
disagree. Examples are a spec or a config that is not listed, and a covered
file that does not exist.

Time: each TLC run starts a JVM, which takes about 0.9 s. On a VM with 2
CPUs, the 21 checks take about 50 s. The runner starts up to 4 TLC runs at
the same time. Keep each config under 10 s. A larger bound belongs in a
local run, not in a committed config.

When you change a file that a model covers, run the models with
`--changed`. If the change alters the steps that a model describes, change
the spec in the same commit. When you fix an open bug, change its `code`
config to the fixed behavior, with role `code` and expect `holds`. Keep the
old behavior as an `old-code` check, so the model must still find the bug.

To add a model:

1. Write the spec. Each `await` in the source is a separate step, because
   another process can run between two awaits. Name the source functions in
   the header comment, not line numbers.
2. Write one config for the code as it is. If you know a bug or a fix, add a
   config with a switch for it.
3. Add the spec and its checks to `tla/models.json`, with `covers`.
4. Read each violation trace and decide if it is a bug or a flaw in the
   model. Change the invariant only when the trace shows a flaw in the
   model, and record why.
5. Reproduce each bug with the real code in a test that fails before the
   fix.

### The TLC pin

The pin names a TLC 1.8.0 build. TLC rebuilds the jar of its 1.8.0 release
on each commit to its master branch. The new jar replaces the old one at the
same URL. So the pin does not name the TLC release. It names a copy of
one build on a release of this repository, with the tag
`tlc-<version>-<commit>`. Each copy is a pre-release, so it never becomes the
latest capshelf release. The pin has four fields:

| Field | Value |
|---|---|
| `version` | The TLC release, for example `1.8.0` |
| `commit` | The TLC commit that the jar was built from |
| `url` | The copy on the release of this repository |
| `sha256` | The SHA-256 of the jar |

The workflow `.github/workflows/tlc-upgrade.yml` runs
`scripts/tlc-upgrade.ts` each Monday, and on demand. When TLC has a new build,
the job does these steps:

1. It checks that the jar has the digest that GitHub records for the TLC
   release file. It also checks that the jar was built from a commit on TLC
   master. If a check fails, the job fails and changes nothing.
2. It uploads the jar to a new release of this repository.
3. It opens a pull request that changes only the pin, and closes an older
   upgrade pull request.
4. It starts the Test workflow on the branch of the pull request.

Merge the pull request to upgrade TLC. The TLA+ models job of that Test run
runs every check on the new jar, and its result shows on the pull request. Close the pull request to keep the
current TLC. The job then deletes the copy, and it opens a pull request again
only for a newer build. The copies of merged pull requests stay, because old
commits pin them.

The job needs no secret. A pull request that the workflow token opens
starts no workflow, but a `workflow_dispatch` that the token sends does. So
step 4 starts the Test workflow, and the job needs the `actions: write`
permission. GitHub also makes a `pull_request` run that waits for approval.
You can leave it, because the dispatched run checks the same commit.

`bun scripts/tlc-upgrade.ts --dry-run` does the checks of step 1 and changes
nothing. `--local` does steps 1 and 2 and writes the pin to
`tla/models.json`. It needs a token that can upload release files.

## Continuous integration

The pull-request lane type-checks, runs the unit and smoke suites, builds
`dist/capshelf`, and then runs the E2E suite against that exact file. A
separate lint job in the same workflow runs the format check and `bun lint`.
A models job runs `bun run check:tla` with Java 21. It caches the TLC jar by
the hash of `tla/models.json`. A weekly workflow looks for a new TLC build.
See "The TLC pin".

A release needs two things for the same commit: a version tag, and a
successful Test run. Only same-repository `push` and `workflow_dispatch` runs
count, because a pull-request run checks out the commit merged into its base
and so says nothing about the commit a tag points at.

The two can arrive in either order, and the Release workflow waits rather than
fails:

```text
Tag first  -> defer -> Test completes -> release
Test first -> no tag -> tag arrives   -> release
```

Deferring holds no runner open. A successful Test completion starts a new
Release run, supplies the tested SHA, and the workflow looks for version tags
pointing at it. A commit with no Test run at all also defers: push it to
`main`, or start Test manually on a ref that points to it.

Release jobs share a concurrency group per resolved tag, so a duplicate
request cannot publish twice. A request whose tag is already published skips
validation and packaging, and a draft release resumes.

An eligible release repeats the source tests, builds each candidate archive,
and validates it on a matching native runner before publication: checksum,
`capshelf --version`, and the E2E suite against the extracted file. Build and
validation check out the pinned SHA, and publication re-checks that the tag
still points at it. Only the publish job can write capshelf releases. The
TLC upgrade job writes `tlc-*` pre-releases, whose tags the Release workflow
ignores.

GitHub only delivers the completion event for a workflow on the default
branch, so a change to this coordination must reach `main` before anything
relies on it. See the
[`workflow_run` documentation](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run).

A run on `main` is never cancelled by a later push: pushes group by commit,
so each one is independent. Grouping them by branch would not be enough,
because a *queued* run is cancelled when a newer run joins its group — rapid
pushes would keep the first and the last and discard everything between. Note
that one push carrying several commits is still one run, on the tip: the
commits under it receive no Test run from that push. A release for one of
those commits defers until it has a successful eligible run.

One lane defines "does this commit work": `.github/workflows/test-lane.yml`.
The pull-request lane calls it, the release calls it before packaging, and a
scheduled canary calls it with the newest Bun — so those three cannot drift
apart.

One Bun version is declared in `package.json#packageManager`. In CI,
`.github/actions/bun-toolchain` installs that version and then asserts which
version arrived. The assertion is necessary because setup-bun falls back to the
newest Bun when it cannot read the declared version. It only writes a warning,
and a warning does not fail a job.

Bun itself ignores `packageManager`, so a local run uses the first `bun` on
PATH. To prevent this, `bun run test`, `bun run build`, and `bun run e2e:run`
first run `scripts/check-bun-version.ts`. `bun run e2e` gets the check through
`bun run build`. On a different Bun, the check stops the command before any
test starts. The message names both versions and gives two ways to get the
declared one:

```sh
npx -y bun@<declared> run test
curl -fsSL https://bun.sh/install | bash -s "bun-v<declared>"
```

To run on a different Bun on purpose, set `CAPSHELF_ANY_BUN=1`. The test lane
sets it when its caller names a Bun version, so the scheduled canary can test
the newest Bun.

One file declares the release platforms: `scripts/release-platforms.json`. The
packaging script builds from it and the validation matrix is derived from it,
so an archive cannot exist without a native runner to prove it works. The
packaging script also counts what it built against what the file declares, so
a runner cannot exist without its archive either. The v0.10.0 release failed
in that direction: a shell read loop dropped the last platform in the file,
and the gap surfaced only as a validation job that could not find its
candidate. `tests/release-packaging-script.test.ts` runs the real script with
only `bun build --compile` stubbed, so the platform list stays under test.

The two release gates are shell scripts with their own tests
(`tests/release-gate-scripts.test.ts`), not logic embedded in YAML:
`require-green-test-run.sh` and `require-unmoved-tag.sh`.

`tests/release-coordination.test.ts` runs those scripts against GitHub API
fixtures, covering both event orders, duplicate requests, pagination, and API
failures. It states what stays unproved: GitHub's own event delivery and its
concurrency scheduler.
