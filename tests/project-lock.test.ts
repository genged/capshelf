import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  addSkill,
  commitAll,
  rejection,
  runInProcess,
  tempDir,
  tempRepo,
} from "./cli-fixtures";
import type { ConfigValue } from "../src/config-values";
import { PreconditionError } from "../src/errors";
import { rememberDocument, saveMergedDocument } from "../src/merged-save";
import { projectLockPath } from "../src/project-lock";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

async function runAsync(
  project: string,
  args: string[],
): Promise<{ exitCode: number; stderr: string }> {
  const child = Bun.spawn({
    cmd: [process.execPath, CLI, ...args],
    cwd: project,
    env: process.env,
    stdout: "ignore",
    stderr: "pipe",
  });
  const stderr = await new Response(child.stderr).text();
  return { exitCode: await child.exited, stderr };
}

async function projectWithSkills(count: number): Promise<string> {
  const dataRepo = await tempRepo("capshelf-project-lock-data-");
  for (let index = 1; index <= count; index++) {
    await addSkill(dataRepo, `s${index}`);
  }
  await commitAll(dataRepo, "skills");
  const project = await tempRepo("capshelf-project-lock-project-");
  const init = await runInProcess(project)(["init", "--data", dataRepo]);
  expect(init.exitCode).toBe(0);
  return project;
}

/** Saves `ours` as a process that read `base` from the file before. */
async function saveFrom(
  project: string,
  path: string,
  base: ConfigValue,
  ours: ConfigValue,
): Promise<string> {
  rememberDocument(path, base);
  await saveMergedDocument({
    project,
    path,
    ours,
    serialize: (document) => `${JSON.stringify(document)}\n`,
  });
  return await readFile(path, "utf-8");
}

describe("merged saves of project metadata", () => {
  // Before merged saves, 6 concurrent adds kept 1 or 2 lock entries in 5 runs
  // out of 5, while all 6 folders were installed.
  test("concurrent adds in one project keep every entry", async () => {
    const count = 6;
    const project = await projectWithSkills(count);
    const results = await Promise.all(
      Array.from({ length: count }, (_, index) =>
        runAsync(project, ["add", `skills/s${index + 1}`]),
      ),
    );
    for (const result of results) expect(result.stderr).not.toContain("✗");
    expect(results.map((result) => result.exitCode)).toEqual(
      Array(count).fill(0),
    );
    const lock = JSON.parse(
      await readFile(join(project, ".capshelf", "capshelf.lock.json"), "utf-8"),
    );
    const manifest = JSON.parse(
      await readFile(join(project, ".capshelf", "capshelf.json"), "utf-8"),
    );
    for (let index = 1; index <= count; index++) {
      expect(lock.items[`data/skills/s${index}`]).toBeDefined();
      expect(manifest.skills).toContain(`s${index}`);
    }
    expect(existsSync(projectLockPath(project))).toBe(false);
  }, 60_000);

  test("keeps a key that another process added", async () => {
    const project = await tempDir("capshelf-merged-save-");
    const path = join(project, "doc.json");
    const base = { items: { a: 1 }, names: ["a"] };
    await writeFile(
      path,
      JSON.stringify({ items: { a: 1, b: 2 }, names: ["a", "b"] }),
    );
    const saved = await saveFrom(project, path, base, {
      items: { a: 1, c: 3 },
      names: ["a", "c"],
    });
    expect(JSON.parse(saved)).toEqual({
      items: { a: 1, b: 2, c: 3 },
      names: ["a", "b", "c"],
    });
  });

  test("a removal by this process stays removed", async () => {
    const project = await tempDir("capshelf-merged-save-");
    const path = join(project, "doc.json");
    const base = { items: { a: 1, b: 2 }, names: ["a", "b"] };
    await writeFile(
      path,
      JSON.stringify({ items: { a: 1, b: 2, c: 3 }, names: ["a", "b", "c"] }),
    );
    const saved = await saveFrom(project, path, base, {
      items: { b: 2 },
      names: ["b"],
    });
    expect(JSON.parse(saved)).toEqual({
      items: { b: 2, c: 3 },
      names: ["b", "c"],
    });
  });

  test("one key changed two ways stops the save and keeps the file", async () => {
    const project = await tempDir("capshelf-merged-save-");
    const path = join(project, "doc.json");
    const theirs = JSON.stringify({ items: { a: "theirs" } });
    await writeFile(path, theirs);
    const error = await rejection(
      saveFrom(
        project,
        path,
        { items: { a: "base" } },
        { items: { a: "ours" } },
      ),
      PreconditionError,
    );
    expect(error.message).toContain("items.a");
    expect(await readFile(path, "utf-8")).toBe(theirs);
    expect(existsSync(projectLockPath(project))).toBe(false);
  });

  test("a file that nobody else changed is written as given", async () => {
    const project = await tempDir("capshelf-merged-save-");
    const path = join(project, "doc.json");
    const base = { items: { a: 1, b: 2 } };
    await writeFile(path, JSON.stringify(base));
    const saved = await saveFrom(project, path, base, { items: { c: 3 } });
    expect(JSON.parse(saved)).toEqual({ items: { c: 3 } });
  });

  // The trace that TLC found in MergedSave.tla: a command that saves the
  // same object twice. With the merged file as the baseline after the first
  // save, the second save took the other command's key as a removal.
  test("a second save of the same object keeps the other command's key", async () => {
    const project = await tempDir("capshelf-merged-save-");
    const path = join(project, "doc.json");
    const base = { items: { a: 1 } };
    await writeFile(path, JSON.stringify(base));
    rememberDocument(path, base);
    // Another command adds b.
    await writeFile(path, JSON.stringify({ items: { a: 1, b: 2 } }));
    const ours = { items: { a: 1, c: 3 } };
    const save = () =>
      saveMergedDocument({
        project,
        path,
        ours: JSON.parse(JSON.stringify(ours)),
        serialize: (document) => `${JSON.stringify(document)}\n`,
      });
    await save();
    await save();
    expect(JSON.parse(await readFile(path, "utf-8"))).toEqual({
      items: { a: 1, b: 2, c: 3 },
    });
  });

  test("a symlink to the project finds the same lock", async () => {
    const project = await tempDir("capshelf-project-lock-real-");
    const link = join(await tempDir("capshelf-project-lock-link-"), "p");
    await symlink(project, link);
    expect(projectLockPath(link)).toBe(projectLockPath(project));
  });
});
