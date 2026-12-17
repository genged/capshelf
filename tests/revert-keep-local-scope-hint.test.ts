import { file } from "bun";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  CLI_INTEGRATION_TEST_TIMEOUT_MS,
  addSkill,
  commitAll,
  runInProcess,
  tempRepo,
} from "./cli-fixtures";

async function setup() {
  const project = await tempRepo("capshelf-scope-hint-project-");
  const dataRepo = await tempRepo("capshelf-scope-hint-data-");
  const run = runInProcess(project);
  await addSkill(dataRepo, "pdf", "pdf\n");
  await addSkill(dataRepo, "csv", "csv\n");
  await commitAll(dataRepo, "skills");
  expect((await run(["init", "--data", dataRepo])).exitCode).toBe(0);
  expect((await run(["add", "skills/pdf", "--local"])).exitCode).toBe(0);
  expect((await run(["add", "skills/csv"])).exitCode).toBe(0);
  const files = {
    projectLock: join(project, ".capshelf", "capshelf.lock.json"),
    localLock: join(project, ".capshelf", "local.lock.json"),
    pdf: join(project, ".agents", "skills", "pdf", "SKILL.md"),
    csv: join(project, ".agents", "skills", "csv", "SKILL.md"),
  };
  return { run, files };
}

async function snapshot(files: Record<string, string>) {
  return Promise.all(Object.values(files).map((path) => file(path).text()));
}

const CASES = [
  {
    args: ["skills/pdf"],
    message:
      "not tracked in project scope: skills/pdf\n  found in local scope; run: capshelf VERB skills/pdf --local",
  },
  {
    args: ["pdf"],
    message:
      "not tracked in project scope: skills/pdf\n  found in local scope; run: capshelf VERB skills/pdf --local",
  },
  {
    args: ["skills/csv", "--local"],
    message:
      "not tracked in local scope: skills/csv\n  found in project scope; run: capshelf VERB skills/csv",
  },
  {
    args: ["skills/nope"],
    message: "not tracked in this project: skills/nope",
  },
  {
    args: ["skills/nope", "--local"],
    message: "not tracked in this project: skills/nope",
  },
];

describe("revert and keep-local name the other scope", () => {
  for (const verb of ["revert", "keep-local"]) {
    for (const { args, message } of CASES) {
      test(
        `${verb} ${args.join(" ")} exits 2 and changes nothing`,
        async () => {
          const { run, files } = await setup();
          const before = await snapshot(files);
          const result = await run([verb, ...args]);
          expect(result.exitCode).toBe(2);
          expect(result.stderr.toString()).toContain(
            message.replaceAll("VERB", verb),
          );
          expect(await snapshot(files)).toEqual(before);
        },
        CLI_INTEGRATION_TEST_TIMEOUT_MS,
      );
    }
  }
});
