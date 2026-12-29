/**
 * Runs the TLA+ models in `tla/` with TLC and compares each result with the
 * expectation in `tla/models.json`. See docs/testing.md, "The model layer".
 *
 *   bun scripts/check-tla.ts                  every check
 *   bun scripts/check-tla.ts --changed [ref]  the models that cover a file
 *                                             changed since ref (default HEAD)
 *   bun scripts/check-tla.ts --model Name     one model, repeatable
 *   bun scripts/check-tla.ts --list           the models and what they cover
 *   bun scripts/check-tla.ts --jobs N         parallel TLC runs
 *
 * Exit 0: every result is as expected. Exit 1: a result is not. Exit 2: the
 * setup is wrong (no Java, a bad jar, or a manifest that does not match the
 * files).
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

const ROOT = join(import.meta.dir, "..");
const TLA_DIR = join(ROOT, "tla");
const CONFIG_DIR = join(TLA_DIR, "configs");
const JAR_ENV = "CAPSHELF_TLA2TOOLS_JAR";

const CheckSchema = z.discriminatedUnion("expect", [
  z.object({
    config: z.string(),
    role: z.enum(["code", "candidate-fix"]),
    expect: z.literal("holds"),
  }),
  z.object({
    config: z.string(),
    role: z.enum(["old-code", "open-bug", "limit", "rejected-design"]),
    expect: z.literal("violates"),
    invariant: z.string().regex(/^\w+$/),
    bug: z.string().optional(),
  }),
]);

const ManifestSchema = z.object({
  tlc: z.object({
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    url: z.string().url().startsWith("https://"),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  models: z.array(
    z.object({
      spec: z.string().regex(/^\w+$/),
      covers: z.array(z.string()).min(1),
      checks: z.array(CheckSchema).min(1),
    }),
  ),
});

type Manifest = z.infer<typeof ManifestSchema>;
type Check = z.infer<typeof CheckSchema>;
type Model = Manifest["models"][number];

class SetupError extends Error {}

interface Options {
  changed: string | null;
  models: string[];
  list: boolean;
  jobs: number;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    changed: null,
    models: [],
    list: false,
    jobs: Math.max(1, Math.min(4, availableParallelism())),
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--list") options.list = true;
    else if (arg === "--changed") {
      options.changed =
        next !== undefined && !next.startsWith("--") ? next : "HEAD";
      if (options.changed === next) index++;
    } else if (arg === "--model" && next !== undefined) {
      options.models.push(next);
      index++;
    } else if (arg === "--jobs" && next !== undefined) {
      options.jobs = Math.max(1, Number.parseInt(next, 10) || 1);
      index++;
    } else throw new SetupError(`unknown argument: ${arg}`);
  }
  return options;
}

async function loadManifest(): Promise<Manifest> {
  const path = join(TLA_DIR, "models.json");
  const parsed = ManifestSchema.safeParse(await Bun.file(path).json());
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
    );
    throw new SetupError(`${path}: ${issues.join("; ")}`);
  }
  return parsed.data;
}

/**
 * The manifest and the files must agree, so a spec or a config that nobody
 * runs cannot sit in the folder, and a model cannot cover a file that moved.
 */
function checkConsistency(manifest: Manifest): void {
  const problems: string[] = [];
  const specs = new Set(manifest.models.map((model) => model.spec));
  const configs = new Set<string>();
  for (const model of manifest.models) {
    // A model whose checks all hold could have invariants that never fail.
    // One check that must find a violation shows that they can.
    if (!model.checks.some((check) => check.expect === "violates")) {
      problems.push(`${model.spec} has no check that expects a violation`);
    }
    if (!existsSync(join(TLA_DIR, `${model.spec}.tla`))) {
      problems.push(`tla/${model.spec}.tla does not exist`);
    }
    for (const path of model.covers) {
      if (!existsSync(join(ROOT, path))) {
        problems.push(`${model.spec} covers ${path}, which does not exist`);
      }
    }
    for (const check of model.checks) {
      if (configs.has(check.config)) {
        problems.push(`${check.config} is listed twice`);
      }
      configs.add(check.config);
      if (!check.config.startsWith(`${model.spec}.`)) {
        problems.push(`${check.config} must start with ${model.spec}.`);
      }
      const path = join(CONFIG_DIR, check.config);
      if (!existsSync(path)) {
        problems.push(`tla/configs/${check.config} does not exist`);
      }
    }
  }
  for (const name of readdirSync(TLA_DIR)) {
    if (name.endsWith(".tla") && !specs.has(name.slice(0, -4))) {
      problems.push(`tla/${name} is not in tla/models.json`);
    }
  }
  for (const name of readdirSync(CONFIG_DIR)) {
    if (name.endsWith(".cfg") && !configs.has(name)) {
      problems.push(`tla/configs/${name} is not in tla/models.json`);
    }
  }
  if (problems.length > 0) {
    throw new SetupError(
      `tla/models.json does not match the files:\n  ${problems.join("\n  ")}`,
    );
  }
}

async function run(
  cmd: string[],
  cwd = ROOT,
): Promise<{ exitCode: number; output: string }> {
  const child = Bun.spawn({ cmd, cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode: await child.exited, output: stdout + stderr };
}

async function requireJava(): Promise<void> {
  const found = await run(["java", "-version"]).catch(() => null);
  if (found === null || found.exitCode !== 0) {
    throw new SetupError(
      "TLC needs Java 11 or later, and `java` is not on PATH. Install a JRE, for example `sudo apt-get install openjdk-21-jre-headless` or `brew install openjdk`.",
    );
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The pinned tla2tools.jar, downloaded once and checked on every run. */
async function tlcJar(tlc: Manifest["tlc"]): Promise<string> {
  const given = process.env[JAR_ENV];
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  // Each TLC build has the same version, so the name holds the digest.
  const path =
    given ||
    join(
      cache,
      "capshelf-dev",
      `tla2tools-${tlc.version}-${tlc.sha256.slice(0, 12)}.jar`,
    );
  if (!existsSync(path)) {
    if (given)
      throw new SetupError(`${JAR_ENV} names ${given}, which does not exist`);
    const { url } = tlc;
    console.error(`check-tla: downloading TLC ${tlc.version} from ${url}`);
    const response = await fetch(url);
    if (!response.ok) {
      throw new SetupError(
        `could not download ${url}: HTTP ${response.status}`,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (sha256(bytes) !== tlc.sha256) {
      throw new SetupError(
        `${url} does not have the SHA-256 in tla/models.json`,
      );
    }
    await mkdir(dirname(path), { recursive: true });
    const partial = `${path}.${process.pid}.partial`;
    await writeFile(partial, bytes);
    await rename(partial, path);
  }
  const digest = sha256(await Bun.file(path).bytes());
  if (digest !== tlc.sha256) {
    throw new SetupError(
      given
        ? `${JAR_ENV} names ${given}, which has SHA-256 ${digest}, not ${tlc.sha256} from tla/models.json`
        : `${path} has SHA-256 ${digest}, not ${tlc.sha256} from tla/models.json. Remove it, and the next run downloads it again.`,
    );
  }
  return path;
}

async function changedFiles(ref: string): Promise<string[]> {
  const diff = await run(["git", "diff", "--name-only", ref]);
  if (diff.exitCode !== 0)
    throw new SetupError(`git diff ${ref} failed: ${diff.output.trim()}`);
  const untracked = await run([
    "git",
    "ls-files",
    "--others",
    "--exclude-standard",
  ]);
  return [...diff.output.split("\n"), ...untracked.output.split("\n")].filter(
    Boolean,
  );
}

async function selectModels(
  manifest: Manifest,
  options: Options,
): Promise<Model[]> {
  let models = manifest.models;
  if (options.models.length > 0) {
    const unknown = options.models.filter(
      (name) => !models.some((model) => model.spec === name),
    );
    if (unknown.length > 0)
      throw new SetupError(`unknown model: ${unknown.join(", ")}`);
    models = models.filter((model) => options.models.includes(model.spec));
  }
  if (options.changed !== null) {
    const changed = new Set(await changedFiles(options.changed));
    // A change to the runner or the manifest can change every result.
    const all = ["scripts/check-tla.ts", "tla/models.json"].some((path) =>
      changed.has(path),
    );
    models = models.filter(
      (model) =>
        all ||
        model.covers.some((path) => changed.has(path)) ||
        changed.has(`tla/${model.spec}.tla`) ||
        model.checks.some((check) =>
          changed.has(`tla/configs/${check.config}`),
        ),
    );
  }
  return models;
}

interface Outcome {
  check: Check;
  spec: string;
  got: string;
  seconds: number;
  ok: boolean;
  output: string;
}

function describeExpectation(check: Check): string {
  return check.expect === "holds" ? "holds" : `violates ${check.invariant}`;
}

async function runCheck(
  jar: string,
  spec: string,
  check: Check,
): Promise<Outcome> {
  const metadir = await mkdtemp(join(tmpdir(), "capshelf-tlc-"));
  const started = performance.now();
  try {
    const result = await run(
      [
        "java",
        "-XX:+UseParallelGC",
        "-cp",
        jar,
        "tlc2.TLC",
        "-workers",
        "1",
        "-deadlock",
        "-noGenerateSpecTE",
        "-metadir",
        metadir,
        "-config",
        join("configs", check.config),
        spec,
      ],
      TLA_DIR,
    );
    const seconds = (performance.now() - started) / 1000;
    const violated = /Error: Invariant (\w+) is violated/.exec(
      result.output,
    )?.[1];
    const held = result.output.includes(
      "Model checking completed. No error has been found.",
    );
    const got =
      violated !== undefined
        ? `violates ${violated}`
        : held
          ? "holds"
          : "error";
    return {
      check,
      spec,
      got,
      seconds,
      ok: got === describeExpectation(check),
      output: result.output,
    };
  } finally {
    await rm(metadir, { recursive: true, force: true });
  }
}

async function runAll(
  jar: string,
  models: Model[],
  jobs: number,
): Promise<Outcome[]> {
  const queue = models.flatMap((model) =>
    model.checks.map((check) => ({ spec: model.spec, check })),
  );
  const outcomes: Outcome[] = [];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      const outcome = await runCheck(jar, item.spec, item.check);
      outcomes.push(outcome);
      const mark = outcome.ok ? "ok  " : "FAIL";
      console.log(
        `${mark} ${outcome.check.config.padEnd(40)} ${outcome.check.role.padEnd(13)} ${outcome.got.padEnd(32)} ${outcome.seconds.toFixed(1)}s`,
      );
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  return outcomes;
}

function explainFailure(outcome: Outcome): string {
  const { check } = outcome;
  const lines = [
    `${check.config}: expected ${describeExpectation(check)}, got ${outcome.got}.`,
  ];
  if (check.role === "code" || check.role === "candidate-fix") {
    lines.push(
      "The model of the code now finds a violation. Read the trace below.",
    );
  } else if (check.role === "open-bug" && outcome.got === "holds") {
    lines.push(
      "The open bug is no longer found. If the code is fixed, set this config to the fixed code and change its role to code with expect holds.",
    );
  } else if (outcome.got === "holds") {
    lines.push(
      "The model no longer finds a bug that it must find. A change to the spec probably made the check empty.",
    );
  }
  const tail = outcome.output.trim().split("\n").slice(-80).join("\n");
  return `${lines.join("\n")}\n--- TLC output (last 80 lines) ---\n${tail}\n`;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const manifest = await loadManifest();
  checkConsistency(manifest);
  if (options.list) {
    for (const model of manifest.models) {
      console.log(
        `${model.spec}: ${model.checks.length} checks, covers ${model.covers.join(", ")}`,
      );
    }
    return 0;
  }
  const models = await selectModels(manifest, options);
  if (models.length === 0) {
    console.log("check-tla: no model covers the selected files");
    return 0;
  }
  await requireJava();
  const jar = await tlcJar(manifest.tlc);
  const started = performance.now();
  const outcomes = await runAll(jar, models, options.jobs);
  const seconds = (performance.now() - started) / 1000;
  const failed = outcomes.filter((outcome) => !outcome.ok);
  for (const outcome of failed) console.error(`\n${explainFailure(outcome)}`);
  const open = outcomes.filter(
    (outcome) => outcome.check.role === "open-bug",
  ).length;
  console.log(
    `check-tla: ${outcomes.length - failed.length} of ${outcomes.length} as expected (${open} open bugs) in ${seconds.toFixed(1)}s with ${options.jobs} jobs`,
  );
  return failed.length === 0 ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  if (!(error instanceof SetupError)) throw error;
  console.error(`check-tla: ${error.message}`);
  process.exitCode = 2;
}
