import { file } from "bun";
import { describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findSystemItem, shaOfSystemItem } from "../src/bundled";
import { shaOfInstalled } from "../src/installed";
import { systemPinAge } from "../src/system-pin-age";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  addSkill,
  commitAll,
  jsonOutput,
  objectItems,
  runInProcess,
  tempRepo,
} from "./cli-fixtures";

const BUNDLED = findSystemItem("capshelf")!;
const LOCK_KEY = "system/skills/capshelf";

/**
 * The binary carries one skill version, so the other version is written
 * directly: the installed file, and a lock entry that pins it.
 */
async function projectWithSkillFrom(prefix: string, cliVersion: string) {
  const project = await tempRepo(`${prefix}-project-`);
  const dataRepo = await tempRepo(`${prefix}-data-`);
  const run = runInProcess(project);
  await addSkill(dataRepo, "hello", "hello v1\n");
  await commitAll(dataRepo, "hello v1");
  expect((await run(["init", "--data", dataRepo])).exitCode).toBe(0);

  const installed = join(project, ".agents", "skills", "capshelf", "SKILL.md");
  const content = `---\nname: capshelf\n---\n\nskill from ${cliVersion}\n`;
  await writeFile(installed, content);
  const lockPath = join(project, ".capshelf", "capshelf.lock.json");
  const lock = await file(lockPath).json();
  Object.assign(lock.items[LOCK_KEY], {
    sha: (await shaOfInstalled(project, "skills", "capshelf"))!,
    cliVersion,
  });
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  return { run, project, dataRepo, installed, content, lockPath };
}

describe("a skill from an older capshelf", () => {
  test(
    "each command warns until update replaces it, as JSON with --json",
    async () => {
      const { run } = await projectWithSkillFrom("capshelf-pin-older", "0.1.0");

      const listed = await run(["ls", "--here"]);
      expect(listed.exitCode).toBe(0);
      expect(listed.stderr.toString()).toContain(
        "⚠ this project's skills/capshelf is from an older capshelf",
      );
      expect(listed.stderr.toString()).toContain(
        "run: capshelf update skills/capshelf",
      );

      const json = await run(["ls", "--here", "--json"]);
      expect(json.exitCode).toBe(0);
      expect(JSON.parse(json.stdout.toString())).toHaveLength(1);
      expect(JSON.parse(json.stderr.toString())).toEqual({
        notice: {
          code: "system_skill_older",
          item: "skills/capshelf",
          message: "this project's skills/capshelf is from an older capshelf",
          action:
            "run: capshelf update skills/capshelf, then commit the changed files",
        },
      });
      const status = await run(["status"]);
      expect(status.stderr.toString()).not.toContain("⚠ this project's");
      expect(status.stdout.toString()).toContain("(cli upgraded)");

      expect((await run(["update", "skills/capshelf"])).exitCode).toBe(0);
      const after = await run(["ls", "--here"]);
      expect(after.stderr.toString()).not.toContain("⚠ this project's");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});

describe("a write command and an older skill", () => {
  test(
    "apply replaces an unedited skill and says to commit it",
    async () => {
      const { run, installed, lockPath } = await projectWithSkillFrom(
        "capshelf-pin-refresh",
        "0.1.0",
      );

      const dryRun = await run(["apply", "--dry-run"]);
      expect(dryRun.stderr.toString()).toContain("is from an older capshelf");
      expect(await file(installed).text()).toContain("skill from 0.1.0");

      const applied = await run(["apply"]);
      expect(applied.exitCode).toBe(0);
      expect(applied.stderr.toString()).toContain(
        "✓ updated skills/capshelf to match this capshelf",
      );
      expect(applied.stderr.toString()).toContain(
        "commit the changed files: .agents/skills/capshelf and .capshelf/capshelf.lock.json",
      );
      expect(await file(installed).text()).toBe(BUNDLED.files[0]!.content);
      const lock = await file(lockPath).json();
      expect(lock.items[LOCK_KEY].sha).toBe(await shaOfSystemItem(BUNDLED));
      expect((await run(["status", "--strict"])).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a read command only warns",
    async () => {
      const { run, installed } = await projectWithSkillFrom(
        "capshelf-pin-read",
        "0.1.0",
      );
      expect((await run(["ls", "--here"])).exitCode).toBe(0);
      expect(await file(installed).text()).toContain("skill from 0.1.0");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});

describe("a skill from a newer capshelf", () => {
  test(
    "commands say to upgrade, and a bare update keeps the skill",
    async () => {
      const { run, installed, content, lockPath } = await projectWithSkillFrom(
        "capshelf-pin-newer",
        "99.0.0",
      );
      const lockBefore = await file(lockPath).text();

      const listed = await run(["ls", "--here"]);
      expect(listed.stderr.toString()).toContain(
        "⚠ this project's skills/capshelf is newer than this capshelf",
      );
      expect(listed.stderr.toString()).toContain("Upgrade capshelf");

      const status = await run(["status"]);
      expect(status.stdout.toString()).toContain(
        "newer than this capshelf (from 99.0.0)",
      );

      const updated = await run(["update", "--json"]);
      expect(updated.exitCode).toBe(3);
      const row = objectItems(jsonOutput(updated), "items").find(
        (item) => item.key === LOCK_KEY,
      )!;
      expect(row.action).toBe("error");
      expect(row.error).toContain("not replacing skills/capshelf");
      expect(await file(installed).text()).toBe(content);
      expect(await file(lockPath).text()).toBe(lockBefore);

      const applied = await run(["apply", "--json"]);
      const applyRow = objectItems(jsonOutput(applied), "items").find(
        (item) => item.key === LOCK_KEY,
      )!;
      expect(applyRow.error).toContain("Upgrade capshelf");
      expect(applyRow.error).not.toContain("run `capshelf update");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a named update with --yes restores the bundled skill",
    async () => {
      const { run, installed, lockPath } = await projectWithSkillFrom(
        "capshelf-pin-newer-yes",
        "99.0.0",
      );
      expect(
        (await run(["update", "skills/capshelf", "--json"])).exitCode,
      ).toBe(3);

      expect((await run(["update", "skills/capshelf", "--yes"])).exitCode).toBe(
        0,
      );
      expect(await file(installed).text()).toBe(BUNDLED.files[0]!.content);
      const lock = await file(lockPath).json();
      expect(lock.items[LOCK_KEY].sha).toBe(await shaOfSystemItem(BUNDLED));
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "init on a fresh clone keeps the skill and its pin",
    async () => {
      const { run, project, dataRepo, installed, content, lockPath } =
        await projectWithSkillFrom("capshelf-pin-newer-init", "99.0.0");
      const lockBefore = await file(lockPath).text();
      await rm(join(project, ".capshelf", "local.json"));

      const init = await run(["init", "--data", dataRepo, "--no-pick"]);
      expect(init.exitCode).toBe(0);
      expect(init.stderr.toString()).toContain(
        "kept this project's skills/capshelf",
      );
      expect(await file(installed).text()).toBe(content);
      expect(await file(lockPath).text()).toBe(lockBefore);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});

describe("apply --dry-run and a system skill from another capshelf", () => {
  test(
    "an older unedited skill previews the refresh and writes nothing",
    async () => {
      const { run, installed, lockPath } = await projectWithSkillFrom(
        "capshelf-pin-dry-older",
        "0.1.0",
      );
      const installedBefore = await file(installed).text();
      const lockBefore = await file(lockPath).text();

      const dryRun = await run(["apply", "--dry-run"]);
      expect(dryRun.exitCode).toBe(0);
      expect(dryRun.stdout.toString()).toContain(
        "project/system/skills/capshelf would reconcile",
      );

      const json = await run(["apply", "--dry-run", "--json"]);
      expect(json.exitCode).toBe(0);
      const row = objectItems(jsonOutput(json), "items").find(
        (item) => item.key === LOCK_KEY,
      )!;
      expect(row.action).toBe("would-reconcile");
      expect(row.plannedSha).toBe(await shaOfSystemItem(BUNDLED));
      expect(jsonOutput(json).destructiveChanges).toEqual([]);

      expect(await file(installed).text()).toBe(installedBefore);
      expect(await file(lockPath).text()).toBe(lockBefore);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "an older edited skill still fails",
    async () => {
      const { run, installed } = await projectWithSkillFrom(
        "capshelf-pin-dry-edited",
        "0.1.0",
      );
      await writeFile(installed, "---\nname: capshelf\n---\n\nedited\n");
      const dryRun = await run(["apply", "--dry-run"]);
      expect(dryRun.exitCode).toBe(1);
      expect(dryRun.stderr.toString() + dryRun.stdout.toString()).toContain(
        "superseded bundled content",
      );
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a newer skill still says to upgrade",
    async () => {
      const { run } = await projectWithSkillFrom(
        "capshelf-pin-dry-newer",
        "99.0.0",
      );
      const dryRun = await run(["apply", "--dry-run"]);
      expect(dryRun.exitCode).toBe(1);
      expect(dryRun.stderr.toString() + dryRun.stdout.toString()).toContain(
        "Upgrade capshelf",
      );
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});

describe("systemPinAge", () => {
  const entry = {
    source: "system" as const,
    sha: "aaaaaaaaaaaa",
    cliVersion: "99.0.0",
    appliedAt: "2026-01-01T00:00:00.000Z",
  };

  test("a matching hash is current whatever the version says", () => {
    expect(systemPinAge(entry, "aaaaaaaaaaaa")).toBe("current");
  });

  test("a version that does not parse counts as older", () => {
    expect(systemPinAge({ ...entry, cliVersion: "1.0.0-rc.1" }, "b")).toBe(
      "older",
    );
  });
});
