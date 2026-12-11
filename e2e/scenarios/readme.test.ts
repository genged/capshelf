import { expect, test } from "bun:test";
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CommandResult } from "../support/command";
import { expectExit } from "../support/assertions";
import { declareEvidence } from "../support/report";
import { E2E_TEST_TIMEOUT_MS, type World, withWorld } from "../support/world";

const SCENARIO = "readme";
const README_PATH = join(import.meta.dir, "..", "..", "README.md");

/**
 * The README is the artifact under test. Every `console` and `bash` block in
 * it is either run by a scenario below or skipped with a reason, and the
 * coverage test fails on a block that is neither. A new block therefore cannot
 * go unchecked.
 *
 * The blocks run in one `bash` session per scenario, with `HOME` set to the
 * world home. The README writes `~/code/my-app` and `~/agent-config`, so its
 * lines run as written. `capshelf` on that session's `PATH` is a symlink to
 * the compiled executable under test.
 */

interface Block {
  /** 1-based line of the opening fence. */
  line: number;
  tag: string;
  body: string;
}

function readmeBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let open: { line: number; tag: string; body: string[] } | null = null;
  for (const [index, line] of text.split("\n").entries()) {
    if (open === null) {
      const fence = /^```(\S*)\s*$/.exec(line);
      if (fence) open = { line: index + 1, tag: fence[1] ?? "", body: [] };
    } else if (/^```\s*$/.test(line)) {
      blocks.push({
        line: open.line,
        tag: open.tag,
        body: open.body.join("\n"),
      });
      open = null;
    } else {
      open.body.push(line);
    }
  }
  if (open !== null) {
    throw new Error(`README.md: the fence at line ${open.line} never closes`);
  }
  return blocks;
}

/** Blocks a test must run or skip. `text` blocks are not commands. */
function checkedBlocks(blocks: readonly Block[]): Block[] {
  return blocks.filter((block) => block.tag !== "text");
}

/** The one checked block that contains `match`. */
function findBlock(blocks: readonly Block[], match: string): Block {
  const found = checkedBlocks(blocks).filter((block) =>
    block.body.includes(match),
  );
  if (found.length !== 1) {
    throw new Error(
      `README.md: ${found.length} blocks contain ${JSON.stringify(match)}, expected exactly 1${
        found.length > 0
          ? ` (lines ${found.map((b) => b.line).join(", ")})`
          : ""
      }`,
    );
  }
  const [block] = found;
  if (block === undefined) throw new Error("unreachable");
  return block;
}

/**
 * A block of alternatives has a shared prefix, a blank line, then one command
 * group per alternative. Each group after the first starts with a `# or` line.
 */
interface Alternatives {
  prefix: string;
  options: string[];
}

function splitAlternatives(block: Block): Alternatives {
  const blank = block.body.indexOf("\n\n");
  if (blank < 0) {
    throw new Error(
      `README.md line ${block.line}: an alternatives block needs a blank line after its shared prefix`,
    );
  }
  const options: string[][] = [[]];
  for (const line of block.body.slice(blank + 2).split("\n")) {
    if (/^# or\b/.test(line)) options.push([]);
    options.at(-1)?.push(line);
  }
  return {
    prefix: block.body.slice(0, blank),
    options: options.map((lines) => lines.join("\n")),
  };
}

interface Step {
  /** A substring that exactly one README block contains. */
  match: string;
  /**
   * Exact line replacements, each for a step the test cannot take as written.
   * Every `from` must be a whole line of the block, so a README edit to that
   * line fails here instead of being skipped silently.
   */
  replace?: readonly (readonly [from: string, to: string])[];
  /**
   * The README says this transcript is shortened. Each recorded output line
   * must then appear, in order, in the command's real output. Without it, the
   * recorded output must be the whole output.
   */
  shortened?: boolean;
  /** Run the shared prefix and this one alternative of the block. */
  alternative?: number;
}

interface Scenario {
  name: string;
  property: string;
  /** Preconditions that the README prose states but no block creates. */
  setup?: (world: World) => Promise<void>;
  /** Where the session starts, relative to HOME, when the prose puts the reader in a project. */
  cwd?: string;
  steps: readonly Step[];
  /** Independent observation after the session, for a block with no recorded output. */
  verify?: (world: World) => Promise<void>;
  modeledSteps?: readonly string[];
}

/** One unit of the generated session script. */
interface Unit {
  block: Block;
  /** What runs. */
  script: string;
  /** For a transcript command: the output the README records. */
  expected?: { lines: string[]; shortened: boolean };
}

function stepUnits(blocks: readonly Block[], step: Step): Unit[] {
  const block = findBlock(blocks, step.match);
  let body = block.body;
  if (step.alternative !== undefined) {
    const { prefix, options } = splitAlternatives(block);
    const option = options[step.alternative];
    if (option === undefined) {
      throw new Error(
        `README.md line ${block.line}: no alternative ${step.alternative}; the block has ${options.length}`,
      );
    }
    body = `${prefix}\n${option}`;
  }
  for (const [from, to] of step.replace ?? []) {
    const lines = body.split("\n");
    const index = lines.indexOf(from);
    if (index < 0) {
      throw new Error(
        `README.md line ${block.line}: the block has no line ${JSON.stringify(from)} to replace`,
      );
    }
    lines[index] = to;
    body = lines.join("\n");
  }

  if (block.tag === "bash") return [{ block, script: body }];
  if (block.tag !== "console") {
    throw new Error(
      `README.md line ${block.line}: cannot run a block tagged ${JSON.stringify(block.tag)}`,
    );
  }

  // A transcript: `$ ` starts a command, `# ` is a comment, and any other line
  // is output of the command above it.
  const units: Unit[] = [];
  for (const line of body.split("\n")) {
    if (line.startsWith("# ") || line === "#") continue;
    if (line.startsWith("$ ")) {
      units.push({
        block,
        script: line.slice(2),
        expected: { lines: [], shortened: step.shortened === true },
      });
    } else {
      const current = units.at(-1);
      if (current?.expected === undefined) {
        if (line.trim() === "") continue;
        throw new Error(
          `README.md line ${block.line}: output line ${JSON.stringify(line)} comes before any command`,
        );
      }
      current.expected.lines.push(line);
    }
  }
  return units;
}

const SEPARATOR = "\u001e";

/**
 * One `bash` session for the whole scenario, so `cd` and variables carry from
 * block to block as they do in the reader's terminal. `set -e` stops the
 * session at the first command that fails, and the markers name the unit.
 */
function sessionScript(units: readonly Unit[]): string {
  const parts = ["set -e"];
  units.forEach((unit, index) => {
    parts.push(
      `printf '${SEPARATOR}begin ${index}${SEPARATOR}\\n'`,
      `{\n${unit.script}\n} 2>&1`,
      `printf '${SEPARATOR}end ${index}${SEPARATOR}\\n'`,
    );
  });
  return `${parts.join("\n")}\n`;
}

/** Output of each unit, keyed by index. A unit that never ended is absent. */
function unitOutputs(stdout: string): Map<number, string> {
  const outputs = new Map<number, string>();
  const pattern = new RegExp(
    `${SEPARATOR}begin (\\d+)${SEPARATOR}\\n([\\s\\S]*?)${SEPARATOR}end \\1${SEPARATOR}\\n`,
    "g",
  );
  for (const match of stdout.matchAll(pattern)) {
    outputs.set(Number(match[1]), match[2] ?? "");
  }
  return outputs;
}

/**
 * Values that differ on every machine or every run: the home directory, Git
 * commit IDs, and content digests. The README shows the capture machine's home
 * and abbreviates a long digest with `…`. Everything else must match: verbs,
 * flags, labels, glyphs, columns, and line order.
 */
function normalize(line: string, home: string): string {
  return line
    .split(home)
    .join("~")
    .replace(/\/(?:home|Users)\/[^/\s]+/g, "~")
    .replace(/\b(?=[0-9a-f]*[0-9])[0-9a-f]{7,64}\b…?/g, "<hex>")
    .trimEnd();
}

function compareOutput(
  unit: Unit,
  actual: string,
  home: string,
): string | null {
  const expected = unit.expected;
  if (expected === undefined) return null;
  const want = expected.lines.map((line) => normalize(line, home));
  const got = actual.split("\n").map((line) => normalize(line, home));
  while (got.at(-1) === "") got.pop();

  if (!expected.shortened) {
    if (want.join("\n") === got.join("\n")) return null;
    return `the README records this output:\n${want.join("\n")}\nthe command printed:\n${got.join("\n")}`;
  }
  let cursor = 0;
  for (const line of want) {
    if (line === "") continue;
    const index = got.indexOf(line, cursor);
    if (index < 0) {
      return `the README line ${JSON.stringify(line)} is not in the output after line ${cursor}.\nthe command printed:\n${got.join("\n")}`;
    }
    cursor = index + 1;
  }
  return null;
}

function describeUnit(unit: Unit): string {
  return `README.md block at line ${unit.block.line}:\n${unit.script}`;
}

async function runScenario(
  world: World,
  cwd: string,
  units: readonly Unit[],
): Promise<void> {
  const bin = join(world.root, "bin");
  await mkdir(bin, { recursive: true });
  await symlink(world.binary, join(bin, "capshelf"));

  // The reader's edit in their editor. The appended line is the input; the
  // transcript's diff line is what the test checks.
  const editor = join(bin, "readme-editor");
  await writeFile(
    editor,
    "#!/bin/sh\nprintf -- '- parameterized queries assumed; flag every f-string in a query\\n' >> \"$1\"\n",
  );
  await chmod(editor, 0o755);

  const script = join(world.root, "readme-session.sh");
  await writeFile(script, sessionScript(units));
  const result: CommandResult = await world.run(
    cwd,
    ["bash", "--noprofile", "--norc", script],
    {
      env: { PATH: `${bin}:${world.env.PATH}`, EDITOR: editor },
      timeoutMs: 150_000,
    },
  );

  const outputs = unitOutputs(result.stdout);
  units.forEach((unit, index) => {
    const output = outputs.get(index);
    if (output === undefined) {
      throw new Error(
        `this README step failed or never ran\n${describeUnit(unit)}\n${world.describe(result)}`,
      );
    }
    const mismatch = compareOutput(unit, output, world.home);
    if (mismatch !== null) {
      throw new Error(`${describeUnit(unit)}\n${mismatch}`);
    }
  });
  expectExit(result, 0);
}

const SECURITY_REVIEW = `---
name: security-review
description: Review a change for security defects such as SQL injection.
---

Check every query that the change touches.
`;

/**
 * The state the loop transcript starts from: "my-app already has
 * security-review", and other-app uses the same data repo.
 */
async function twoProjectsOneSkill(world: World): Promise<void> {
  const data = await world.git.createDataRepo({
    name: "home/agent-config",
    origin: "https://example.invalid/agent-config.git",
    skills: { "security-review": SECURITY_REVIEW },
  });
  for (const name of ["my-app", "other-app"]) {
    const project = await world.git.createProject(`home/code/${name}`);
    expectExit(await world.capshelf(project, ["init", "--data", data]), 0);
  }
  expectExit(
    await world.capshelf(world.path("home", "code", "my-app"), [
      "add",
      "security-review",
    ]),
    0,
  );
}

function mergeTarget(world: World): string {
  return world.path(
    "home",
    "code",
    "my-app",
    ".agents",
    "skills",
    "security-review",
    "SKILL.md",
  );
}

const PUSH_QUESTION_MODELED =
  "the question before a push is answered with --yes, because the session has no terminal";
const HOSTED_REMOTE_MODELED =
  "the GitHub repository is a local bare repository with one commit, so the session never contacts GitHub";

const PICKER_MODELED =
  "the `capshelf share` picker selection is replaced by naming the item; e2e/environments/pty-picker.test.ts covers the picker";
const EDITOR_MODELED =
  "the reader's edit in $EDITOR is a script that appends one line";

const LOOP_EDIT =
  '$EDITOR "$(capshelf get-path security-review)/SKILL.md"\ncapshelf status security-review --diff';

const SCENARIOS: readonly Scenario[] = [
  {
    name: "loop transcript",
    property:
      "the add, edit, promote, and update-available transcript prints what the README records",
    setup: twoProjectsOneSkill,
    steps: [
      { match: "# my-app already has security-review.", shortened: true },
      { match: 'capshelf search "sql injection"' },
    ],
    modeledSteps: [EDITOR_MODELED],
  },
  {
    name: "two-minute trial",
    property:
      "the trial runs in order on a project with no capshelf, and its status prints what the README records",
    setup: async (world) => {
      await world.git.createProject("home/code/my-app");
    },
    steps: [
      { match: "capshelf ls --user" },
      { match: "mkdir -p .agents/skills/hello\nprintf" },
      {
        match: "capshelf init --new local\ncapshelf share",
        replace: [
          [
            "capshelf share       # mark the skills this project already has, then press enter",
            "capshelf share skills/hello --yes",
          ],
        ],
      },
      // The Pi estimate counts the absolute path of each skill, so its line
      // depends on HOME. The README leaves it out and says so.
      { match: "$ capshelf status\n", shortened: true },
    ],
    modeledSteps: [PICKER_MODELED, PUSH_QUESTION_MODELED],
  },
  {
    name: "install and set up",
    property:
      "step 3 of the setup runs in order against a data repo URL, and each share pushes to it",
    setup: async (world) => {
      const project = await world.git.createProject("home/code/my-app");
      await world.git.writeFiles(project, {
        ".agents/skills/security-review/SKILL.md": SECURITY_REVIEW,
      });
      const remote = await world.git.createBareRemote(
        "home/remotes/agent-config.git",
      );
      const seed = await world.git.createDataRepo({
        name: "seed-agent-config",
        origin: remote.url,
      });
      expectExit(
        await world.git.run(seed, ["push", "-q", "origin", "main"]),
        0,
      );
    },
    steps: [
      {
        match:
          "capshelf init --data https://github.com/YOUR_ACCOUNT/agent-config",
        replace: [
          [
            "capshelf init --data https://github.com/YOUR_ACCOUNT/agent-config",
            "capshelf init --data file://$HOME/remotes/agent-config.git",
          ],
        ],
      },
      {
        match: "capshelf share skills/security-review --to project",
        replace: [
          [
            "capshelf share skills/security-review --to project \\",
            "capshelf share skills/security-review --yes --to project \\",
          ],
        ],
      },
      {
        match: "cat > .agents/skills/hello/SKILL.md <<'EOF'",
        replace: [
          [
            'capshelf share skills/hello --to project -m "add hello skill"',
            'capshelf share skills/hello --yes --to project -m "add hello skill"',
          ],
        ],
      },
    ],
    modeledSteps: [HOSTED_REMOTE_MODELED, PUSH_QUESTION_MODELED],
  },
  ...[0, 1, 2].map(
    (alternative): Scenario => ({
      name: `edit, then alternative ${alternative}`,
      property:
        "an edit shows as drift, and each documented way to resolve it runs without error",
      setup: twoProjectsOneSkill,
      cwd: "code/my-app",
      steps: [{ match: LOOP_EDIT, alternative }],
      modeledSteps: [EDITOR_MODELED],
    }),
  ),
  {
    name: "merge an edit with a newer shelf version",
    property:
      "update --merge keeps the local edit and takes the newer version, then the installed diff view runs",
    setup: async (world) => {
      await twoProjectsOneSkill(world);
      const installed = mergeTarget(world);
      await writeFile(
        installed,
        `${await readFile(installed, "utf-8")}- local rule\n`,
      );
      await world.git.writeAndCommit(
        world.path("home", "agent-config"),
        {
          "skills/security-review/SKILL.md": SECURITY_REVIEW.replace(
            "such as SQL injection",
            "such as SQL injection and path traversal",
          ),
        },
        "widen security-review",
      );
    },
    cwd: "code/my-app",
    steps: [{ match: "capshelf update security-review --merge" }],
    verify: async (world) => {
      const merged = await readFile(mergeTarget(world), "utf-8");
      expect(merged).toContain("such as SQL injection and path traversal");
      expect(merged).toContain("- local rule\n");
    },
  },
];

/** Blocks no scenario runs, each with the reason. Keyed like `Step.match`. */
const SKIPPED = {
  "brew install genged/tap/capshelf":
    "installs through Homebrew and the network",
  "raw.githubusercontent.com/genged/capshelf/main/scripts/install.sh":
    "downloads a release over the network",
  "make install     # builds dist/capshelf":
    "builds and installs this repository; the e2e lane builds the same binary",
  "capshelf self-update --check": "asks Homebrew over the network",
  "# Alice, in ~/code/billing: push a branch and open a pull request":
    "pushes to a hosted data repo and opens a pull request with gh; tests/owned-clone-flow.test.ts covers the loop with a local bare remote",
  "capshelf share skills/my-notes":
    "its lines run in two projects, and the block names the second one only in a comment",
  "capshelf add https://github.com/acme/pdf-skills --list":
    "clones a GitHub repository; remote-skill.test.ts covers this with a local bare remote",
  "capshelf add https://github.com/acme/agent-plugins":
    "clones a GitHub repository; remote-plugin-skill.test.ts covers this with a local bare remote",
  "capshelf init --data <data-repo-url>":
    "needs the URL of a team data repo; the setup scenario runs init --data on a local one",
  "bun run src/cli.ts <verb> [args]   # run from source":
    "the repository's own toolchain; make check runs it",
} satisfies Readonly<Record<string, string>>;

/** Every README block that a scenario or the skip list refers to. */
function referencedBlocks(blocks: readonly Block[]): Map<Block, string[]> {
  const refs = new Map<Block, string[]>();
  const add = (block: Block, by: string): void => {
    refs.set(block, [...(refs.get(block) ?? []), by]);
  };
  for (const scenario of SCENARIOS) {
    for (const step of scenario.steps) {
      add(findBlock(blocks, step.match), `scenario "${scenario.name}"`);
    }
  }
  // A skip entry covers every block that contains it: the README repeats the
  // Homebrew install block on purpose.
  for (const match of Object.keys(SKIPPED)) {
    const found = checkedBlocks(blocks).filter((block) =>
      block.body.includes(match),
    );
    if (found.length === 0) {
      throw new Error(
        `README.md: no block contains the skipped ${JSON.stringify(match)}; remove the stale entry`,
      );
    }
    for (const block of found) add(block, "the skip list");
  }
  return refs;
}

test("every README shell block is run by a scenario or skipped with a reason", async () => {
  declareEvidence({
    scenario: SCENARIO,
    property:
      "no console or bash block in README.md is left out of the README scenarios",
    labels: ["reproduced-user-workflow"],
    proofLimits: ["prose outside the blocks is not checked"],
  });

  const blocks = readmeBlocks(await readFile(README_PATH, "utf-8"));
  const refs = referencedBlocks(blocks);

  const unclassified = checkedBlocks(blocks).filter(
    (block) => !refs.has(block),
  );
  expect(
    unclassified.map(
      (block) => `line ${block.line}: ${block.body.split("\n")[0]}`,
    ),
  ).toEqual([]);

  // A block that is both run and skipped, or skipped twice, means one entry is
  // stale.
  const skippedAndRun = [...refs]
    .filter(([, by]) => by.includes("the skip list") && by.length > 1)
    .map(([block, by]) => `line ${block.line}: ${by.join(", ")}`);
  expect(skippedAndRun).toEqual([]);

  // Every alternative of an alternatives block has its own scenario.
  for (const block of new Set(
    SCENARIOS.flatMap((scenario) =>
      scenario.steps
        .filter((step) => step.alternative !== undefined)
        .map((step) => findBlock(blocks, step.match)),
    ),
  )) {
    const covered = SCENARIOS.flatMap((scenario) =>
      scenario.steps
        .filter(
          (step) =>
            step.alternative !== undefined &&
            findBlock(blocks, step.match) === block,
        )
        .map((step) => step.alternative),
    ).sort();
    const count = splitAlternatives(block).options.length;
    expect(covered).toEqual([...Array(count).keys()]);
  }
});

for (const scenario of SCENARIOS) {
  test(
    `README ${scenario.name}`,
    async () => {
      declareEvidence({
        scenario: SCENARIO,
        property: scenario.property,
        labels: scenario.modeledSteps
          ? ["reproduced-user-workflow", "modeled-external-step"]
          : ["reproduced-user-workflow"],
        modeledSteps: scenario.modeledSteps,
        proofLimits: [
          "digests, commit IDs, and the home directory are wildcards",
          "a bash block proves exit 0 only, because the README records no output for it",
        ],
      });

      const blocks = readmeBlocks(await readFile(README_PATH, "utf-8"));
      const units = scenario.steps.flatMap((step) => stepUnits(blocks, step));
      await withWorld(
        `${SCENARIO}-${scenario.name}`,
        async (world) => {
          await scenario.setup?.(world);
          await runScenario(
            world,
            scenario.cwd ? join(world.home, scenario.cwd) : world.home,
            units,
          );
          await scenario.verify?.(world);
        },
        {
          // The README assumes a Git that can commit.
          gitConfig: {
            "user.name": "Readme Reader",
            "user.email": "reader@example.invalid",
          },
        },
      );
    },
    E2E_TEST_TIMEOUT_MS,
  );
}
