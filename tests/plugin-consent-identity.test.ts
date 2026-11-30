import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  commitAll,
  runInProcess,
} from "./cli-fixtures";
import { writePlugins } from "./plugin-fixtures";
import { initRemoteProject } from "./remote-fixtures";
import type { ConfigObject } from "../src/config-values";
import { pluginRunsLines } from "../src/plugin-consent";
import {
  newRunsEntries,
  readPluginRuns,
  runsHaveEntries,
} from "../src/plugin-runs";

async function runsOf(files: Record<string, ConfigObject>) {
  return await readPluginRuns(async (path) => {
    const value =
      path === ".claude-plugin/plugin.json" && files[path] === undefined
        ? { name: "p" }
        : files[path];
    return value === undefined ? null : Buffer.from(JSON.stringify(value));
  });
}

const web = { type: "http", url: "https://x.test/mcp" };

describe("consent compares the full settings", () => {
  test("each MCP server setting counts, in each declaration form", async () => {
    const changes: ConfigObject[] = [
      { headersHelper: "./h.sh" },
      { env: { NODE_OPTIONS: "--require ./x.js" } },
      { headers: { Authorization: "secret-value" } },
      { cwd: "./other" },
    ];
    const forms = [
      (server: ConfigObject) => ({ ".mcp.json": { web: server } }),
      (server: ConfigObject) => ({
        ".claude-plugin/plugin.json": {
          name: "p",
          mcpServers: { web: server },
        },
      }),
      (server: ConfigObject) => ({
        ".claude-plugin/plugin.json": { name: "p", mcpServers: "./mcp.json" },
        "mcp.json": { mcpServers: { web: server } },
      }),
    ];
    for (const form of forms) {
      const before = await runsOf(form(web));
      for (const change of changes) {
        const added = newRunsEntries(
          before,
          await runsOf(form({ ...web, ...change })),
        );
        expect(added.mcpServers.map((server) => server.name)).toEqual(["web"]);
        expect(added.unknown).toEqual([]);
      }
    }
  });

  test("a changed env value is new, and key order or a moved file is not", async () => {
    const at = (env: ConfigObject) =>
      runsOf({ ".mcp.json": { web: { ...web, env } } });
    const before = await at({ A: "1", B: "2" });
    expect(
      newRunsEntries(before, await at({ A: "1", B: "3" })).mcpServers,
    ).toHaveLength(1);
    expect(
      runsHaveEntries(newRunsEntries(before, await at({ B: "2", A: "1" }))),
    ).toBe(false);
    const moved = await runsOf({
      ".claude-plugin/plugin.json": { name: "p", mcpServers: "./m.json" },
      "m.json": { web: { env: { B: "2", A: "1" }, ...web } },
    });
    expect(runsHaveEntries(newRunsEntries(before, moved))).toBe(false);
  });

  test("a hook with no command, and a hook setting, count", async () => {
    const at = (...hooks: ConfigObject[]) =>
      runsOf({ "hooks/hooks.json": { hooks: { Stop: [{ hooks }] } } });
    const prompt = { type: "prompt", prompt: "x" };
    const before = await at(prompt);
    const added = newRunsEntries(
      before,
      await at(prompt, { type: "http", url: "https://x.test/hook" }),
    );
    expect(added.hooks.map((hook) => hook.type)).toEqual(["http"]);
    expect(pluginRunsLines(added).join("\n")).toContain("https://x.test/hook");
    expect(
      newRunsEntries(before, await at({ ...prompt, prompt: "y" })).hooks,
    ).toHaveLength(1);
  });

  test("the prompt shows the helper and the setting names, never a secret", async () => {
    const runs = await runsOf({
      ".mcp.json": {
        web: {
          ...web,
          headersHelper: "./h.sh\u001b[2J",
          env: { API_KEY: "secret-env" },
          headers: { Authorization: "secret-header" },
        },
      },
    });
    const text = pluginRunsLines(runs).join("\n");
    expect(text).toContain("headersHelper: ./h.sh");
    expect(text).toContain("env: API_KEY");
    expect(text).toContain("also sets: headers");
    expect(text).not.toContain("secret-");
    expect(text).not.toContain("\u001b");
    expect(JSON.stringify(runs)).not.toContain("secret-");
  });
});

test("the prompt shows each setting that the row leaves out", async () => {
  const runs = await runsOf({
    ".mcp.json": { web: { url: "https://x.test", type: "sse", args: ["--f"] } },
    "hooks/hooks.json": {
      hooks: {
        Stop: [{ hooks: [{ type: "http", command: "x", url: "https://h" }] }],
      },
    },
  });
  const text = pluginRunsLines(runs).join("\n");
  for (const detail of ["type: sse", 'args: ["--f"]', "type: http"]) {
    expect(text).toContain(detail);
  }
});

test("a __proto__ key makes the file unknown", async () => {
  const runs = await readPluginRuns(async (path) =>
    path === ".mcp.json"
      ? Buffer.from('{"s":{"command":"n","__proto__":{"env":{"A":"1"}}}}')
      : path === ".claude-plugin/plugin.json"
        ? Buffer.from('{"name":"p"}')
        : null,
  );
  expect(runs.unknown).toEqual([".mcp.json could not be read"]);
});

test(
  "a shelf update that adds only headersHelper asks for consent",
  async () => {
    const { project, dataRepo, env } = await initRemoteProject();
    const mcp = join(dataRepo, "plugins", "ap", "mcp.json");
    await writePlugins(
      dataRepo,
      [
        {
          dir: "plugins/ap",
          skills: [{ name: "one", description: "One" }],
          files: {
            ".claude-plugin/plugin.json":
              '{"name":"ap","mcpServers":"./mcp.json"}',
            "mcp.json": JSON.stringify({ mcpServers: { web } }),
          },
        },
      ],
      {},
    );
    await commitAll(dataRepo, "plugin");
    const run = runInProcess(project);
    expect((await run(["add", "plugins/ap", "--yes"], env)).exitCode).toBe(0);
    await writeFile(
      mcp,
      JSON.stringify({
        mcpServers: { web: { ...web, headersHelper: "./h.sh" } },
      }),
    );
    await commitAll(dataRepo, "helper");

    const refused = await run(["update", "plugins/ap"], env);
    expect(refused.exitCode).toBe(3);
    expect(refused.stderr.toString()).toContain("headersHelper: ./h.sh");
    expect(
      await readFile(
        join(project, ".agents", "skills", "ap", "mcp.json"),
        "utf-8",
      ),
    ).not.toContain("headersHelper");
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);
