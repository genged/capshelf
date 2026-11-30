import { expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  jsonOutput,
  objectItems,
  runInProcess,
  stringField,
} from "./cli-fixtures";
import { claudeCatalog, rootPlugin } from "./plugin-fixtures";
import type { PluginSpec } from "./plugin-fixtures";
import {
  initRemoteProject,
  pluginUpstream,
  pushPluginChange,
  skillText,
} from "./remote-fixtures";

const rootCatalog = claudeCatalog([{ name: "rooted", source: "./" }]);

function withFiles(files: Record<string, string>): PluginSpec {
  const base = rootPlugin();
  return { ...base, files: { ...base.files, ...files } };
}

test(
  "--list shows the root plugin, and its install hint works",
  async () => {
    const { project, env } = await initRemoteProject();
    const { url, work } = await pluginUpstream([rootPlugin()], {
      claude: rootCatalog,
    });
    const commit = (
      await $`git -C ${work} rev-parse HEAD`.quiet().text()
    ).trim();
    const run = runInProcess(project);
    const listed = await run(["add", url, "--list"], env);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout.toString()).toBe(
      [
        `  repo      ${url}`,
        "  ref       main",
        `  commit    ${commit}`,
        "  found     2 skills in 1 plugin  (.claude-plugin/marketplace.json)",
        "",
        "  .   plugin rooted: Plugin at the root",
        "    MCP servers: web",
        "    one      One",
        "    two      Two",
        "",
        `  install one:   capshelf add ${url} --path skills/one`,
        `  install some:  capshelf add ${url}`,
        `  details:       capshelf add ${url} --list --json`,
        `  install a whole plugin:  capshelf add ${url} --plugin`,
        "  Codex sees the skills only.",
        "",
      ].join("\n"),
    );

    const refused = await run(["add", url, "--plugin"], env);
    expect(refused.exitCode).toBe(3);
    expect(refused.stderr.toString()).toContain(
      "not installing plugins/rooted without consent — it starts 1 MCP server",
    );
    expect(refused.stderr.toString()).toMatch(
      /web\s+https:\/\/mcp\.example\.com\/mcp/,
    );
    expect(existsSync(join(project, ".agents", "skills", "rooted"))).toBe(
      false,
    );

    const scoped = await run(["add", url, "--list", "--plugin"], env);
    expect(scoped.exitCode).toBe(0);
    expect(scoped.stdout.toString()).toContain("found     2 skills in .");
    expect(scoped.stdout.toString()).toContain(`add ${url} --plugin`);
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

test(
  "without --plugin the root plugin's skills stay on offer",
  async () => {
    const { project, env } = await initRemoteProject();
    const { url } = await pluginUpstream([rootPlugin()], {
      claude: rootCatalog,
    });
    const run = runInProcess(project);
    const bare = await run(["add", url, "--yes"], env);
    expect(bare.exitCode).toBe(3);
    expect(bare.stderr.toString()).toContain("2 skills found in");
    expect(bare.stderr.toString()).toContain(`capshelf add ${url} --plugin`);
    const dot = await run(["add", url, "--path", ".", "--yes"], env);
    expect(dot.exitCode).toBe(3);
    expect(dot.stderr.toString()).toContain("no SKILL.md at SKILL.md");
    expect(dot.stderr.toString()).toContain(`capshelf add ${url} --plugin`);
    const one = await run(["add", url, "--path", "skills/one", "--yes"], env);
    expect(one.exitCode).toBe(0);
    expect(one.stderr.toString()).toContain(
      "does not install the plugin's MCP servers: web",
    );
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

test(
  "a root with SKILL.md lists as before, and --path . installs that skill",
  async () => {
    const { project, env } = await initRemoteProject();
    const { url } = await pluginUpstream(
      [withFiles({ "SKILL.md": skillText("root", "Root skill") })],
      { claude: rootCatalog },
    );
    const run = runInProcess(project);
    const listed = await run(["add", url, "--list", "--json"], env);
    expect(objectItems(jsonOutput(listed), "plugins")).toEqual([]);
    const added = await run(
      ["add", url, "--path", ".", "--as", "root", "--yes", "--json"],
      env,
    );
    expect(added.exitCode).toBe(0);
    expect(stringField(jsonOutput(added), "kind")).toBe("skills");
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

test(
  "--plugin refuses a subpath, a root with no manifest, --as, and a shelf ref",
  async () => {
    const { project, env } = await initRemoteProject();
    const rooted = await pluginUpstream([rootPlugin()], {
      claude: rootCatalog,
    });
    const plain = await pluginUpstream(
      [{ dir: ".", skills: [{ name: "one", description: "One" }] }],
      { claude: rootCatalog },
    );
    const run = runInProcess(project);
    const cases: Array<[string[], string]> = [
      [
        [rooted.url, "--plugin", "--path", "skills/one"],
        "the command also names skills/one",
      ],
      [[plain.url, "--plugin"], "is not a plugin at main"],
      [[rooted.url, "--plugin", "--as", "x"], "cannot rename a plugin"],
      [["skills/placeholder", "--plugin"], "applies to a repository URL only"],
    ];
    for (const [args, message] of cases) {
      const result = await run(["add", ...args, "--yes"], env);
      expect(result.exitCode).toBe(3);
      expect(result.stderr.toString()).toContain(message);
    }
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

test(
  "a root plugin and a subdirectory plugin list side by side",
  async () => {
    const { project, env } = await initRemoteProject();
    const { url } = await pluginUpstream(
      [
        rootPlugin(),
        {
          dir: "plugins/sub",
          manifestName: "sub",
          skills: [{ name: "inner", description: "Inner" }],
        },
      ],
      {
        claude: claudeCatalog([
          { name: "rooted", source: "./" },
          { name: "sub", source: "./plugins/sub" },
        ]),
      },
    );
    const listed = await runInProcess(project)(["add", url, "--list"], env);
    const stdout = listed.stdout.toString();
    expect(stdout).toContain("found     1 plugin and 2 skills");
    expect(stdout).toContain(`add ${url} --path plugins/sub\n`);
    expect(stdout).toContain(`add ${url} --plugin\n`);
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

test(
  "the commands that capshelf suggests keep --ref",
  async () => {
    const { project, env } = await initRemoteProject();
    const up = await pluginUpstream([rootPlugin()], { claude: rootCatalog });
    await $`git -C ${up.work} push -q origin main:v2`.quiet();
    const run = runInProcess(project);
    const at = ["add", up.url, "--ref", "v2"];
    const command = `capshelf add ${up.url} --ref v2`;
    const listed = (await run([...at, "--list"], env)).stdout.toString();
    for (const rest of ["--path skills/one", "--list --json", "--plugin"]) {
      expect(listed).toContain(`${command} ${rest}\n`);
    }
    expect(listed).toContain(`install some:  ${command}\n`);
    for (const args of [[], ["--path", "."]]) {
      const refused = await run([...at, ...args], env);
      expect(refused.stderr.toString()).toContain(`${command} --plugin`);
    }
    const one = await run([...at, "--path", "skills/one", "--yes"], env);
    expect(one.stderr.toString()).toContain(`${command} --plugin`);
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

test(
  "a manifest skills path adds no skill to plain add",
  async () => {
    const { project, env } = await initRemoteProject();
    const { url } = await pluginUpstream(
      [
        {
          dir: ".",
          manifestName: "rooted",
          manifestSkills: "./custom",
          skills: [{ name: "one", description: "One" }],
          files: { "custom/two/SKILL.md": skillText("two", "Two") },
        },
      ],
      { claude: rootCatalog },
    );
    const run = runInProcess(project);
    const listed = jsonOutput(await run(["add", url, "--list", "--json"], env));
    expect(
      objectItems(listed, "skills").map((row) => stringField(row, "subpath")),
    ).toEqual(["skills/one"]);
    expect(objectItems(listed, "plugins")[0]?.skills).toBe(1);
    const added = await run(["add", url, "--yes", "--json"], env);
    expect(added.exitCode).toBe(0);
    expect(stringField(jsonOutput(added), "subpath")).toBe("skills/one");
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

test(
  "a root plugin with no catalog shows in --list and in the hint",
  async () => {
    const { project, env } = await initRemoteProject();
    const { url } = await pluginUpstream([{ ...rootPlugin(), skills: [] }], {});
    const run = runInProcess(project);
    const text = (await run(["add", url, "--list"], env)).stdout.toString();
    expect(text).toContain("  .   plugin rooted: Plugin at the root");
    expect(text).toContain(`capshelf add ${url} --plugin`);
    const listed = jsonOutput(await run(["add", url, "--list", "--json"], env));
    const row = objectItems(listed, "plugins")[0];
    expect(row?.source).toBe(".");
    expect(row?.installable).toBe(true);
    expect(row?.mcpServers).toEqual(["web"]);
    const bare = await run(["add", url], env);
    expect(bare.exitCode).toBe(3);
    expect(bare.stderr.toString()).toContain(`capshelf add ${url} --plugin`);
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

test(
  "--list does not suggest --plugin for a root that cannot install",
  async () => {
    const { project, env } = await initRemoteProject();
    const up = await pluginUpstream([rootPlugin()], { claude: rootCatalog });
    await $`ln -s /usr/bin/env ${join(up.work, "tool")}`.quiet();
    await $`git -C ${up.work} add -A`.quiet();
    await $`git -C ${up.work} commit -qm link`.quiet();
    await $`git -C ${up.work} push -q origin main`.quiet();
    const run = runInProcess(project);
    for (const args of [["--list"], ["--list", "--plugin"]]) {
      const listed = await run(["add", up.url, ...args], env);
      expect(listed.exitCode).toBe(0);
      expect(listed.stdout.toString()).not.toContain("install a whole plugin");
      expect(listed.stderr.toString()).toContain("tool is a symlink");
    }
    const listed = jsonOutput(
      await run(["add", up.url, "--list", "--json"], env),
    );
    expect(objectItems(listed, "plugins")[0]?.installable).toBe(false);
    const bare = await run(["add", up.url], env);
    expect(bare.stderr.toString()).not.toContain("--plugin");
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

test(
  "a root plugin with no skills names --plugin",
  async () => {
    const { project, env } = await initRemoteProject();
    const { url } = await pluginUpstream([{ ...rootPlugin(), skills: [] }], {
      claude: rootCatalog,
    });
    const run = runInProcess(project);
    const listed = await run(["add", url, "--list"], env);
    expect(listed.stdout.toString()).toContain("plugin rooted");
    expect(listed.stdout.toString()).not.toContain("install some");
    const bare = await run(["add", url], env);
    expect(bare.exitCode).toBe(3);
    expect(bare.stderr.toString()).toContain(`capshelf add ${url} --plugin`);
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

test(
  "a root plugin installs, updates, and is adopted whole",
  async () => {
    const { project, dataRepo, env } = await initRemoteProject();
    const upstream = await pluginUpstream(
      [
        withFiles({
          ".gitignore": "node_modules/\n",
          "assets/a.svg": "<svg/>",
        }),
      ],
      { claude: rootCatalog },
    );
    const run = runInProcess(project);
    const added = await run(
      ["add", upstream.url, "--plugin", "--yes", "--json"],
      env,
    );
    expect(added.exitCode).toBe(0);
    expect(stringField(jsonOutput(added), "subpath")).toBe(".");
    const installed = join(project, ".agents", "skills", "rooted");
    const tracked = (await $`git -C ${upstream.work} ls-files`.quiet().text())
      .trim()
      .split("\n");
    for (const path of tracked) {
      expect(await readFile(join(installed, path), "utf-8")).toBe(
        await readFile(join(upstream.work, path), "utf-8"),
      );
    }
    const again = await run(
      ["add", upstream.url, "--plugin", "--yes", "--json"],
      env,
    );
    expect(stringField(jsonOutput(again), "action")).toBe("already-current");
    expect((await run(["status", "--strict"], env)).exitCode).toBe(0);

    await pushPluginChange(upstream, "README.md", "# changed\n");
    const checked = await run(["status", "--check-upstream", "--json"], env);
    expect(checked.stdout.toString()).toContain('"state": "update_available"');
    const updated = await run(
      ["update", "plugins/rooted", "--yes", "--json"],
      env,
    );
    expect(updated.exitCode).toBe(0);
    expect(await readFile(join(installed, "README.md"), "utf-8")).toBe(
      "# changed\n",
    );
    expect((await run(["status", "--strict"], env)).exitCode).toBe(0);

    const adopted = await run(
      ["share", "plugins/rooted", "--adopt", "--yes", "--json", "-m", "adopt"],
      env,
    );
    expect(adopted.stderr.toString()).not.toContain("✗");
    expect(adopted.exitCode).toBe(0);
    for (const path of tracked) {
      expect(existsSync(join(dataRepo, "plugins", "rooted", path))).toBe(true);
    }
    expect(
      (await $`git -C ${dataRepo} status --porcelain`.quiet().text()).trim(),
    ).toBe("");
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);
