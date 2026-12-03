import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildContextCost,
  estimateTokens,
  LONG_DESCRIPTION_TOKENS,
} from "../src/context-cost";
import type { ContextCostInput, TargetContextCost } from "../src/context-cost";
import type { ExternalUserSkill } from "../src/external";
import type { LockEntryV4, WritableLock } from "../src/lock";
import { emptyRemotesLock } from "../src/remotes-lock";
import { formatContextCostHuman } from "../src/status-format";
import { contextCostLines } from "../src/ui/shared/view-model";

const dataEntry: LockEntryV4 = {
  source: "data",
  sourcePinDigest: "L",
  sourceCommit: "c1",
  appliedAt: "t",
};

function lock(items: Record<string, LockEntryV4>): WritableLock {
  return { version: 5, items };
}

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

function skillMd(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\nbody\n`;
}

async function tempDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "capshelf-context-"));
}

function input(
  project: string,
  overrides: Partial<ContextCostInput> = {},
): ContextCostInput {
  return {
    project,
    projectLock: lock({}),
    localLock: lock({}),
    remotes: emptyRemotesLock(),
    skillsShNames: new Set(),
    externalClaudePlugins: [],
    userSkills: [],
    piUserSkillRoots: [],
    ...overrides,
  };
}

function target(
  targets: TargetContextCost[],
  id: TargetContextCost["target"],
): TargetContextCost {
  const found = targets.find((entry) => entry.target === id);
  if (found === undefined) throw new Error(`no ${id} target`);
  return found;
}

describe("estimateTokens", () => {
  test("counts code points, four to a token, rounded up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    // Four emoji are eight UTF-16 units but four characters.
    expect(estimateTokens("😀😀😀😀")).toBe(1);
  });
});

describe("buildContextCost", () => {
  test("counts each skill folder once per target and names its owner", async () => {
    const project = await tempDir();
    const agents = join(project, ".agents", "skills");
    await write(
      join(agents, "shelf", "SKILL.md"),
      skillMd("shelf", "From the shelf."),
    );
    await write(
      join(agents, "remote-one", "SKILL.md"),
      skillMd("remote-one", "Pinned elsewhere."),
    );
    await write(
      join(agents, "third", "SKILL.md"),
      skillMd("third", "From skills.sh."),
    );
    await write(
      join(agents, "handmade", "SKILL.md"),
      skillMd("handmade", "No tool owns it."),
    );
    await mkdir(join(project, ".claude", "skills"), { recursive: true });
    for (const name of ["shelf", "remote-one", "third"]) {
      await symlink(
        join("..", "..", ".agents", "skills", name),
        join(project, ".claude", "skills", name),
      );
    }
    const remotes = emptyRemotesLock();
    remotes.items["remote/skills/remote-one"] = {
      upstream: "https://example.invalid/r.git",
      ref: "main",
      subpath: "skills/remote-one",
      sourceCommit: "c",
      sourcePinDigest: "d",
      appliedAt: "t",
    };

    const report = await buildContextCost(
      input(project, {
        projectLock: lock({ "data/skills/shelf": dataEntry }),
        remotes,
        skillsShNames: new Set(["third"]),
      }),
    );

    const claude = target(report.targets, "claude");
    expect(claude.skills.map((skill) => [skill.name, skill.owner])).toEqual([
      ["remote-one", "capshelf"],
      ["shelf", "capshelf"],
      ["third", "skills.sh"],
    ]);
    const codex = target(report.targets, "codex");
    expect(codex.skills.map((skill) => [skill.name, skill.owner])).toEqual([
      ["handmade", "project"],
      ["remote-one", "capshelf"],
      ["shelf", "capshelf"],
      ["third", "skills.sh"],
    ]);
    expect(codex.skillCount).toBe(4);
    expect(codex.estimatedTokens).toBe(
      estimateTokens("handmadeNo tool owns it.") +
        estimateTokens("remote-onePinned elsewhere.") +
        estimateTokens("shelfFrom the shelf.") +
        estimateTokens("thirdFrom skills.sh."),
    );
    expect(report.estimate).toEqual({
      method: "characters/4",
      longDescriptionTokens: LONG_DESCRIPTION_TOKENS,
    });
  });

  test("a personal Claude skill shadows the project skill for Claude only", async () => {
    const project = await tempDir();
    const home = await tempDir();
    await write(
      join(project, ".claude", "skills", "dup", "SKILL.md"),
      skillMd("dup", "Project copy."),
    );
    await write(
      join(project, ".agents", "skills", "dup", "SKILL.md"),
      skillMd("dup", "Project copy."),
    );
    const userSkill = (surface: "claude" | "codex"): ExternalUserSkill => ({
      kind: "skills",
      name: "dup",
      surface,
      path: join(home, surface, "dup"),
      shadows: [],
    });
    await write(
      join(home, "claude", "dup", "SKILL.md"),
      skillMd("dup", "Personal."),
    );
    await write(
      join(home, "codex", "dup", "SKILL.md"),
      skillMd("dup", "Personal."),
    );

    const report = await buildContextCost(
      input(project, { userSkills: [userSkill("claude"), userSkill("codex")] }),
    );

    const claude = target(report.targets, "claude");
    expect(
      claude.skills.map((skill) => [skill.owner, skill.shadowed === true]),
    ).toEqual([
      ["project", true],
      ["user", false],
    ]);
    expect(claude.skillCount).toBe(1);
    expect(claude.estimatedTokens).toBe(estimateTokens("dupPersonal."));
    // Codex offers both skills.
    expect(target(report.targets, "codex").skillCount).toBe(2);
  });

  test("counts project MCP servers per target and reports an unreadable file", async () => {
    const project = await tempDir();
    await write(
      join(project, ".mcp.json"),
      JSON.stringify({
        mcpServers: { a: { command: "a" }, b: { url: "http://b" } },
      }),
    );
    await write(
      join(project, ".codex", "config.toml"),
      '[mcp_servers.one]\ncommand = "one"\n\n[mcp_servers.two]\ncommand = "two"\n\n[mcp_servers.three]\ncommand = "three"\n',
    );
    let report = await buildContextCost(input(project));
    expect(target(report.targets, "claude").mcpServers).toEqual({
      count: 2,
      project: 2,
      plugins: 0,
    });
    expect(target(report.targets, "codex").mcpServers).toEqual({
      count: 3,
      project: 3,
      plugins: 0,
    });

    await write(join(project, ".mcp.json"), "{ not json");
    report = await buildContextCost(input(project));
    const claude = target(report.targets, "claude");
    expect(claude.mcpServers.count).toBe(0);
    expect(claude.notMeasured).toEqual([".mcp.json could not be read"]);
  });

  test("a plugin folder adds its skills to both targets and its servers to Claude", async () => {
    const project = await tempDir();
    for (const root of [".claude", ".agents"]) {
      const plugin = join(project, root, "skills", "kit");
      await write(
        join(plugin, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "kit", skills: ["./extra"] }),
      );
      await write(
        join(plugin, ".mcp.json"),
        JSON.stringify({ mcpServers: { s: { command: "s" } } }),
      );
      await write(
        join(plugin, "skills", "inner", "SKILL.md"),
        skillMd("inner", "Inside the plugin."),
      );
      await write(
        join(plugin, "extra", "listed", "SKILL.md"),
        skillMd("listed", "Listed by the manifest."),
      );
    }

    const report = await buildContextCost(
      input(project, { projectLock: lock({ "data/plugins/kit": dataEntry }) }),
    );

    for (const id of ["claude", "codex"] as const) {
      const entry = target(report.targets, id);
      expect(
        entry.skills.map((skill) => [skill.name, skill.plugin, skill.owner]),
      ).toEqual([
        ["inner", "kit", "capshelf"],
        ["listed", "kit", "capshelf"],
      ]);
    }
    expect(target(report.targets, "claude").mcpServers).toEqual({
      count: 1,
      project: 0,
      plugins: 1,
    });
    expect(target(report.targets, "codex").mcpServers).toEqual({
      count: 0,
      project: 0,
      plugins: 0,
    });
  });

  test("flags a long description and an unreadable frontmatter", async () => {
    const project = await tempDir();
    const skills = join(project, ".agents", "skills");
    await write(
      join(skills, "long", "SKILL.md"),
      skillMd("long", "x".repeat(LONG_DESCRIPTION_TOKENS * 4)),
    );
    await write(
      join(skills, "broken", "SKILL.md"),
      "---\nname: [unclosed\n---\n",
    );

    const codex = target(
      (await buildContextCost(input(project))).targets,
      "codex",
    );

    expect(codex.skills).toEqual([
      {
        name: "broken",
        path: ".agents/skills/broken",
        owner: "project",
        estimatedTokens: estimateTokens("broken"),
        unreadable: true,
      },
      {
        name: "long",
        path: ".agents/skills/long",
        owner: "project",
        estimatedTokens: LONG_DESCRIPTION_TOKENS + 1,
        long: true,
      },
    ]);
  });

  test("an enabled marketplace plugin is reported as not measured", async () => {
    const project = await tempDir();
    const report = await buildContextCost(
      input(project, {
        externalClaudePlugins: [
          {
            id: "on@market",
            name: "on",
            scope: "user",
            enabled: true,
            settingsPath: "/s",
          },
          {
            id: "off@market",
            name: "off",
            scope: "user",
            enabled: false,
            settingsPath: "/s",
          },
        ],
      }),
    );
    expect(target(report.targets, "claude").notMeasured).toEqual([
      "1 enabled Claude marketplace plugin (on@market)",
    ]);
    expect(target(report.targets, "codex").notMeasured).toEqual([]);
  });

  test("Pi keeps the first skill per name in its search order", async () => {
    const project = await tempDir();
    const user = await tempDir();
    const pi = join(project, ".pi", "skills");
    const agents = join(project, ".agents", "skills");
    await write(join(pi, "dup", "SKILL.md"), skillMd("dup", "Pi project."));
    await write(join(agents, "dup", "SKILL.md"), skillMd("dup", "Agents."));
    await write(join(user, "dup", "SKILL.md"), skillMd("dup", "User."));
    await write(join(user, "mine", "SKILL.md"), skillMd("mine", "User."));
    // A bare Markdown file counts only directly in `.pi/skills`.
    await write(join(pi, "flat.md"), skillMd("flat", "Flat file."));
    await write(join(agents, "aflat.md"), skillMd("aflat", "Not loaded."));
    // Pi searches folders without SKILL.md and stops at the first SKILL.md.
    await write(join(agents, "kit", "x", "SKILL.md"), skillMd("x", "Nested."));
    await write(join(agents, "x", "sub", "SKILL.md"), skillMd("s", "Hidden."));
    await write(join(agents, "x", "SKILL.md"), skillMd("top", "Top."));
    // Pi skips hidden folders and skills without a description.
    await write(join(agents, ".h", "SKILL.md"), skillMd("h", "Hidden."));
    await write(join(agents, "bare", "SKILL.md"), "---\nname: bare\n---\n");

    const report = await buildContextCost(
      input(project, {
        projectLock: lock({ "data/skills/kit": dataEntry }),
        piUserSkillRoots: [{ path: user, markdownFiles: true }],
      }),
    );
    const piTarget = target(report.targets, "pi");

    expect(
      piTarget.skills.map((skill) => [
        skill.name,
        skill.owner,
        skill.shadowed === true,
      ]),
    ).toEqual([
      ["dup", "project", false],
      ["flat", "project", false],
      ["dup", "project", true],
      ["x", "capshelf", false],
      ["top", "project", false],
      ["dup", "user", true],
      ["mine", "user", false],
    ]);
    expect(piTarget.skillCount).toBe(5);
    // Pi lists the absolute path of each skill, so the estimate counts it.
    const piDup = join(pi, "dup", "SKILL.md");
    expect(piTarget.skills[0]?.estimatedTokens).toBe(
      estimateTokens(`dupPi project.${piDup}`),
    );
  });

  test("Pi counts the servers that .pi/mcp.json adds and names extensions", async () => {
    const project = await tempDir();
    await write(
      join(project, ".pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          local: { command: "a" },
          remote: { url: "http://b" },
          off: { command: "c", enabled: false },
          // An entry without command, url, or type changes a user server.
          tweak: { exposure: "direct" },
        },
      }),
    );
    await write(join(project, ".pi", "extensions", "guard", "index.ts"), "");

    const piTarget = target(
      (await buildContextCost(input(project))).targets,
      "pi",
    );

    expect(piTarget.mcpServers).toEqual({ count: 2, project: 2, plugins: 0 });
    expect(piTarget.notMeasured).toEqual(["1 Pi extension in .pi/extensions"]);
  });
});

describe("context cost display", () => {
  const report = {
    estimate: { method: "characters/4" as const, longDescriptionTokens: 250 },
    targets: [
      {
        target: "claude" as const,
        estimatedTokens: 310,
        skillCount: 2,
        skills: [
          {
            name: "a",
            path: ".claude/skills/a",
            owner: "capshelf" as const,
            estimatedTokens: 9,
          },
          {
            name: "b",
            path: ".claude/skills/b",
            owner: "user" as const,
            estimatedTokens: 301,
            long: true as const,
          },
          {
            name: "c",
            path: ".claude/skills/c",
            owner: "project" as const,
            estimatedTokens: 50,
            shadowed: true as const,
          },
        ],
        mcpServers: { count: 3, project: 2, plugins: 1 },
        notMeasured: ["1 enabled Claude marketplace plugin (on@market)"],
      },
      {
        target: "codex" as const,
        estimatedTokens: 0,
        skillCount: 0,
        skills: [],
        mcpServers: { count: 0, project: 0, plugins: 0 },
        notMeasured: [],
      },
    ],
  };

  test("status prints one line per target that loads something", () => {
    expect(formatContextCostHuman(report)).toEqual([
      "context/  (always loaded, estimated at 4 characters per token)",
      "  Claude  2 skills ~310 tokens (1 capshelf, 1 user)   MCP servers: 3 (2 project, 1 from plugins)",
      "      ! .claude/skills/b: ~301 tokens, over the 250-token warning level",
      "      not measured: 1 enabled Claude marketplace plugin (on@market)",
    ]);
  });

  test("status prints nothing when no target loads anything", () => {
    expect(
      formatContextCostHuman({ ...report, targets: [report.targets[1]!] }),
    ).toEqual([]);
  });

  test("the dashboard shows the same targets and notes", () => {
    expect(contextCostLines(report)).toEqual([
      {
        target: "Claude",
        estimatedTokens: 310,
        skillCount: 2,
        segments: [
          {
            owner: "capshelf",
            label: "capshelf",
            skills: 1,
            tokens: 9,
            percent: 2.9,
          },
          {
            owner: "user",
            label: "Personal",
            skills: 1,
            tokens: 301,
            percent: 97.1,
          },
        ],
        topSkills: [
          {
            name: "b",
            path: ".claude/skills/b",
            owner: "user",
            tokens: 301,
            percent: 100,
            long: true,
          },
          {
            name: "a",
            path: ".claude/skills/a",
            owner: "capshelf",
            tokens: 9,
            percent: 3,
            long: false,
          },
        ],
        otherSkills: 0,
        mcpServers: { count: 3, project: 2, plugins: 1 },
        longSkills: [],
        notMeasured: ["1 enabled Claude marketplace plugin (on@market)"],
      },
    ]);
  });
});
