import { file } from "bun";
import { describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findSystemItem, shaOfSystemItem } from "../src/bundled";
import { setDestructiveConfirmationContext } from "../src/destructive-change";
import { shaOfInstalled } from "../src/installed";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  addSkill,
  commitAll,
  runInProcess,
  tempRepo,
  jsonOutput,
  objectItems,
} from "./cli-fixtures";

const BUNDLED_SKILL = findSystemItem("capshelf")!;
const BUNDLED_CONTENT = BUNDLED_SKILL.files[0]!.content;

interface SupersededProject {
  run: ReturnType<typeof runInProcess>;
  project: string;
  installed: string;
  lockPath: string;
  supersededSha: string;
}

/**
 * The binary bundles only one skill version, so the superseded state cannot be
 * produced through the CLI and the lock is written directly.
 */
async function supersededSystemProject(
  prefix: string,
): Promise<SupersededProject> {
  const project = await tempRepo(`${prefix}-project-`);
  const dataRepo = await tempRepo(`${prefix}-data-`);
  const run = runInProcess(project);
  await addSkill(dataRepo, "hello", "hello v1\n");
  await commitAll(dataRepo, "hello v1");
  expect((await run(["init", "--data", dataRepo])).exitCode).toBe(0);
  expect((await run(["add", "skills/hello"])).exitCode).toBe(0);

  const installed = join(project, ".agents", "skills", "capshelf", "SKILL.md");
  await writeFile(installed, "---\nname: capshelf\n---\n\nolder bundle\n");
  const supersededSha = (await shaOfInstalled(project, "skills", "capshelf"))!;
  expect(supersededSha).not.toBe(await shaOfSystemItem(BUNDLED_SKILL));

  const lockPath = join(project, ".capshelf", "capshelf.lock.json");
  const lock = await file(lockPath).json();
  lock.items["system/skills/capshelf"].sha = supersededSha;
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);

  return { run, project, installed, lockPath, supersededSha };
}

describe("update moves a system item off superseded bundled content", () => {
  test(
    "converges a pristine install with no destructive prompt",
    async () => {
      const { run, installed, lockPath } = await supersededSystemProject(
        "capshelf-superseded-pristine",
      );

      // runInProcess is non-interactive, so any destructive change would refuse
      // with exit 3; exit 0 proves the pristine rule fired. The refresh before
      // the command replaces the skill, so the row is already current.
      const updated = await run(["update", "skills/capshelf", "--json"]);
      expect(updated.exitCode).toBe(0);
      const report = jsonOutput(updated);
      expect(report.destructiveChanges).toEqual([]);
      expect(updated.stderr.toString()).toContain(
        '"code":"system_skill_updated"',
      );

      expect(await file(installed).text()).toBe(BUNDLED_CONTENT);
      const lock = await file(lockPath).json();
      expect(lock.items["system/skills/capshelf"].sha).toBe(
        await shaOfSystemItem(BUNDLED_SKILL),
      );
      expect((await run(["status", "--json"])).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "keeps a hand-edited install and converges under --discard-local",
    async () => {
      const { run, installed } = await supersededSystemProject(
        "capshelf-superseded-drifted",
      );
      await writeFile(installed, "---\nname: capshelf\n---\n\nmy own edit\n");

      const dryRun = await run([
        "update",
        "skills/capshelf",
        "--dry-run",
        "--discard-local",
        "--json",
      ]);
      expect(dryRun.exitCode).toBe(0);
      const report = jsonOutput(dryRun);
      expect(report.destructiveChanges).toContainEqual({
        scope: "project",
        item: "project/system/skills/capshelf",
        path: ".agents/skills/capshelf/SKILL.md",
        reason: "managed_content",
        detail: "content edit",
        reviewCommand: "capshelf status skills/capshelf --diff-view installed",
      });

      const refused = await run(["update", "skills/capshelf", "--json"]);
      expect(refused.exitCode).toBe(3);
      expect(await file(installed).text()).toContain("my own edit");

      const accepted = await run([
        "update",
        "skills/capshelf",
        "--discard-local",
      ]);
      expect(accepted.exitCode).toBe(0);
      expect(await file(installed).text()).toBe(BUNDLED_CONTENT);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "asks no question for a hand-edited install it cannot merge",
    async () => {
      const { run, installed } = await supersededSystemProject(
        "capshelf-superseded-no-question",
      );
      await writeFile(installed, "---\nname: capshelf\n---\n\nmy own edit\n");
      const prompts: string[] = [];
      setDestructiveConfirmationContext({
        stdinIsTTY: true,
        stderrIsTTY: true,
        prompt: async (message) => {
          prompts.push(message);
          return "y";
        },
        stderr: { write: () => true },
      });
      try {
        const held = await run(["update", "skills/capshelf"]);
        expect(held.exitCode).toBe(3);
        expect(prompts).toEqual([]);
      } finally {
        setDestructiveConfirmationContext(null);
      }
      expect(await file(installed).text()).toContain("my own edit");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "--dry-run reports the move without writing the lock or the file",
    async () => {
      const { run, installed, lockPath, supersededSha } =
        await supersededSystemProject("capshelf-superseded-dry-run");
      const lockBefore = await file(lockPath).text();
      const installedBefore = await file(installed).text();

      const dryRun = await run([
        "update",
        "skills/capshelf",
        "--dry-run",
        "--json",
      ]);
      expect(dryRun.exitCode).toBe(0);
      const report = jsonOutput(dryRun);
      expect(
        objectItems(report, "items").find(
          (item) => item.key === "system/skills/capshelf",
        ),
      ).toMatchObject({ action: "would-update", lockedSha: supersededSha });
      expect(report.destructiveChanges).toEqual([]);
      expect(await file(lockPath).text()).toBe(lockBefore);
      expect(await file(installed).text()).toBe(installedBefore);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});

describe("a system pin with current content survives a binary upgrade", () => {
  async function projectPinnedByOlderBinary(prefix: string) {
    const project = await tempRepo(`${prefix}-project-`);
    const dataRepo = await tempRepo(`${prefix}-data-`);
    const run = runInProcess(project);
    await addSkill(dataRepo, "hello", "hello v1\n");
    await commitAll(dataRepo, "hello v1");
    expect((await run(["init", "--data", dataRepo])).exitCode).toBe(0);

    const lockPath = join(project, ".capshelf", "capshelf.lock.json");
    const lock = await file(lockPath).json();
    Object.assign(lock.items["system/skills/capshelf"], {
      cliVersion: "0.0.1",
      appliedAt: "2020-01-01T00:00:00.000Z",
    });
    await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    return { run, project, dataRepo, lockPath };
  }

  test(
    "update leaves the lock unchanged",
    async () => {
      const { run, lockPath } = await projectPinnedByOlderBinary(
        "capshelf-upgrade-update",
      );
      const before = await file(lockPath).text();

      const updated = await run(["update", "--json"]);
      expect(updated.exitCode).toBe(0);
      expect(
        objectItems(jsonOutput(updated), "items").find(
          (item) => item.key === "system/skills/capshelf",
        ),
      ).toMatchObject({ action: "already-current", cliVersion: "0.0.1" });
      expect(await file(lockPath).text()).toBe(before);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "init on a fresh clone leaves the lock unchanged",
    async () => {
      const { run, project, dataRepo, lockPath } =
        await projectPinnedByOlderBinary("capshelf-upgrade-init");
      const before = await file(lockPath).text();
      await rm(join(project, ".capshelf", "local.json"));

      expect((await run(["init", "--data", dataRepo])).exitCode).toBe(0);
      expect(await file(lockPath).text()).toBe(before);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});

describe("apply still refuses content the binary no longer carries", () => {
  test(
    "errors for an edited system item, names update, and applies the rest",
    async () => {
      const { run, installed } = await supersededSystemProject(
        "capshelf-superseded-apply",
      );
      // An unedited copy is refreshed before apply runs. An edited copy stays.
      await writeFile(installed, "---\nname: capshelf\n---\n\nmy own edit\n");

      const applied = await run(["apply", "--json"]);
      expect(applied.exitCode).toBe(1);
      const report = jsonOutput(applied);
      const items = objectItems(report, "items");
      const system = items.find(
        (item) => item.key === "system/skills/capshelf",
      )!;
      expect(system.action).toBe("error");
      expect(system.error).toContain("superseded bundled content");
      expect(system.error).toContain("capshelf update skills/capshelf");
      expect(applied.stderr.toString()).toContain(
        '"code":"system_skill_edited"',
      );
      expect(await file(installed).text()).toContain("my own edit");
      expect(
        items.find((item) => item.key === "data/skills/hello"),
      ).toMatchObject({ action: "already-current" });
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "keeps the data-item retrieval check strict",
    async () => {
      const project = await tempRepo("capshelf-data-retrieval-project-");
      const dataRepo = await tempRepo("capshelf-data-retrieval-data-");
      const run = runInProcess(project);
      await addSkill(dataRepo, "hello", "hello v1\n");
      await commitAll(dataRepo, "hello v1");
      expect((await run(["init", "--data", dataRepo])).exitCode).toBe(0);
      expect((await run(["add", "skills/hello"])).exitCode).toBe(0);

      const lockPath = join(project, ".capshelf", "capshelf.lock.json");
      const lock = await file(lockPath).json();
      lock.items["data/skills/hello"].sourcePinDigest = "0".repeat(64);
      await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);

      const applied = await run(["apply", "skills/hello", "--json"]);
      expect(applied.exitCode).toBe(1);
      const report = jsonOutput(applied);
      expect(objectItems(report, "items")[0]!.action).toBe("error");
      expect(objectItems(report, "items")[0]!.error).toMatch(
        /source skills\/hello at [0-9a-f]+ pins to [0-9a-f]+, but lock expects 000000000000/,
      );
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});
