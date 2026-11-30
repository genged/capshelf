import { describe, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  commitAll,
  jsonOutput,
  runInProcess,
  stringField,
  tempRepo,
} from "./cli-fixtures";
import { claudeCatalog, rootPlugin } from "./plugin-fixtures";
import { initRemoteProject, pluginUpstream } from "./remote-fixtures";
import { gitTreeSource } from "../src/item-source";
import { itemTreeEntriesAtCommit } from "../src/pin";
import { pluginRunsAtCommit } from "../src/plugin-runs";
import { remoteTreeSource } from "../src/remote-discovery";

async function repoWith(
  files: Record<string, string>,
  links: Record<string, string>,
): Promise<string> {
  const repo = await tempRepo("capshelf-remote-links-");
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), content);
  }
  for (const [path, target] of Object.entries(links)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await symlink(target, join(repo, path));
  }
  await commitAll(repo, "links");
  return repo;
}

async function remoteEntries(repo: string, root = ".") {
  return await itemTreeEntriesAtCommit(
    remoteTreeSource(repo, "HEAD", root),
    "plugins",
  );
}

describe("links in a remote tree", () => {
  test("a file link, a link chain, and a directory link become files", async () => {
    const repo = await repoWith(
      { "AGENTS.md": "rules\n", "skills/one/SKILL.md": "one\n" },
      {
        "CLAUDE.md": "AGENTS.md",
        "GEMINI.md": "./CLAUDE.md",
        ".claude/skills": "../skills/",
        "via.md": ".claude/skills/one/SKILL.md",
      },
    );
    const entries = await remoteEntries(repo);
    expect(entries.map((entry) => entry.path)).toEqual([
      ".claude/skills/one/SKILL.md",
      "AGENTS.md",
      "CLAUDE.md",
      "GEMINI.md",
      "skills/one/SKILL.md",
      "via.md",
    ]);
    const blob = new Map(entries.map((entry) => [entry.path, entry.blobId]));
    expect(blob.get("CLAUDE.md")).toBe(blob.get("AGENTS.md")!);
    expect(blob.get("GEMINI.md")).toBe(blob.get("AGENTS.md")!);
    expect(blob.get("via.md")).toBe(blob.get("skills/one/SKILL.md")!);
    expect(entries.every((entry) => entry.mode === "100644")).toBe(true);
  });

  test("a link that leaves the item, dangles, or loops refuses", async () => {
    const cases: Array<[string, string]> = [
      ["/etc/passwd", "points outside the item"],
      ["../../outside.md", "points outside the item"],
      ["../../plugins/p/real.md", "points outside the item"],
      ["missing.md", "points to no file"],
      ["real.md/child", "points to no file"],
      ["bad", "loops"],
      [".", "loops"],
    ];
    for (const [target, reason] of cases) {
      const repo = await repoWith(
        { "outside.md": "secret\n", "plugins/p/real.md": "real\n" },
        { "plugins/p/bad": target },
      );
      const read = remoteEntries(repo, "plugins/p");
      await expect(read).rejects.toThrow(reason);
      await expect(read).rejects.toThrow("plugins/p/bad");
    }
  });

  test("links that multiply files stop at the limit", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 10; i += 1) files[`d0/f${i}`] = `${i}\n`;
    const links: Record<string, string> = {};
    for (let level = 1; level <= 12; level += 1) {
      links[`d${level}/a`] = `../d${level - 1}`;
      links[`d${level}/b`] = `../d${level - 1}`;
    }
    const repo = await repoWith(files, links);
    await expect(remoteEntries(repo)).rejects.toThrow("too many files");
  });

  test("a deep chain of directory links stops early", async () => {
    const links: Record<string, string> = {};
    for (let level = 1; level <= 800; level += 1) {
      links[`d${level}/l`] = `../d${level - 1}`;
    }
    const repo = await repoWith({ "d0/f": "x\n" }, links);
    const started = performance.now();
    await expect(remoteEntries(repo)).rejects.toThrow("nests too deep");
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("a very long link target refuses", async () => {
    const repo = await repoWith({ "a/f": "x\n" }, {});
    const target = `${"a/../".repeat(2000)}a/f`;
    const blob = (
      await $`git -C ${repo} hash-object -w --stdin < ${Buffer.from(target)}`
        .quiet()
        .text()
    ).trim();
    await $`git -C ${repo} update-index --add --cacheinfo 120000,${blob},long`.quiet();
    await $`git -C ${repo} commit -qm long`.quiet();
    await expect(remoteEntries(repo)).rejects.toThrow(
      "target that is too long",
    );
  });

  test("a hook reached through a link shows in the runs", async () => {
    const repo = await repoWith(
      {
        ".claude-plugin/plugin.json": '{"name":"p"}',
        "shared/hooks.json": JSON.stringify({
          hooks: { Stop: [{ hooks: [{ type: "command", command: "x.sh" }] }] },
        }),
      },
      { hooks: "shared" },
    );
    const runs = await pluginRunsAtCommit(repo, await remoteEntries(repo));
    expect(runs.hooks.map((hook) => hook.command)).toEqual(["x.sh"]);
    expect(runs.unknown).toEqual([]);
  });

  test("a shelf tree still refuses the same link", async () => {
    const repo = await repoWith(
      { "plugins/p/AGENTS.md": "rules\n" },
      { "plugins/p/CLAUDE.md": "AGENTS.md" },
    );
    await expect(
      itemTreeEntriesAtCommit(
        gitTreeSource({ repo, kind: "plugins", name: "p", commit: "HEAD" }),
        "plugins",
      ),
    ).rejects.toThrow("unsupported Git entry");
  });
});

test(
  "a root plugin with CLAUDE.md -> AGENTS.md installs, updates, diffs, and is adopted",
  async () => {
    const base = rootPlugin();
    const up = await pluginUpstream(
      [{ ...base, files: { ...base.files, "AGENTS.md": "rules\n" } }],
      { claude: claudeCatalog([{ name: "rooted", source: "./" }]) },
    );
    await symlink("AGENTS.md", join(up.work, "CLAUDE.md"));
    await mkdir(join(up.work, ".claude"));
    await symlink("../skills", join(up.work, ".claude", "skills"));
    await commitAll(up.work, "links");
    await $`git -C ${up.work} push -q origin main`.quiet();

    const { project, dataRepo, env } = await initRemoteProject();
    const run = runInProcess(project);
    const add = ["add", up.url, "--plugin", "--yes", "--json"];
    const added = await run(add, env);
    expect(added.stderr.toString()).not.toContain("✗");
    expect(added.exitCode).toBe(0);
    const installed = join(project, ".agents", "skills", "rooted");
    expect(lstatSync(join(installed, "CLAUDE.md")).isFile()).toBe(true);
    expect(await readFile(join(installed, "CLAUDE.md"), "utf-8")).toBe(
      "rules\n",
    );
    expect(
      existsSync(join(installed, ".claude", "skills", "one", "SKILL.md")),
    ).toBe(true);
    const again = await run(add, env);
    expect(stringField(jsonOutput(again), "action")).toBe("already-current");
    expect((await run(["status", "--strict"], env)).exitCode).toBe(0);

    await writeFile(join(installed, "CLAUDE.md"), "local edit\n");
    const diff = await run(
      ["status", "plugins/rooted", "--diff-view", "installed"],
      env,
    );
    expect(diff.stderr.toString()).not.toContain("unsupported Git entry");
    expect(diff.stdout.toString()).toContain("+local edit");
    expect(diff.stdout.toString()).toContain("-rules");
    expect(
      (await run(["apply", "plugins/rooted", "--yes"], env)).exitCode,
    ).toBe(0);

    await writeFile(join(up.work, "AGENTS.md"), "new rules\n");
    await commitAll(up.work, "new rules");
    await $`git -C ${up.work} push -q origin main`.quiet();
    const checked = await run(["status", "--check-upstream", "--json"], env);
    expect(checked.stdout.toString()).toContain('"state": "update_available"');
    expect(
      (await run(["update", "plugins/rooted", "--yes"], env)).exitCode,
    ).toBe(0);
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      expect(await readFile(join(installed, name), "utf-8")).toBe(
        "new rules\n",
      );
    }

    const adopted = await run(
      ["share", "plugins/rooted", "--adopt", "--yes", "-m", "adopt"],
      env,
    );
    expect(adopted.exitCode).toBe(0);
    const modes = await $`git -C ${dataRepo} ls-files -s plugins/rooted`
      .quiet()
      .text();
    expect(modes).toContain("plugins/rooted/CLAUDE.md");
    expect(modes).not.toContain("120000");
    expect((await run(["status", "--strict"], env)).exitCode).toBe(0);
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);
