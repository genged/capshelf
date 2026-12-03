import { file } from "bun";
import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setDestructiveConfirmationContext } from "../src/destructive-change";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  addSkill,
  commitAll,
  jsonOutput,
  objectItems,
  runInProcess,
  tempRepo,
} from "./cli-fixtures";

const BASE = "alpha\nbeta\ngamma\ndelta\nepsilon\n";
const UPSTREAM = "alpha\nbeta\ngamma\ndelta\nEPSILON-upstream\n";
const LOCAL = "ALPHA-local\nbeta\ngamma\ndelta\nepsilon\n";
const MERGED = "ALPHA-local\nbeta\ngamma\ndelta\nEPSILON-upstream\n";
const CONFLICT = "alpha\nbeta\ngamma\ndelta\nEPSILON-local\n";

interface World {
  project: string;
  dataRepo: string;
  run: ReturnType<typeof runInProcess>;
  installed: (name: string) => string;
  source: (name: string) => string;
  lock: () => Promise<string>;
}

async function world(
  prefix: string,
  skills: string[],
  opts: { origin?: null } = {},
): Promise<World> {
  const project = await tempRepo(`${prefix}-project-`);
  const dataRepo = await tempRepo(`${prefix}-data-`, opts);
  const run = runInProcess(project);
  for (const name of skills) await addSkill(dataRepo, name, BASE);
  await commitAll(dataRepo, "base");
  const init = ["init", "--data", dataRepo];
  if (opts.origin === null) init.push("--no-upstream");
  expect((await run(init)).exitCode).toBe(0);
  for (const name of skills) {
    expect((await run(["add", `skills/${name}`])).exitCode).toBe(0);
  }
  return {
    project,
    dataRepo,
    run,
    installed: (name) => join(project, ".agents", "skills", name, "SKILL.md"),
    source: (name) => join(dataRepo, "skills", name, "SKILL.md"),
    lock: () => file(join(project, ".capshelf", "capshelf.lock.json")).text(),
  };
}

/** Replaces only the body, so the frontmatter `addSkill` wrote stays valid. */
async function setBody(path: string, body: string): Promise<void> {
  const text = await file(path).text();
  await writeFile(path, text.replace(BASE, body));
}

async function withTerminal<T>(
  answer: string,
  body: (prompts: string[]) => Promise<T>,
): Promise<T> {
  const prompts: string[] = [];
  setDestructiveConfirmationContext({
    stdinIsTTY: true,
    stderrIsTTY: true,
    prompt: async (message) => {
      prompts.push(message);
      return answer;
    },
    stderr: { write: () => true },
  });
  try {
    return await body(prompts);
  } finally {
    setDestructiveConfirmationContext(null);
  }
}

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    ["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
    { cwd },
  );
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

/** Publishes a newer version through a second clone, as a teammate would. */
async function teammatePush(w: World, name: string): Promise<void> {
  const bare = `${w.dataRepo}-origin.git`;
  git(w.dataRepo, "init", "-q", "--bare", bare);
  git(w.dataRepo, "branch", "-q", "-M", "main");
  git(w.dataRepo, "remote", "add", "origin", bare);
  git(w.dataRepo, "push", "-q", "-u", "origin", "main");
  git(bare, "symbolic-ref", "HEAD", "refs/heads/main");
  const other = `${w.dataRepo}-teammate`;
  git(w.dataRepo, "clone", "-q", bare, other);
  await setBody(join(other, "skills", name, "SKILL.md"), UPSTREAM);
  git(other, "add", ".");
  git(other, "commit", "-qm", "teammate");
  git(other, "push", "-q", "origin", "main");
}

function row(report: ReturnType<typeof jsonOutput>, name: string) {
  const found = objectItems(report, "items").find((item) => item.name === name);
  if (found === undefined) throw new Error(`no row for ${name}`);
  return found;
}

describe("update keeps local edits", () => {
  test(
    "an edited item with no newer version stays as it is and exits 0",
    async () => {
      const w = await world("capshelf-keep-none", ["hello"]);
      await setBody(w.installed("hello"), LOCAL);
      const edited = await file(w.installed("hello")).text();
      const lockBefore = await w.lock();

      await withTerminal("y", async (prompts) => {
        const result = await w.run(["update", "skills/hello"]);
        expect(result.exitCode).toBe(0);
        expect(prompts).toEqual([]);
        expect(result.stdout.toString()).toContain("your edits are kept");
      });

      expect(await file(w.installed("hello")).text()).toBe(edited);
      expect(await w.lock()).toBe(lockBefore);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "one edited item does not block a clean item in a full update",
    async () => {
      const w = await world("capshelf-keep-sweep", ["edited", "healthy"]);
      await setBody(w.installed("edited"), LOCAL);
      const edited = await file(w.installed("edited")).text();
      await setBody(w.source("edited"), UPSTREAM);
      await setBody(w.source("healthy"), UPSTREAM);
      await commitAll(w.dataRepo, "newer");

      const result = await w.run(["update", "--json"]);

      expect(result.exitCode).toBe(3);
      expect(await file(w.installed("healthy")).text()).toContain(UPSTREAM);
      expect(await file(w.installed("edited")).text()).toBe(edited);
      const report = jsonOutput(result);
      expect(row(report, "healthy").action).toBe("updated");
      expect(row(report, "edited")).toMatchObject({
        action: "held",
        heldReason: "merge-needs-terminal",
      });
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "y at the merge question combines both edits",
    async () => {
      const w = await world("capshelf-keep-merge", ["hello"]);
      await setBody(w.installed("hello"), LOCAL);
      await setBody(w.source("hello"), UPSTREAM);
      await commitAll(w.dataRepo, "newer");

      await withTerminal("y", async (prompts) => {
        const result = await w.run(["update", "skills/hello"]);
        expect(result.exitCode).toBe(0);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("skills/hello");
        expect(prompts[0]).toContain("[y/N]");
        expect(prompts[0]).not.toContain("destroy");
      });

      expect(await file(w.installed("hello")).text()).toContain(MERGED);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "N at the merge question writes nothing and exits 0",
    async () => {
      const w = await world("capshelf-keep-decline", ["hello"]);
      await setBody(w.installed("hello"), LOCAL);
      const edited = await file(w.installed("hello")).text();
      const lockBefore = await w.lock();
      await setBody(w.source("hello"), UPSTREAM);
      await commitAll(w.dataRepo, "newer");

      await withTerminal("n", async () => {
        const result = await w.run(["update", "skills/hello"]);
        expect(result.exitCode).toBe(0);
      });

      expect(await file(w.installed("hello")).text()).toBe(edited);
      expect(await w.lock()).toBe(lockBefore);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "an edit made while the merge question is open stops the merge",
    async () => {
      const w = await world("capshelf-keep-race", ["hello"]);
      await setBody(w.installed("hello"), LOCAL);
      const lockBefore = await w.lock();
      await setBody(w.source("hello"), UPSTREAM);
      await commitAll(w.dataRepo, "newer");
      const later = "later edit made during the question\n";
      setDestructiveConfirmationContext({
        stdinIsTTY: true,
        stderrIsTTY: true,
        prompt: async () => {
          await writeFile(
            join(w.project, ".agents", "skills", "hello", "notes.md"),
            later,
          );
          return "y";
        },
        stderr: { write: () => true },
      });
      try {
        const result = await w.run(["update", "skills/hello"]);
        expect(result.exitCode).toBe(3);
        expect(result.stdout.toString()).toContain(
          "changed during the question",
        );
      } finally {
        setDestructiveConfirmationContext(null);
      }
      expect(await file(w.installed("hello")).text()).toContain(LOCAL);
      expect(await w.lock()).toBe(lockBefore);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a data repo commit made while the merge question is open stops the merge",
    async () => {
      const w = await world("capshelf-keep-head-race", ["hello"]);
      await setBody(w.installed("hello"), LOCAL);
      const lockBefore = await w.lock();
      await setBody(w.source("hello"), UPSTREAM);
      await commitAll(w.dataRepo, "newer");
      setDestructiveConfirmationContext({
        stdinIsTTY: true,
        stderrIsTTY: true,
        prompt: async () => {
          await writeFile(w.source("hello"), "unseen version\n");
          await commitAll(w.dataRepo, "unseen");
          return "y";
        },
        stderr: { write: () => true },
      });
      try {
        const result = await w.run(["update", "skills/hello"]);
        expect(result.exitCode).toBe(3);
      } finally {
        setDestructiveConfirmationContext(null);
      }
      const installed = await file(w.installed("hello")).text();
      expect(installed).toContain(LOCAL);
      expect(installed).not.toContain("unseen");
      expect(await w.lock()).toBe(lockBefore);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a conflict asks nothing, names the file, and changes nothing",
    async () => {
      const w = await world("capshelf-keep-conflict", ["hello"]);
      await setBody(w.installed("hello"), CONFLICT);
      const edited = await file(w.installed("hello")).text();
      const lockBefore = await w.lock();
      await setBody(w.source("hello"), UPSTREAM);
      await commitAll(w.dataRepo, "newer");

      await withTerminal("y", async (prompts) => {
        const result = await w.run(["update", "skills/hello", "--json"]);
        expect(result.exitCode).toBe(3);
        expect(prompts).toEqual([]);
        expect(row(jsonOutput(result), "hello")).toMatchObject({
          action: "held",
          heldReason: "merge-conflict",
          conflicts: ["SKILL.md"],
        });
      });

      expect(await file(w.installed("hello")).text()).toBe(edited);
      expect(await w.lock()).toBe(lockBefore);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "--yes never overwrites edits and --discard-local does",
    async () => {
      const w = await world("capshelf-keep-flags", ["hello"]);
      await setBody(w.installed("hello"), LOCAL);
      const edited = await file(w.installed("hello")).text();
      await setBody(w.source("hello"), UPSTREAM);
      await commitAll(w.dataRepo, "newer");

      const yes = await w.run(["update", "skills/hello", "--yes"]);
      expect(yes.exitCode).toBe(3);
      expect(await file(w.installed("hello")).text()).toBe(edited);

      const discard = await w.run([
        "update",
        "skills/hello",
        "--discard-local",
      ]);
      expect(discard.exitCode).toBe(0);
      const final = await file(w.installed("hello")).text();
      expect(final).toContain(UPSTREAM);
      expect(final).not.toContain("ALPHA-local");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a needs-only change moves the lock and keeps the edited files",
    async () => {
      const w = await world("capshelf-keep-needs", ["hello"]);
      await setBody(w.installed("hello"), LOCAL);
      const edited = await file(w.installed("hello")).text();
      await writeFile(
        join(w.dataRepo, "skills", "hello", ".capshelf.yml"),
        "needs:\n  network:\n    - api.example.com\n",
      );
      await commitAll(w.dataRepo, "declare a need");

      const result = await w.run(["update", "skills/hello"]);

      expect(result.exitCode).toBe(0);
      expect(await file(w.installed("hello")).text()).toBe(edited);
      expect(await w.lock()).toContain("api.example.com");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "an edited settings fragment holds and keeps the shared output",
    async () => {
      const project = await tempRepo("capshelf-keep-fragment-project-");
      const dataRepo = await tempRepo("capshelf-keep-fragment-data-");
      const run = runInProcess(project);
      const source = join(dataRepo, "settings", "security", "settings.json");
      await mkdir(join(dataRepo, "settings", "security"), { recursive: true });
      await writeFile(source, '{"permissions":{"deny":["Bash(rm *)"]}}\n');
      await commitAll(dataRepo, "v1");
      expect((await run(["init", "--data", dataRepo])).exitCode).toBe(0);
      expect((await run(["add", "settings/security"])).exitCode).toBe(0);
      const output = join(project, ".claude", "settings.json");
      await writeFile(output, '{"permissions":{"allow":["Bash(ls)"]}}\n');
      const edited = await file(output).text();
      await writeFile(source, '{"permissions":{"deny":["Bash(curl *)"]}}\n');
      await commitAll(dataRepo, "v2");

      const result = await run(["update", "--json"]);

      expect(result.exitCode).toBe(3);
      expect(await file(output).text()).toBe(edited);
      expect(row(jsonOutput(result), "security")).toMatchObject({
        action: "held",
        heldReason: "merge-unsupported",
      });
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});

describe("update fetches the data repo first", () => {
  test(
    "a teammate's pushed version installs with no separate sync",
    async () => {
      const w = await world("capshelf-fetch-on", ["hello"], {
        origin: null,
      });
      await teammatePush(w, "hello");

      const result = await w.run(["update", "skills/hello"]);

      expect(result.exitCode).toBe(0);
      expect(await file(w.installed("hello")).text()).toContain(UPSTREAM);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "--offline and --dry-run leave the data repo where it is",
    async () => {
      const w = await world("capshelf-fetch-off", ["hello"], {
        origin: null,
      });
      await teammatePush(w, "hello");
      const head = git(w.dataRepo, "rev-parse", "HEAD");

      expect((await w.run(["update", "--dry-run"])).exitCode).toBe(0);
      expect(git(w.dataRepo, "rev-parse", "HEAD")).toBe(head);
      expect((await w.run(["update", "--offline"])).exitCode).toBe(0);
      expect(git(w.dataRepo, "rev-parse", "HEAD")).toBe(head);
      expect(await file(w.installed("hello")).text()).toContain(BASE);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a data repo inside the project is never fetched",
    async () => {
      const w = await world("capshelf-fetch-nested", ["hello"], {
        origin: null,
      });
      const nested = join(w.project, "nested-shelf");
      git(w.project, "clone", "-q", w.dataRepo, nested);
      const marker = join(w.project, "fetch-ran");
      git(nested, "remote", "set-url", "origin", "ssh://example.invalid/x");
      git(nested, "config", "core.sshCommand", `touch ${marker}; false`);
      await writeFile(
        join(w.project, ".capshelf", "local.json"),
        '{"dataRepo": "./nested-shelf"}\n',
      );

      const result = await w.run(["update", "skills/hello"]);

      expect(result.exitCode).toBe(0);
      expect(await file(marker).exists()).toBe(false);
      expect(result.stderr.toString()).toContain("did not fetch");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a binding that the project's Git tracks is never fetched",
    async () => {
      const w = await world("capshelf-fetch-tracked", ["hello"], {
        origin: null,
      });
      const marker = join(w.project, "fetch-ran");
      git(w.dataRepo, "remote", "add", "origin", "ssh://example.invalid/x");
      git(w.dataRepo, "config", "core.sshCommand", `touch ${marker}; false`);
      git(w.project, "add", "-f", ".capshelf/local.json");
      git(w.project, "commit", "-qm", "track the binding");

      const result = await w.run(["update", "skills/hello"]);

      expect(result.exitCode).toBe(0);
      expect(await file(marker).exists()).toBe(false);
      expect(result.stderr.toString()).toContain("did not fetch");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  for (const binding of ["relative", "tracked"] as const) {
    test(
      `data sync refuses a ${binding} binding and --data overrides it`,
      async () => {
        const w = await world(`capshelf-sync-${binding}`, ["hello"], {
          origin: null,
        });
        const marker = join(w.project, "fetch-ran");
        const repo =
          binding === "relative" ? join(w.project, "nested-shelf") : w.dataRepo;
        if (binding === "relative") {
          git(w.project, "clone", "-q", w.dataRepo, repo);
          git(repo, "remote", "set-url", "origin", "ssh://example.invalid/x");
          await writeFile(
            join(w.project, ".capshelf", "local.json"),
            '{"dataRepo": "./nested-shelf"}\n',
          );
        } else {
          git(repo, "remote", "add", "origin", "ssh://example.invalid/x");
          git(w.project, "add", "-f", ".capshelf/local.json");
          git(w.project, "commit", "-qm", "track the binding");
        }
        git(repo, "config", "core.sshCommand", `touch ${marker}; false`);

        const refused = await w.run(["data", "sync"]);

        expect(refused.exitCode).toBe(3);
        expect(refused.stderr.toString()).toContain("data sync --data");
        expect(await file(marker).exists()).toBe(false);

        const explicit = await w.run(["--data", repo, "data", "sync"]);

        expect(explicit.exitCode).toBe(1);
        expect(await file(marker).exists()).toBe(true);
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );
  }

  test(
    "a failed fetch warns and still updates from the local clone",
    async () => {
      const w = await world("capshelf-fetch-fail", ["hello"], {
        origin: null,
      });
      git(w.dataRepo, "remote", "add", "origin", join(w.dataRepo, "missing"));
      await setBody(w.source("hello"), UPSTREAM);
      await commitAll(w.dataRepo, "newer");

      const result = await w.run(["update", "skills/hello"]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toContain("could not fetch");
      expect(await file(w.installed("hello")).text()).toContain(UPSTREAM);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});

describe("update names an item more than once", () => {
  async function newer(w: World, names: string[]): Promise<void> {
    for (const name of names) await setBody(w.source(name), UPSTREAM);
    await commitAll(w.dataRepo, "newer");
  }

  test(
    "kind/name and bare name give one result row",
    async () => {
      const w = await world("capshelf-dedupe-one", ["x"], { origin: null });
      await newer(w, ["x"]);

      const result = await w.run(["update", "skills/x", "x", "--json"]);

      expect(result.exitCode).toBe(0);
      const rows = objectItems(jsonOutput(result), "items");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: "x", action: "updated" });
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "kind/name and bare name print one result",
    async () => {
      const w = await world("capshelf-dedupe-text", ["x"], { origin: null });
      await newer(w, ["x"]);

      const result = await w.run(["update", "skills/x", "x"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().match(/skills\/x/g)).toHaveLength(1);
      expect(result.stdout.toString()).not.toContain("already-current");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "the same ref twice updates the item once",
    async () => {
      const w = await world("capshelf-dedupe-twice", ["x"], { origin: null });
      await newer(w, ["x"]);

      const result = await w.run(["update", "skills/x", "skills/x"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().match(/skills\/x/g)).toHaveLength(1);
      expect(result.stdout.toString()).not.toContain("already-current");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a b a keeps the first-named order and updates both",
    async () => {
      const w = await world("capshelf-dedupe-order", ["a", "b"], {
        origin: null,
      });
      await newer(w, ["a", "b"]);

      const result = await w.run([
        "update",
        "skills/b",
        "skills/a",
        "b",
        "--json",
      ]);

      expect(result.exitCode).toBe(0);
      const rows = objectItems(jsonOutput(result), "items");
      expect(rows.map((item) => item.name)).toEqual(["b", "a"]);
      expect(rows.map((item) => item.action)).toEqual(["updated", "updated"]);
      expect(await file(w.installed("a")).text()).toContain(UPSTREAM);
      expect(await file(w.installed("b")).text()).toContain(UPSTREAM);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});
