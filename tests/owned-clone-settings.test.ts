import { $ } from "bun";
import { describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { lockPath } from "../src/paths";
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
    effort?: string;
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

  describe("--pick of a path that names no value", () => {
    async function snapshot(project: string, remote: string) {
      return {
        refs: await $`git -C ${remote} for-each-ref`.text(),
        lock: await readFile(lockPath(project), "utf-8"),
        settings: await readFile(settingsPath(project), "utf-8"),
      };
    }

    test(
      "a missing pick exits 3, names the pick and the file, and changes nothing",
      async () => {
        const { run, project, remote } = await setup("direct");
        await editSettings(project, (settings) => {
          settings.effort = "high";
        });
        const before = await snapshot(project, remote);
        const refused = run(project, [
          "promote",
          "settings/tools",
          "--pick",
          "modle",
          "--yes",
        ]);
        expect(refused.exitCode).toBe(3);
        expect(refused.stderr).toContain("modle");
        expect(refused.stderr).toContain(join(".claude", "settings.json"));
        expect(await snapshot(project, remote)).toEqual(before);
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );

    test(
      "a valid pick with a missing pick publishes nothing",
      async () => {
        const { run, project, remote } = await setup("direct");
        await editSettings(project, (settings) => {
          settings.effort = "high";
        });
        const before = await snapshot(project, remote);
        const refused = run(project, [
          "promote",
          "settings/tools",
          "--pick",
          "effort",
          "--pick",
          "modle",
          "--yes",
        ]);
        expect(refused.exitCode).toBe(3);
        expect(refused.stderr).toContain("modle");
        expect(await snapshot(project, remote)).toEqual(before);
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );

    test.each(["constructor", "toString", "__proto__", "permissions.toString"])(
      "an inherited name %s is refused with exit 3 and changes nothing",
      async (pick) => {
        const { run, project, remote } = await setup("direct");
        const before = await snapshot(project, remote);
        const refused = run(project, [
          "promote",
          "settings/tools",
          "--pick",
          pick,
          "--yes",
        ]);
        expect(refused.exitCode).toBe(3);
        expect(refused.stderr).toContain(pick);
        expect(await snapshot(project, remote)).toEqual(before);
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );

    test(
      "a valid pick with an inherited name publishes nothing",
      async () => {
        const { run, project, remote } = await setup("direct");
        await editSettings(project, (settings) => {
          settings.effort = "high";
        });
        const before = await snapshot(project, remote);
        const refused = run(project, [
          "promote",
          "settings/tools",
          "--pick",
          "effort",
          "--pick",
          "constructor",
          "--yes",
        ]);
        expect(refused.exitCode).toBe(3);
        expect(refused.stderr).toContain("constructor");
        expect(await snapshot(project, remote)).toEqual(before);
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );

    test(
      "--json reports the error with exit 3",
      async () => {
        const { run, project } = await setup("direct");
        const refused = run(project, [
          "promote",
          "settings/tools",
          "--pick",
          "modle",
          "--json",
        ]);
        expect(refused.exitCode).toBe(3);
        const report = JSON.parse(refused.stdout || refused.stderr);
        expect(JSON.stringify(report)).toContain("modle");
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );

    test(
      "a missing pick with no generated output exits 3 and changes nothing",
      async () => {
        const { run, project, remote } = await setup("direct");
        await rm(settingsPath(project));
        const refs = await $`git -C ${remote} for-each-ref`.text();
        const lock = await readFile(lockPath(project), "utf-8");
        const refused = run(project, [
          "promote",
          "settings/tools",
          "--pick",
          "modle",
          "--yes",
        ]);
        expect(refused.exitCode).toBe(3);
        expect(refused.stderr).toContain("modle");
        expect(refused.stderr).toContain("no generated output exists");
        expect(await $`git -C ${remote} for-each-ref`.text()).toBe(refs);
        expect(await readFile(lockPath(project), "utf-8")).toBe(lock);
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );

    test(
      "promote without --pick and with no generated output is unchanged",
      async () => {
        const { run, project, remote } = await setup("direct");
        await rm(settingsPath(project));
        const refs = await $`git -C ${remote} for-each-ref`.text();
        const result = run(project, ["promote", "settings/tools", "--yes"]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("already-current");
        expect(await $`git -C ${remote} for-each-ref`.text()).toBe(refs);
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );

    test(
      "a pick of a value the fragment already gives stays already-current",
      async () => {
        const { run, project } = await setup("direct");
        const result = run(project, [
          "promote",
          "settings/tools",
          "--pick",
          "model",
          "--yes",
        ]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("already-current");
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );

    test(
      "an mcp fragment accepts a pick that exists in one output only",
      async () => {
        const { run, project, remote, seed } = await setup("direct");
        await mkdir(join(seed, "mcp", "gh"), { recursive: true });
        await writeFile(
          join(seed, "mcp", "gh", "claude.json"),
          '{"mcpServers":{"gh":{"command":"gh-mcp"}}}\n',
        );
        await writeFile(
          join(seed, "mcp", "gh", "codex.toml"),
          '[mcp_servers.gh]\ncommand = "gh-mcp"\n',
        );
        await $`git -C ${seed} add -A`.quiet();
        await $`git -C ${seed} commit -qm ${"mcp"}`.quiet();
        await $`git -C ${seed} push -q origin main`.quiet();
        expect(run(project, ["add", "mcp/gh", "--yes"]).exitCode).toBe(0);

        const mcpPath = join(project, ".mcp.json");
        const mcp = JSON.parse(await readFile(mcpPath, "utf-8"));
        mcp.mcpServers.gh.env = { TOKEN: "x" };
        await writeFile(mcpPath, JSON.stringify(mcp));
        const codexPath = join(project, ".codex", "config.toml");
        await writeFile(
          codexPath,
          `${await readFile(codexPath, "utf-8")}[mcp_servers.cx]\ncommand = "cx"\n`,
        );

        const before = await snapshot(project, remote);
        const refused = run(project, [
          "promote",
          "mcp/gh",
          "--pick",
          "mcpServers.nw",
          "--yes",
        ]);
        expect(refused.exitCode).toBe(3);
        expect(refused.stderr).toContain("mcpServers.nw");
        expect(refused.stderr).toContain(".mcp.json");
        expect(refused.stderr).toContain(join(".codex", "config.toml"));
        expect(await snapshot(project, remote)).toEqual(before);

        const accepted = run(project, [
          "promote",
          "mcp/gh",
          "--pick",
          "mcp_servers.cx",
          "--yes",
        ]);
        expect(accepted.exitCode).toBe(0);
        expect(
          await $`git -C ${remote} show ${"main:mcp/gh/codex.toml"}`.text(),
        ).toContain("mcp_servers.cx");
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );
  });
});
