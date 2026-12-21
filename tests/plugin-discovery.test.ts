import { expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { literalPathspec, lsTreeEntriesForPathspecs } from "../src/git";
import {
  describePluginDirectory,
  discoverPlugins,
  hasPluginManifest,
  normalizeCatalogPath,
  type PluginInventory,
} from "../src/plugin-discovery";
import { addSkill, commitAll, tempRepo } from "./cli-fixtures";
import {
  claudeCatalog,
  codexCatalog,
  rootPlugin,
  writePlugins,
} from "./plugin-fixtures";
import { skillText } from "./remote-fixtures";

async function discover(repo: string): Promise<PluginInventory> {
  const entries = await lsTreeEntriesForPathspecs(repo, "HEAD", [
    literalPathspec("."),
  ]);
  return discoverPlugins(repo, entries);
}

test("normalizeCatalogPath strips ./ and a trailing /, and rejects an escape", () => {
  expect(normalizeCatalogPath("./plugins/x/")).toBe("plugins/x");
  expect(normalizeCatalogPath("plugins/x")).toBe("plugins/x");
  expect(normalizeCatalogPath("./")).toBe(".");
  expect(normalizeCatalogPath("./plugins/../x")).toBeNull();
  expect(normalizeCatalogPath("../x")).toBeNull();
  expect(normalizeCatalogPath("/abs")).toBeNull();
});

test("a ./ source lists the plugin directory with its skill dirs", async () => {
  const repo = await tempRepo("capshelf-plugin-dotslash-");
  await writePlugins(
    repo,
    [{ dir: "plugins/a", skills: [{ name: "one", description: "One" }] }],
    { claude: claudeCatalog([{ name: "a", source: "./plugins/a" }]) },
  );
  await commitAll(repo, "plugin a");
  const inventory = await discover(repo);
  expect(inventory.plugins).toEqual([
    {
      name: "a",
      source: "plugins/a",
      catalogs: ["claude"],
      ships: [],
      skillDirs: ["plugins/a/skills/one"],
    },
  ]);
});

test("a bare name resolves via the document's metadata.pluginRoot", async () => {
  const repo = await tempRepo("capshelf-plugin-bare-root-");
  await writePlugins(
    repo,
    [{ dir: "plugins/b", skills: [{ name: "one", description: "One" }] }],
    {
      claude: claudeCatalog([{ name: "b", source: "b" }], {
        pluginRoot: "./plugins",
      }),
    },
  );
  await commitAll(repo, "bare with root");
  const inventory = await discover(repo);
  expect(inventory.plugins.map((p) => p.source)).toEqual(["plugins/b"]);
});

// Claude Code refuses a bare name without metadata.pluginRoot, so capshelf
// doesn't fall back to the repository root.
test("a bare name with no metadata.pluginRoot is skipped as unsafe-path", async () => {
  const repo = await tempRepo("capshelf-plugin-bare-noroot-");
  await writePlugins(repo, [], {
    claude: claudeCatalog([{ name: "c", source: "c" }]),
  });
  await commitAll(repo, "bare without root");
  const inventory = await discover(repo);
  expect(inventory.plugins).toEqual([]);
  expect(inventory.skipped).toEqual([
    { name: "c", catalog: "claude", reason: "unsafe-path", source: "c" },
  ]);
});

test("a non-string or unsafe metadata.pluginRoot skips the bare name as unsafe-path", async () => {
  const nonString = await tempRepo("capshelf-plugin-bare-badroot-");
  await writePlugins(nonString, [], {
    claude: claudeCatalog([{ name: "d", source: "d" }], { pluginRoot: 5 }),
  });
  await commitAll(nonString, "non-string pluginRoot");
  const nonStringInventory = await discover(nonString);
  expect(nonStringInventory.plugins).toEqual([]);
  expect(nonStringInventory.skipped).toEqual([
    { name: "d", catalog: "claude", reason: "unsafe-path", source: "d" },
  ]);

  const escaping = await tempRepo("capshelf-plugin-bare-escaperoot-");
  await writePlugins(escaping, [], {
    claude: claudeCatalog([{ name: "e", source: "e" }], {
      pluginRoot: "../x",
    }),
  });
  await commitAll(escaping, "escaping pluginRoot");
  const escapingInventory = await discover(escaping);
  expect(escapingInventory.plugins).toEqual([]);
  expect(escapingInventory.skipped).toEqual([
    { name: "e", catalog: "claude", reason: "unsafe-path", source: "e" },
  ]);
});

test("an object source is skipped as external-source", async () => {
  const repo = await tempRepo("capshelf-plugin-external-");
  await writePlugins(repo, [], {
    claude: claudeCatalog([
      { name: "ext", source: { source: "github", repo: "x/y" } },
    ]),
  });
  await commitAll(repo, "external");
  const inventory = await discover(repo);
  expect(inventory.plugins).toEqual([]);
  expect(inventory.skipped).toEqual([
    {
      name: "ext",
      catalog: "claude",
      reason: "external-source",
      sourceKind: "github",
    },
  ]);
});

test("a ./ source with a skills array is legacy: no plugin, dirs in legacySkillDirs", async () => {
  const repo = await tempRepo("capshelf-plugin-legacy-");
  await addSkill(repo, "pdf");
  await writePlugins(repo, [], {
    claude: claudeCatalog([
      { name: "pdf", source: "./", skills: ["./skills/pdf"] },
    ]),
  });
  await commitAll(repo, "legacy");
  const inventory = await discover(repo);
  expect(inventory.plugins).toEqual([]);
  expect(inventory.legacySkillDirs).toEqual(["skills/pdf"]);
});

// D2: a capshelf shelf must list what it listed before, also when its root
// holds a plugin manifest.
test("a capshelf shelf with a root manifest stays legacy", async () => {
  const repo = await tempRepo("capshelf-plugin-shelf-root-manifest-");
  await writePlugins(
    repo,
    [
      {
        dir: ".",
        manifestName: "shelf",
        skills: [{ name: "pdf", description: "Extract text" }],
      },
    ],
    {
      claude: {
        name: "shelf",
        owner: { name: "shelf" },
        plugins: [
          {
            name: "pdf",
            source: "./",
            strict: false,
            skills: ["./skills/pdf"],
          },
        ],
      },
    },
  );
  await commitAll(repo, "shelf with a root manifest");
  const inventory = await discover(repo);
  expect(inventory.plugins).toEqual([]);
  expect(inventory.wholePlugins).toEqual([]);
  expect(inventory.skipped).toEqual([]);
  expect(inventory.legacySkillDirs).toEqual(["skills/pdf"]);
});

test.each(["./", "."])(
  "a root source %s with a root manifest and no skills array is a plugin",
  async (source) => {
    const repo = await tempRepo("capshelf-plugin-root-");
    await writePlugins(repo, [rootPlugin()], {
      claude: claudeCatalog([{ name: "rooted", source }]),
    });
    await commitAll(repo, "root plugin");
    const inventory = await discover(repo);
    expect(inventory.skipped).toEqual([]);
    expect(inventory.plugins).toEqual([
      {
        name: "rooted",
        source: ".",
        catalogs: ["claude"],
        ships: [],
        skillDirs: ["skills/one", "skills/two"],
      },
    ]);
    expect(inventory.wholePlugins).toEqual([
      { source: ".", description: "Plugin at the root", agents: 0 },
    ]);
    expect(inventory.legacySkillDirs).toEqual([]);
  },
);

test("an unsafe source is skipped as unsafe-path", async () => {
  const repo = await tempRepo("capshelf-plugin-unsafe-");
  await writePlugins(repo, [], {
    claude: claudeCatalog([{ name: "bad", source: "./a/../b" }]),
  });
  await commitAll(repo, "unsafe");
  const inventory = await discover(repo);
  expect(inventory.skipped).toEqual([
    {
      name: "bad",
      catalog: "claude",
      reason: "unsafe-path",
      source: "./a/../b",
    },
  ]);
});

test("a missing directory is skipped as missing", async () => {
  const repo = await tempRepo("capshelf-plugin-missing-");
  await writePlugins(repo, [], {
    claude: claudeCatalog([{ name: "gone", source: "./plugins/gone" }]),
  });
  await commitAll(repo, "missing");
  const inventory = await discover(repo);
  expect(inventory.skipped).toEqual([
    {
      name: "gone",
      catalog: "claude",
      reason: "missing",
      source: "./plugins/gone",
    },
  ]);
});

test("a symlinked catalog warns once and lists no plugins", async () => {
  const repo = await tempRepo("capshelf-plugin-symlink-catalog-");
  await mkdir(join(repo, ".claude-plugin"), { recursive: true });
  await symlink("nowhere", join(repo, ".claude-plugin", "marketplace.json"));
  await commitAll(repo, "symlinked catalog");
  const inventory = await discover(repo);
  expect(inventory.plugins).toEqual([]);
  expect(inventory.warnings).toEqual([
    {
      path: ".claude-plugin/marketplace.json",
      message: "is a symlink or submodule, not a file; ignored",
    },
  ]);
});

test("a symlinked SKILL.md is not a skill directory", async () => {
  const repo = await tempRepo("capshelf-plugin-symlink-skill-");
  await mkdir(join(repo, "plugins", "a", "skills", "one"), { recursive: true });
  await symlink(
    "../../../elsewhere",
    join(repo, "plugins", "a", "skills", "one", "SKILL.md"),
  );
  await writePlugins(repo, [], {
    claude: claudeCatalog([{ name: "a", source: "./plugins/a" }]),
  });
  await commitAll(repo, "symlinked skill");
  const inventory = await discover(repo);
  expect(inventory.plugins).toHaveLength(1);
  expect(inventory.plugins[0]?.skillDirs).toEqual([]);
});

test("a Codex-only entry lists the plugin with catalogs: [codex]", async () => {
  const repo = await tempRepo("capshelf-plugin-codex-only-");
  await writePlugins(
    repo,
    [{ dir: "plugins/c", skills: [{ name: "one", description: "One" }] }],
    { codex: codexCatalog([{ name: "c", path: "./plugins/c" }]) },
  );
  await commitAll(repo, "codex only");
  const inventory = await discover(repo);
  expect(inventory.plugins).toEqual([
    {
      name: "c",
      source: "plugins/c",
      catalogs: ["codex"],
      ships: [],
      skillDirs: ["plugins/c/skills/one"],
    },
  ]);
});

test("both catalogs naming one directory merge to one plugin", async () => {
  const repo = await tempRepo("capshelf-plugin-merge-");
  await writePlugins(
    repo,
    [{ dir: "plugins/m", skills: [{ name: "one", description: "One" }] }],
    {
      claude: claudeCatalog([{ name: "m", source: "./plugins/m" }]),
      codex: codexCatalog([{ name: "m", path: "./plugins/m" }]),
    },
  );
  await commitAll(repo, "merged");
  const inventory = await discover(repo);
  expect(inventory.plugins).toHaveLength(1);
  expect(inventory.plugins[0]?.catalogs).toEqual(["claude", "codex"]);
});

test("a Codex path under codex/generated is dropped and is not in skipped", async () => {
  const repo = await tempRepo("capshelf-plugin-generated-");
  await writePlugins(
    repo,
    [
      {
        dir: "codex/generated/plugins/x",
        skills: [{ name: "one", description: "One" }],
      },
    ],
    {
      codex: codexCatalog([{ name: "x", path: "./codex/generated/plugins/x" }]),
    },
  );
  await commitAll(repo, "generated");
  const inventory = await discover(repo);
  expect(inventory.plugins).toEqual([]);
  expect(inventory.skipped).toEqual([]);
});

test("a Codex local path that normalizes to the root is legacy: no plugin, not skipped", async () => {
  const repo = await tempRepo("capshelf-plugin-codex-root-");
  await writePlugins(repo, [], {
    codex: codexCatalog([{ name: "root", path: "./" }]),
  });
  await commitAll(repo, "codex root");
  const inventory = await discover(repo);
  expect(inventory.plugins).toEqual([]);
  expect(inventory.skipped).toEqual([]);
});

test("a Codex local source with no path is skipped as unsafe-path, not external-source", async () => {
  const repo = await tempRepo("capshelf-plugin-codex-local-nopath-");
  await writePlugins(repo, [], {
    codex: codexCatalog([{ name: "q", source: { source: "local" } }]),
  });
  await commitAll(repo, "codex local no path");
  const inventory = await discover(repo);
  expect(inventory.skipped).toEqual([
    { name: "q", catalog: "codex", reason: "unsafe-path" },
  ]);
});

test("a Codex url source is external-source with sourceKind url", async () => {
  const repo = await tempRepo("capshelf-plugin-codex-url-");
  await writePlugins(repo, [], {
    codex: codexCatalog([
      {
        name: "u",
        source: { source: "url", url: "https://example.invalid/x" },
      },
    ]),
  });
  await commitAll(repo, "codex url");
  const inventory = await discover(repo);
  expect(inventory.skipped).toEqual([
    {
      name: "u",
      catalog: "codex",
      reason: "external-source",
      sourceKind: "url",
    },
  ]);
});

test("a manifest skills field adds extra children, and a direct skill itself", async () => {
  const repo = await tempRepo("capshelf-plugin-manifest-skills-");
  await writePlugins(
    repo,
    [
      {
        dir: "plugins/e",
        manifestName: "e",
        manifestSkills: "./extra/",
        skills: [{ name: "defskill", description: "Def" }],
        files: { "extra/xskill/SKILL.md": skillText("xskill", "Extra skill") },
      },
      {
        dir: "plugins/f",
        manifestName: "f",
        manifestSkills: ["./one"],
        skills: [],
        files: { "one/SKILL.md": skillText("one", "Manifest-only skill") },
      },
    ],
    {
      claude: claudeCatalog([
        { name: "e", source: "./plugins/e" },
        { name: "f", source: "./plugins/f" },
      ]),
    },
  );
  await commitAll(repo, "manifest extras");
  const inventory = await discover(repo);
  const e = inventory.plugins.find((p) => p.source === "plugins/e");
  const f = inventory.plugins.find((p) => p.source === "plugins/f");
  expect(e?.skillDirs).toEqual([
    "plugins/e/extra/xskill",
    "plugins/e/skills/defskill",
  ]);
  expect(f?.skillDirs).toEqual(["plugins/f/one"]);
});

test("a manifest skills path that is unsafe or leaves the plugin warns and adds nothing", async () => {
  const repo = await tempRepo("capshelf-plugin-manifest-escape-");
  await writePlugins(
    repo,
    [
      {
        dir: "plugins/g",
        manifestName: "g",
        manifestSkills: "./../other/skills",
        skills: [{ name: "one", description: "One" }],
      },
    ],
    { claude: claudeCatalog([{ name: "g", source: "./plugins/g" }]) },
  );
  await commitAll(repo, "manifest escape");
  const inventory = await discover(repo);
  const plugin = inventory.plugins.find((p) => p.source === "plugins/g");
  expect(plugin?.skillDirs).toEqual(["plugins/g/skills/one"]);
  expect(inventory.warnings).toEqual([
    {
      path: "plugins/g/.claude-plugin/plugin.json",
      message:
        "skills path ./../other/skills is unsafe or leaves the plugin; skipped",
    },
  ]);
});

test("a symlinked manifest warns and contributes nothing", async () => {
  const repo = await tempRepo("capshelf-plugin-symlink-manifest-");
  await writePlugins(
    repo,
    [{ dir: "plugins/p", skills: [{ name: "one", description: "One" }] }],
    { claude: claudeCatalog([{ name: "p", source: "./plugins/p" }]) },
  );
  await mkdir(join(repo, "plugins", "p", ".claude-plugin"), {
    recursive: true,
  });
  await symlink(
    "nowhere",
    join(repo, "plugins", "p", ".claude-plugin", "plugin.json"),
  );
  await commitAll(repo, "symlinked manifest");
  const inventory = await discover(repo);
  expect(inventory.plugins).toHaveLength(1);
  expect(inventory.plugins[0]?.name).toBe("p");
  expect(inventory.warnings).toEqual([
    {
      path: "plugins/p/.claude-plugin/plugin.json",
      message: "is a symlink or submodule, not a file; ignored",
    },
  ]);
});

test("the plugin name comes from the manifest, then the catalog, then the directory, warning once on disagreement", async () => {
  const repo = await tempRepo("capshelf-plugin-name-order-");
  await writePlugins(
    repo,
    [
      {
        dir: "plugins/h",
        manifestName: "from-manifest",
        skills: [{ name: "one", description: "One" }],
      },
      { dir: "plugins/i", skills: [{ name: "two", description: "Two" }] },
    ],
    {
      claude: claudeCatalog([
        { name: "from-catalog", source: "./plugins/h" },
        { name: "beta", source: "./plugins/i" },
      ]),
    },
  );
  await commitAll(repo, "name order");
  const inventory = await discover(repo);
  const h = inventory.plugins.find((p) => p.source === "plugins/h");
  const i = inventory.plugins.find((p) => p.source === "plugins/i");
  expect(h?.name).toBe("from-manifest");
  expect(i?.name).toBe("beta");
  expect(inventory.warnings).toEqual([
    {
      path: "plugins/h",
      message:
        "catalogs and manifests name it from-catalog; shown as from-manifest",
    },
  ]);
});

test("a nested plugin directory is skipped, and its skills are not the outer plugin's", async () => {
  const repo = await tempRepo("capshelf-plugin-nested-");
  await writePlugins(
    repo,
    [
      { dir: "plugins/a", skills: [{ name: "one", description: "One" }] },
      { dir: "plugins/a/inner", skills: [{ name: "y", description: "Y" }] },
    ],
    {
      claude: claudeCatalog([
        { name: "a", source: "./plugins/a" },
        { name: "inner", source: "./plugins/a/inner" },
      ]),
    },
  );
  await commitAll(repo, "nested");
  const inventory = await discover(repo);
  expect(inventory.plugins).toHaveLength(1);
  expect(inventory.plugins[0]).toMatchObject({
    source: "plugins/a",
    skillDirs: ["plugins/a/skills/one"],
  });
  expect(inventory.skipped).toEqual([
    {
      name: "inner",
      catalog: "claude",
      reason: "nested-plugin",
      source: "plugins/a/inner",
    },
  ]);
});

test("ships lists agents, hooks, and .mcp.json in PLUGIN_PARTS order", async () => {
  const repo = await tempRepo("capshelf-plugin-ships-");
  await writePlugins(
    repo,
    [
      {
        dir: "plugins/j",
        skills: [{ name: "one", description: "One" }],
        files: {
          "hooks/pre-commit.sh": "#!/bin/sh\n",
          "agents/worker.md": "worker\n",
          ".mcp.json": "{}\n",
        },
      },
    ],
    { claude: claudeCatalog([{ name: "j", source: "./plugins/j" }]) },
  );
  await commitAll(repo, "ships");
  const inventory = await discover(repo);
  expect(inventory.plugins[0]?.ships).toEqual(["agents", "hooks", ".mcp.json"]);
});

test("plugins keep catalog order, Claude first then Codex-only", async () => {
  const repo = await tempRepo("capshelf-plugin-order-");
  await writePlugins(
    repo,
    [
      { dir: "plugins/k1", skills: [{ name: "one", description: "One" }] },
      { dir: "plugins/k2", skills: [{ name: "two", description: "Two" }] },
      { dir: "plugins/k3", skills: [{ name: "three", description: "Three" }] },
    ],
    {
      claude: claudeCatalog([
        { name: "k2", source: "./plugins/k2" },
        { name: "k1", source: "./plugins/k1" },
      ]),
      codex: codexCatalog([{ name: "k3", path: "./plugins/k3" }]),
    },
  );
  await commitAll(repo, "order");
  const inventory = await discover(repo);
  expect(inventory.plugins.map((p) => p.source)).toEqual([
    "plugins/k2",
    "plugins/k1",
    "plugins/k3",
  ]);
});

test("a Claude catalog that does not parse warns, and the Codex catalog still lists its plugins", async () => {
  const repo = await tempRepo("capshelf-plugin-bad-claude-");
  await mkdir(join(repo, ".claude-plugin"), { recursive: true });
  await writeFile(
    join(repo, ".claude-plugin", "marketplace.json"),
    '{"plugins": "not an array"}',
  );
  await writePlugins(
    repo,
    [{ dir: "plugins/l", skills: [{ name: "one", description: "One" }] }],
    { codex: codexCatalog([{ name: "l", path: "./plugins/l" }]) },
  );
  await commitAll(repo, "bad claude catalog");
  const inventory = await discover(repo);
  expect(inventory.plugins.map((p) => p.source)).toEqual(["plugins/l"]);
  // Hardcoded literal oracle: the expected text is the message
  // loadClaudeMarketplaceAtCommit threw for this fixture before plugin
  // discovery existed, not a comparison against another code path.
  expect(inventory.warnings).toEqual([
    {
      path: ".claude-plugin/marketplace.json",
      message:
        "is present and could not be read: invalid Claude marketplace: Required; Required; Expected array, received string",
    },
  ]);
});

test("hasPluginManifest and describePluginDirectory work for a directory no catalog names", async () => {
  const repo = await tempRepo("capshelf-plugin-manifest-only-");
  await writePlugins(
    repo,
    [
      {
        dir: "plugins/n",
        manifestName: "n",
        skills: [{ name: "one", description: "One" }],
      },
    ],
    {},
  );
  await commitAll(repo, "manifest only");
  const entries = await lsTreeEntriesForPathspecs(repo, "HEAD", [
    literalPathspec("."),
  ]);
  expect(hasPluginManifest(entries, "plugins/n")).toBe(true);
  expect(hasPluginManifest(entries, "plugins/does-not-exist")).toBe(false);

  const { plugin, warnings } = await describePluginDirectory(
    repo,
    entries,
    "plugins/n",
    {},
    [],
  );
  expect(plugin).toEqual({
    name: "n",
    source: "plugins/n",
    catalogs: [],
    ships: [],
    skillDirs: ["plugins/n/skills/one"],
  });
  expect(warnings).toEqual([]);
});
