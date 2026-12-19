import { $ } from "bun";
import { describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CLI_INTEGRATION_TEST_TIMEOUT_MS, tempDir } from "./cli-fixtures";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

async function machine() {
  const home = await tempDir("capshelf-owned-set-home-");
  const env = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: join(home, "data"),
    XDG_CONFIG_HOME: join(home, "config"),
    CAPSHELF_HOME: undefined,
    CAPSHELF_NO_SELF_UPDATE: "1",
    GIT_AUTHOR_NAME: "capshelf",
    GIT_AUTHOR_EMAIL: "capshelf@example.invalid",
    GIT_COMMITTER_NAME: "capshelf",
    GIT_COMMITTER_EMAIL: "capshelf@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  return (cwd: string, args: string[]) => {
    const result = Bun.spawnSync({
      cmd: [process.execPath, CLI, ...args],
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
}

async function setup(mode: "pr" | "direct") {
  const root = await tempDir("capshelf-owned-set-remote-");
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  await $`git init -q --bare -b main ${remote}`.quiet();
  await $`git clone -q ${remote} ${seed}`.quiet();
  await $`git -C ${seed} config user.name seed`.quiet();
  await $`git -C ${seed} config user.email seed@example.invalid`.quiet();
  await mkdir(join(seed, "settings", "security"), { recursive: true });
  await mkdir(join(seed, "settings", "tools"), { recursive: true });
  await writeFile(
    join(seed, "settings", "security", "settings.json"),
    '{"permissions":{"deny":["Bash(rm -rf:*)"],"allow":["Read(*)"]}}\n',
  );
  await writeFile(
    join(seed, "settings", "tools", "settings.json"),
    '{"model":"opus","permissions":{"allow":["Bash(npm test)","Read(*)"]}}\n',
  );
  await $`git -C ${seed} add -A`.quiet();
  await $`git -C ${seed} commit -qm ${"settings"}`.quiet();
  await $`git -C ${seed} push -q origin main`.quiet();
  const project = await tempDir("capshelf-owned-set-project-");
  await $`git -C ${project} init -q`.quiet();
  const run = await machine();
  const url = pathToFileURL(remote).href;
  expect(
    run(project, ["init", "--data", url, "--mode", mode, "--no-pick"]).exitCode,
  ).toBe(0);
  expect(run(project, ["add", "settings/security"]).exitCode).toBe(0);
  expect(run(project, ["add", "settings/tools"]).exitCode).toBe(0);
  return { run, project, remote, seed };
}

const settingsPath = (project: string) =>
  join(project, ".claude", "settings.json");

async function editSettings(
  project: string,
  change: (settings: {
    model?: string;
    permissions: { allow: string[]; deny: string[] };
  }) => void,
): Promise<void> {
  const settings = JSON.parse(await readFile(settingsPath(project), "utf-8"));
  change(settings);
  await writeFile(settingsPath(project), JSON.stringify(settings, null, 2));
}

async function remoteJson(remote: string, ref: string, path: string) {
  return JSON.parse(await $`git -C ${remote} show ${`${ref}:${path}`}`.text());
}

describe("settings edited in the project file", () => {
  test(
    "promote sends the values one fragment owns, and --pick adds a project value",
    async () => {
      const { run, project, remote } = await setup("direct");
      await editSettings(project, (settings) => {
        settings.model = "sonnet";
        settings.permissions.deny.push("Bash(curl:*internal*)");
        settings.permissions.allow.push("Bash(make build)");
      });
      const status = run(project, ["status"]);
      expect(status.stdout).toContain("changed in the project: model changed");

      expect(
        run(project, ["promote", "settings/tools", "--yes"]).exitCode,
      ).toBe(0);
      const tools = await remoteJson(
        remote,
        "main",
        "settings/tools/settings.json",
      );
      expect(tools.model).toBe("sonnet");
      expect(tools.permissions.allow).not.toContain("Bash(make build)");

      expect(
        run(project, [
          "promote",
          "settings/security",
          "--pick",
          "permissions.deny",
          "--yes",
        ]).exitCode,
      ).toBe(0);
      const security = await remoteJson(
        remote,
        "main",
        "settings/security/settings.json",
      );
      expect(security.permissions.deny).toEqual([
        "Bash(rm -rf:*)",
        "Bash(curl:*internal*)",
      ]);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "promote --pick on an object path skips entries another fragment gives",
    async () => {
      const { run, project, remote } = await setup("direct");
      await editSettings(project, (settings) => {
        settings.permissions.allow.push("Bash(make build)");
      });
      expect(
        run(project, [
          "promote",
          "settings/security",
          "--pick",
          "permissions",
          "--yes",
        ]).exitCode,
      ).toBe(0);
      const security = await remoteJson(
        remote,
        "main",
        "settings/security/settings.json",
      );
      expect(security.permissions.allow).toEqual([
        "Read(*)",
        "Bash(make build)",
      ]);
      expect(security.permissions.deny).toEqual(["Bash(rm -rf:*)"]);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "a value that two fragments give stops promote and names both",
    async () => {
      const { run, project } = await setup("direct");
      await editSettings(project, (settings) => {
        settings.permissions.allow = settings.permissions.allow.filter(
          (rule) => rule !== "Read(*)",
        );
      });
      const refused = run(project, ["promote", "settings/tools", "--yes"]);
      expect(refused.exitCode).toBe(3);
      expect(refused.stderr).toContain("settings/security/settings.json");
      expect(refused.stderr).toContain("settings/tools/settings.json");
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "pr mode: status names the proposal, and update after the merge takes main",
    async () => {
      const { run, project, seed } = await setup("pr");
      await editSettings(project, (settings) => {
        settings.model = "sonnet";
        settings.permissions.allow.push("Bash(make)");
      });
      expect(
        run(project, ["promote", "settings/tools", "--yes"]).exitCode,
      ).toBe(0);
      expect(run(project, ["status"]).stdout).toContain(
        "proposed on propose/settings-tools",
      );
      await $`git -C ${seed} fetch -q`.quiet();
      await $`git -C ${seed} merge -q --ff-only origin/propose/settings-tools`.quiet();
      const path = join(seed, "settings", "tools", "settings.json");
      const reviewed = JSON.parse(await readFile(path, "utf-8"));
      reviewed.effort = "high";
      await writeFile(path, JSON.stringify(reviewed));
      await $`git -C ${seed} commit -qam ${"review"}`.quiet();
      await $`git -C ${seed} push -q origin main`.quiet();

      expect(run(project, ["update", "settings/tools"]).exitCode).toBe(0);
      const settings = JSON.parse(
        await readFile(settingsPath(project), "utf-8"),
      );
      expect(settings.model).toBe("sonnet");
      expect(settings.effort).toBe("high");
      expect(settings.permissions.allow).toContain("Bash(make)");
      expect(run(project, ["status", "--strict"]).exitCode).toBe(0);
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );

  test(
    "get-path names the project file, and --source the data repo file",
    async () => {
      const { run, project } = await setup("pr");
      expect(run(project, ["get-path", "settings/tools"]).stdout.trim()).toBe(
        settingsPath(project),
      );
      expect(
        run(project, ["get-path", "settings/tools", "--source"]).stdout,
      ).toContain(join("settings", "tools", "settings.json"));
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
  test(
    "update keeps a proposed settings edit while its pull request is open",
    async () => {
      const { run, project } = await setup("pr");
      await editSettings(project, (settings) => {
        settings.model = "sonnet";
      });
      expect(
        run(project, ["promote", "settings/tools", "--yes"]).exitCode,
      ).toBe(0);
      run(project, ["update"]);
      const settings = JSON.parse(
        await readFile(settingsPath(project), "utf-8"),
      );
      expect(settings.model).toBe("sonnet");
      expect(run(project, ["status"]).stdout).toContain(
        "proposed on propose/settings-tools",
      );
    },
    CLI_INTEGRATION_TEST_TIMEOUT_MS,
  );
});
