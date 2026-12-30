import { $ } from "bun";
import { describe, expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  addSkill,
  baselineRepo,
  commitAll,
  runInProcess,
  tempRepo,
} from "./cli-fixtures";

async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    if (full.includes("/.git/")) continue;
    files[full] = await readFile(full, "utf-8");
  }
  return files;
}

async function setup(scope: "project" | "local", name: string) {
  const project = await tempRepo("capshelf-scope-miss-project-");
  const dataRepo = await baselineRepo("capshelf-scope-miss-data-");
  await addSkill(dataRepo, name);
  await commitAll(dataRepo, `add ${name}`);
  const run = runInProcess(project);
  expect(
    (await run(["init", "--data", dataRepo, "--no-upstream"])).exitCode,
  ).toBe(0);
  const add = [
    "add",
    `skills/${name}`,
    ...(scope === "local" ? ["--local"] : []),
  ];
  expect((await run(add)).exitCode).toBe(0);
  return { project, dataRepo, run };
}

async function refuse(
  scope: "project" | "local",
  args: string[],
  name = "csv",
): Promise<{ stderr: string; exitCode: number; unchanged: boolean }> {
  const { project, dataRepo, run } = await setup(scope, name);
  const head = (await $`git -C ${dataRepo} rev-parse HEAD`.text()).trim();
  const before = await snapshot(project);
  const result = await run(["promote", ...args, "--yes", "-m", "x"]);
  const after = await snapshot(project);
  const headAfter = (await $`git -C ${dataRepo} rev-parse HEAD`.text()).trim();
  return {
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
    unchanged: headAfter === head && Bun.deepEquals(before, after),
  };
}

describe("promote names the other scope on a miss", () => {
  test(
    "project item with --local names the project scope",
    async () => {
      const r = await refuse("project", ["skills/csv", "--local"]);
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toContain("not tracked in local scope: skills/csv");
      expect(r.stderr).toContain(
        "found in project scope; run: capshelf promote skills/csv",
      );
      expect(r.unchanged).toBe(true);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a bare name prints the kind-qualified key",
    async () => {
      const r = await refuse("project", ["csv", "--local"]);
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toContain("not tracked in local scope: skills/csv");
      expect(r.stderr).toContain(
        "found in project scope; run: capshelf promote skills/csv",
      );
      expect(r.unchanged).toBe(true);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "local item without --local names the local scope",
    async () => {
      const r = await refuse("local", ["skills/csv"]);
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toContain("not tracked in project scope: skills/csv");
      expect(r.stderr).toContain(
        "found in local scope; run: capshelf promote skills/csv --local",
      );
      expect(r.unchanged).toBe(true);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "an untracked ref with --local gives no hint",
    async () => {
      const r = await refuse("project", ["skills/nope", "--local"]);
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toContain("not tracked in local scope: skills/nope");
      expect(r.stderr).not.toContain("found in");
      expect(r.unchanged).toBe(true);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "the rerun command quotes a name that needs quoting",
    async () => {
      const r = await refuse("project", ["skills/a b", "--local"], "a b");
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toContain("not tracked in local scope: skills/a b");
      expect(r.stderr).toContain(
        "found in project scope; run: capshelf promote 'skills/a b'",
      );
      expect(r.unchanged).toBe(true);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});
