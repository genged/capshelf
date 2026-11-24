import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  captureOwnedState,
  expectExit,
  expectOutputContains,
  expectSameState,
} from "../support/assertions";
import { runInPty } from "../support/pty";
import { declareEvidence } from "../support/report";
import { E2E_TEST_TIMEOUT_MS, withWorld, type World } from "../support/world";

/**
 * An installed edit can exist nowhere else, so a plain `update` must never
 * replace it, and only an explicit flag or a terminal answer may change it.
 */
const SCENARIO = "update-keeps-edits";
const SKILL = "skills/csv-report/SKILL.md";
const BASE = "l1\nl2\nl3\nl4\nl5\nl6\n";
const LOCAL = "l1\nl2\nl3\nl4\nl5\nl6-local\n";
const TEAMMATE = "l1-teammate\nl2\nl3\nl4\nl5\nl6\n";
const MERGED = "l1-teammate\nl2\nl3\nl4\nl5\nl6-local\n";

async function editedProject(world: World): Promise<{
  project: string;
  installed: string;
  remoteUrl: string;
}> {
  const remote = await world.git.createBareRemote("shelf-remote");
  const shelf = await world.git.createDataRepo({
    name: "shelf",
    origin: remote.url,
    files: { [SKILL]: BASE },
  });
  await world.git.ok(shelf, ["push", "-q", "-u", "origin", "main"]);
  const project = await world.git.createProject("atlas");
  expectExit(
    await world.capshelf(project, ["init", "--data", shelf, "--no-upstream"]),
    0,
  );
  expectExit(await world.capshelf(project, ["add", "skills/csv-report"]), 0);
  const installed = join(project, ".claude", SKILL);
  await writeFile(installed, LOCAL);
  return { project, installed, remoteUrl: remote.url };
}

async function teammatePush(world: World, remoteUrl: string): Promise<void> {
  const teammate = await world.git.cloneViaTransport(remoteUrl, "teammate");
  await world.git.writeAndCommit(teammate, { [SKILL]: TEAMMATE }, "teammate");
  await world.git.ok(teammate, ["push", "-q", "origin", "main"]);
}

test(
  "update keeps an edit when nothing is newer, and only --discard-local replaces it",
  async () => {
    declareEvidence({
      scenario: SCENARIO,
      property:
        "with no newer version, update and update --yes exit 0 and keep the edited bytes, and update --discard-local restores the pinned bytes",
      labels: ["reproduced-user-workflow"],
      proofLimits: ["the remote is a local bare repository"],
    });

    await withWorld(SCENARIO, async (world) => {
      const { project, installed } = await editedProject(world);

      const plain = await world.capshelf(project, [
        "update",
        "skills/csv-report",
      ]);
      expectExit(plain, 0);
      expectOutputContains(plain, "your edits are kept");
      expect(await readFile(installed, "utf-8")).toBe(LOCAL);

      expectExit(
        await world.capshelf(project, ["update", "skills/csv-report", "--yes"]),
        0,
      );
      expect(await readFile(installed, "utf-8")).toBe(LOCAL);

      expectExit(
        await world.capshelf(project, [
          "update",
          "skills/csv-report",
          "--discard-local",
        ]),
        0,
      );
      expect(await readFile(installed, "utf-8")).toBe(BASE);
    });
  },
  E2E_TEST_TIMEOUT_MS,
);

test(
  "update fetches a teammate's version, holds without a terminal, and merges only after a yes",
  async () => {
    declareEvidence({
      scenario: SCENARIO,
      property:
        "update fetches origin by itself; without a terminal it exits 3 and keeps the edit; on a terminal a no keeps the edit and a yes merges both sides",
      labels: ["reproduced-user-workflow"],
      proofLimits: [
        "the terminal is opened by a helper rather than by a real terminal emulator",
        "the remote is a local bare repository",
      ],
    });

    await withWorld(SCENARIO, async (world) => {
      const { project, installed, remoteUrl } = await editedProject(world);
      await teammatePush(world, remoteUrl);

      const held = await world.capshelf(project, [
        "update",
        "skills/csv-report",
      ]);
      expectExit(held, 3);
      expect(await readFile(installed, "utf-8")).toBe(LOCAL);

      const command = [world.binary, "update", "skills/csv-report"];
      const declined = await runInPty(world, project, command, {
        answer: "n\n",
      });
      expectExit(declined, 0);
      expectOutputContains(declined, "Merge the new version with your edits?");
      expect(await readFile(installed, "utf-8")).toBe(LOCAL);

      const accepted = await runInPty(world, project, command, {
        answer: "y\n",
      });
      expectExit(accepted, 0);
      expect(await readFile(installed, "utf-8")).toBe(MERGED);
    });
  },
  E2E_TEST_TIMEOUT_MS,
);

test(
  "data sync refuses a repository that the project selected, and fetches it after an explicit --data",
  async () => {
    declareEvidence({
      scenario: SCENARIO,
      property:
        "a binding the project's Git tracks cannot make data sync run a program from the repository's config; the refusal exits 3 and names the explicit command, and that command fetches",
      labels: ["constructed-recovery-state"],
      proofLimits: [
        "the program is a harmless marker named by core.sshCommand, and other config keys are not exercised one by one",
      ],
    });

    await withWorld(SCENARIO, async (world) => {
      const remote = await world.git.createBareRemote("shelf-remote");
      const shelf = await world.git.createDataRepo({
        name: "shelf",
        origin: remote.url,
        files: { [SKILL]: BASE },
      });
      await world.git.ok(shelf, ["push", "-q", "-u", "origin", "main"]);
      const project = await world.git.createProject("atlas");
      expectExit(
        await world.capshelf(project, [
          "init",
          "--data",
          shelf,
          "--no-upstream",
        ]),
        0,
      );
      await world.git.ok(project, ["add", "-f", ".capshelf/local.json"]);
      await world.git.ok(project, ["commit", "-qm", "track the binding"]);

      const marker = world.path("fetch-ran");
      await world.git.ok(shelf, [
        "remote",
        "set-url",
        "origin",
        "ssh://example.invalid/x",
      ]);
      await world.git.ok(shelf, [
        "config",
        "core.sshCommand",
        `touch ${marker}; false`,
      ]);
      const before = await captureOwnedState(world, {
        dataRepo: { path: shelf, paths: ["skills"] },
      });

      const refused = await world.capshelf(project, ["data", "sync"]);
      expectExit(refused, 3);
      expectOutputContains(refused, "data sync --data");
      expect(existsSync(marker)).toBe(false);
      expectSameState(
        before,
        await captureOwnedState(world, {
          dataRepo: { path: shelf, paths: ["skills"] },
        }),
        "refused data sync",
      );

      await world.git.ok(shelf, ["config", "--unset", "core.sshCommand"]);
      await world.git.ok(shelf, ["remote", "set-url", "origin", remote.url]);
      const explicit = await world.capshelf(project, [
        "--data",
        shelf,
        "data",
        "sync",
        "--json",
      ]);
      expectExit(explicit, 0);
      expect(explicit.stdout).toContain('"up_to_date"');
    });
  },
  E2E_TEST_TIMEOUT_MS,
);
