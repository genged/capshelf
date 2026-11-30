import { expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  runInProcess,
  tempRepo,
} from "./cli-fixtures";
import { writePlugins } from "./plugin-fixtures";
import { cacheRootOf, initRemoteProject } from "./remote-fixtures";

async function installed(root: string, ignore: string) {
  const work = await tempRepo("capshelf-adopt-ignored-", { origin: null });
  await writePlugins(
    work,
    [
      {
        dir: root,
        manifestName: "sub",
        skills: [{ name: "one", description: "One" }],
        files: { ".gitignore": ignore, "dist/server.js": "run()\n" },
      },
    ],
    {},
  );
  await $`git -C ${work} add -A -f`.quiet();
  await $`git -C ${work} commit -qm plugin`.quiet();
  await $`git -C ${work} branch -M main`.quiet();
  const world = await initRemoteProject();
  const run = runInProcess(world.project);
  const args = root === "." ? ["--plugin"] : ["--path", root];
  const added = await run(
    ["add", `file://${work}`, ...args, "--yes"],
    world.env,
  );
  expect(added.exitCode).toBe(0);
  return {
    ...world,
    run,
    work,
    dir: join(world.project, ".agents", "skills", "sub"),
    lock: () =>
      readFile(join(world.project, ".capshelf", "remotes.lock.json"), "utf-8"),
  };
}

const ADOPT = ["share", "plugins/sub", "--adopt", "--yes", "-m", "adopt"];

for (const root of [".", "plugins/sub"]) {
  for (const scope of ["local", "project"]) {
    test(
      `adopt of ${root} to ${scope} refuses to lose an ignored file, and a fixed rule lets it continue`,
      async () => {
        const world = await installed(root, "dist/\n");
        const { run, env, dataRepo } = world;
        const head = await $`git -C ${dataRepo} rev-parse HEAD`.quiet().text();
        const lock = await world.lock();
        const adopt = [...ADOPT, "--to", scope];
        const refused = await run(adopt, env);
        expect(refused.exitCode).toBe(3);
        expect(refused.stderr.toString()).toContain("dist/server.js");
        expect(await world.lock()).toBe(lock);
        expect(existsSync(join(dataRepo, "plugins", "sub"))).toBe(false);
        expect(await $`git -C ${dataRepo} rev-parse HEAD`.quiet().text()).toBe(
          head,
        );

        await writeFile(join(world.dir, ".gitignore"), "node_modules/\n");
        const adopted = await run(adopt, env);
        expect(adopted.stderr.toString()).not.toContain("✗");
        expect(adopted.exitCode).toBe(0);
        expect(
          await $`git -C ${dataRepo} ls-files plugins/sub/dist`.quiet().text(),
        ).toContain("dist/server.js");
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );
  }
}

test(
  "adopt keeps a deliberate local delete",
  async () => {
    const { run, env, dir } = await installed("plugins/sub", "dist/\n");
    await rm(join(dir, "dist"), { recursive: true });
    expect((await run(ADOPT, env)).exitCode).toBe(0);
  },
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
);

for (const source of ["missing cache", "rewritten history"]) {
  for (const hidden of [false, true]) {
    test(
      `an edited item with a ${source} and ${hidden ? "a hidden file refuses" : "no hidden file is adopted"}`,
      async () => {
        const world = await installed(
          "plugins/sub",
          hidden ? "dist/\n" : "node_modules/\n",
        );
        const { run, env, work } = world;
        await writeFile(
          join(world.dir, "skills", "one", "SKILL.md"),
          "---\nname: one\ndescription: Edited\n---\n",
        );
        await rm(cacheRootOf(world), { recursive: true });
        if (source === "rewritten history") {
          await $`git -C ${work} commit -q --amend -m rewritten`.quiet();
          await $`git -C ${work} reflog expire --expire=now --all`.quiet();
          await $`git -C ${work} gc -q --prune=now`.quiet();
          await run(["status", "--check-upstream"], env);
        }
        const lock = await world.lock();
        const result = await run(ADOPT, env);
        if (!hidden) {
          expect(result.stderr.toString()).not.toContain("✗");
          expect(result.exitCode).toBe(0);
          return;
        }
        expect(result.exitCode).toBe(3);
        expect(result.stderr.toString()).toContain("dist/server.js");
        expect(await world.lock()).toBe(lock);
        await writeFile(join(world.dir, ".gitignore"), "");
        expect((await run(ADOPT, env)).exitCode).toBe(0);
      },
      CLI_INTEGRATION_TEST_TIMEOUT_MS,
    );
  }
}
