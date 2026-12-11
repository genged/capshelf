import { expect, test } from "bun:test";
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

const REMOTE = "home/remotes/agent-config.git";

/**
 * The state the edit block starts from: my-app has security-review, and
 * other-app uses the same data repo. The data repo is a URL, as the README
 * says, and pr mode is the default of a hosted data repo.
 */
async function twoProjectsOneSkill(world: World): Promise<void> {
  const remote = await world.git.createBareRemote(REMOTE);
  const seed = await world.git.createDataRepo({
    name: "seed",
    origin: remote.url,
    skills: { "security-review": SECURITY_REVIEW },
  });
  expectExit(await world.git.run(seed, ["push", "-q", "origin", "main"]), 0);
  for (const name of ["my-app", "other-app"]) {
    const project = await world.git.createProject(`home/code/${name}`);
    expectExit(
      await world.capshelf(project, [
        "init",
        "--data",
        remote.url,
        "--mode",
        "pr",
      ]),
      0,
    );
  }
  expectExit(
    await world.capshelf(world.path("home", "code", "my-app"), [
      "add",
      "security-review",
    ]),
    0,
  );
}

const HELLO = `---
name: hello
description: Say hello to the user.
---

Greet the user by name.
`;

const PICKER_MODELED =
  "the `capshelf share` picker selection is replaced by naming the item; e2e/environments/pty-picker.test.ts covers the picker";
const ADD_PICKER_MODELED =
  "the `capshelf add` picker query is replaced by naming the item; e2e/environments/pty-picker.test.ts covers the picker";
const PUSH_MODELED =
  "the question before a push is answered with --yes, because the session has no terminal; the Git host is a local bare repository, so no pull request opens";
const EDITOR_MODELED =
  "the reader's edit in $EDITOR is a script that appends one line";

const LOOP_EDIT =
  '$EDITOR "$(capshelf get-path security-review)/SKILL.md"\ncapshelf status security-review --diff';

const PROMOTE_LINE =
  'capshelf promote security-review -m "tighten security review checklist"';

const SCENARIOS: readonly Scenario[] = [
  {
    name: "two-minute trial",
    property:
      "the trial runs in order on a project that has one skill and no capshelf, and puts that skill on the shelf",
    // The README prose requires a project with at least one skill.
    setup: async (world) => {
      const project = await world.git.createProject("home/code/my-app");
      await world.git.writeFiles(project, {
        ".agents/skills/hello/SKILL.md": HELLO,
      });
    },
    steps: [
      {
        match: "capshelf init --new local",
        replace: [
          [
            "capshelf share       # mark the skills this project already has, then press enter",
            "capshelf share skills/hello --yes",
          ],
        ],
      },
    ],
    verify: async (world) => {
      // The remote that `init` recorded, not capshelf's clone of it.
      const manifest = await readFile(
        world.path("home", "code", "my-app", ".capshelf", "capshelf.json"),
        "utf-8",
      );
      const url = /"dataRepoUpstream": "(file:[^"]+)"/.exec(manifest)?.[1];
      if (url === undefined) throw new Error("init recorded no file:// URL");
      expect(await world.git.lsTree(fileURLToPath(url))).toContain(
        "skills/hello/SKILL.md",
      );
    },
    modeledSteps: [PICKER_MODELED, PUSH_MODELED],
  },
  ...[0, 1, 2].map(
    (alternative): Scenario => ({
      name: `edit, then alternative ${alternative}`,
      property:
        "an edit shows as drift, and each documented way to resolve it runs without error",
      setup: twoProjectsOneSkill,
      cwd: "code/my-app",
      steps: [
        {
          match: LOOP_EDIT,
          alternative,
          ...(alternative === 0 && {
            replace: [[PROMOTE_LINE, `${PROMOTE_LINE} --yes`]] as const,
          }),
        },
      ],
      verify: async (world) => {
        const branches = await world.git.refs(world.path(REMOTE));
        expect(
          branches.some((ref) =>
            ref.includes("refs/heads/propose/skills-security-review"),
          ),
        ).toBe(alternative === 0);
      },
      modeledSteps: [EDITOR_MODELED, PUSH_MODELED],
    }),
  ),
  {
    name: "find skills",
    property:
      "add, search, ls --tag, and validate run in order in a project that does not have the skill yet",
    setup: twoProjectsOneSkill,
    cwd: "code/other-app",
    steps: [
      {
        match: 'capshelf search "sql injection"',
        replace: [
          [
            'capshelf add                      # open the picker: type "secrev" to find security-review',
            "capshelf add security-review",
          ],
        ],
      },
    ],
    verify: async (world) => {
      expect(
        await readFile(
          world.path(
            "home",
            "code",
            "other-app",
            ".agents",
            "skills",
            "security-review",
            "SKILL.md",
          ),
          "utf-8",
        ),
      ).toBe(SECURITY_REVIEW);
    },
    modeledSteps: [ADD_PICKER_MODELED],
  },
];

/** Blocks no scenario runs, each with the reason. Keyed like `Step.match`. */
const SKIPPED = {
  "brew install genged/tap/capshelf":
    "installs through Homebrew and the network",
  "raw.githubusercontent.com/genged/capshelf/main/scripts/install.sh":
    "downloads a release over the network",
  "invoked 12 times since 2026-10-29":
    "an example report: its counts need Claude Code transcripts, a user skill, and plugin MCP servers; tests/cli-skill-invocations.test.ts and tests/context-cost.test.ts cover each line format",
  "# Alice, in ~/code/billing: push a branch and open a pull request":
    "needs a merge on a Git host; tests/owned-clone-flow.test.ts covers the loop with a local bare remote",
  "capshelf add https://github.com/acme/pdf-skills --list":
    "clones a GitHub repository; remote-skill.test.ts covers this with a local bare remote",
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
